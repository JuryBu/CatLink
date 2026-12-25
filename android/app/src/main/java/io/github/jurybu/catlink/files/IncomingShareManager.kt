package io.github.jurybu.catlink.files

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import io.github.jurybu.catlink.RelayPushService
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URI
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure JVM-testable security validation, filename sanitization, and payload serialization
 * for incoming Android system Share / Open-With intents (`ACTION_SEND`, `ACTION_SEND_MULTIPLE`,
 * `ACTION_VIEW` with `content://`) as well as in-app attachment forwarding.
 */
object IncomingShareProtocol {

    const val MAX_SHARED_FILES = 10
    const val MAX_SINGLE_FILE_BYTES = 4L * 1024L * 1024L * 1024L
    const val MAX_BATCH_TOTAL_BYTES = 4L * 1024L * 1024L * 1024L
    const val MIN_FREE_STORAGE_RESERVE_BYTES = 256L * 1024L * 1024L
    const val MAX_SHARED_TEXT_CHARS = 65_536
    const val STALE_BATCH_AGE_MS = 30L * 60L * 1000L
    const val SHARED_ASSET_PATH_PREFIX = "/shared-inbox/"
    const val SHARED_ASSET_ORIGIN_URL = "https://appassets.androidplatform.net/shared-inbox/"

    private val SAFE_ID_SEGMENT_RE = Regex("^[A-Za-z0-9_-]{4,64}$")
    private val INVALID_FILENAME_CHARS_RE = Regex("[\\\\/:*?\"<>|\\u0000-\\u001F\\u007F]+")
    private val GATEWAY_FILE_ID_PATH_RE = Regex("^/api/v1/files/([A-Za-z0-9_-]{6,80})(?:/.*)?$")
    private val GATEWAY_BUNDLE_PATH_RE = Regex("^/api/v1/bundles/[^\\s\"'<>]+$")

    private val MIME_TO_EXT = mapOf(
        "text/plain" to "txt",
        "text/markdown" to "md",
        "text/csv" to "csv",
        "text/html" to "html",
        "text/xml" to "xml",
        "application/json" to "json",
        "application/pdf" to "pdf",
        "application/zip" to "zip",
        "application/gzip" to "gz",
        "application/vnd.android.package-archive" to "apk",
        "image/jpeg" to "jpg",
        "image/jpg" to "jpg",
        "image/png" to "png",
        "image/webp" to "webp",
        "image/gif" to "gif",
        "image/bmp" to "bmp",
        "image/avif" to "avif",
        "video/mp4" to "mp4",
        "audio/mpeg" to "mp3",
        "audio/wav" to "wav",
        "audio/ogg" to "ogg",
    )

    data class StagedShareFile(
        val id: String,
        val name: String,
        val mimeType: String,
        val sizeBytes: Long,
        val isImage: Boolean,
        val diskFile: File?,
        val fileId: String? = null,
        val sourceUrl: String? = null,
        val sourceScope: String? = null,
    )

    data class StagedShareBatch(
        val batchId: String,
        val createdAtMs: Long,
        val mode: String = "share",
        val sourceEntityId: String? = null,
        val text: String,
        val subject: String,
        val files: List<StagedShareFile>,
        val skippedReasons: List<String>,
        val batchDir: File?,
    )

    fun isSupportedShareAction(action: String?): Boolean {
        return action == Intent.ACTION_SEND ||
            action == Intent.ACTION_SEND_MULTIPLE ||
            action == Intent.ACTION_VIEW
    }

    /**
     * Strictly allows only `content://` URIs so malicious apps can never trick CatLink into
     * reading private `file:///data/data/...` config or token files, and `ACTION_VIEW` never
     * accepts `http://` / `https://` web URLs.
     */
    fun isAllowedShareUriScheme(scheme: String?): Boolean {
        return scheme?.trim()?.lowercase(Locale.ROOT) == "content"
    }

    /**
     * Confused-deputy defense: blocks `content://` URIs whose authority belongs to CatLink itself
     * (e.g. `io.github.jurybu.catlink.fileprovider`), preventing external apps from abusing
     * CatLink's own UID to exfiltrate private cached downloads or future providers.
     */
    fun isOwnPackageAuthority(
        authority: String?,
        ownPackageName: String,
        resolvedProviderPackage: String? = null,
    ): Boolean {
        val cleanAuth = authority?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val cleanPkg = ownPackageName.trim().lowercase(Locale.ROOT)
        if (cleanAuth.isEmpty() || cleanPkg.isEmpty()) return true
        val resolvedPkg = resolvedProviderPackage?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (resolvedPkg.isNotEmpty() && resolvedPkg == cleanPkg) {
            return true
        }
        return cleanAuth == cleanPkg || cleanAuth.startsWith("$cleanPkg.")
    }

    fun normalizeMimeType(rawMime: String?, fallbackMime: String? = null): String {
        val first = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (first.isNotEmpty() && first != "*/*" && !first.endsWith("/*")) {
            return first
        }
        val second = fallbackMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (second.isNotEmpty() && second != "*/*" && !second.endsWith("/*")) {
            return second
        }
        return "application/octet-stream"
    }

    /**
     * Extracts safe relative gateway path (`/api/v1/files/...` or `/api/v1/bundles/...`) from
     * a local bridge attachment URL, stripping host and token query parameters.
     */
    fun extractSafeGatewayRelativePath(rawUrl: String?): String? {
        if (rawUrl.isNullOrBlank()) return null
        val stripped = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl).trim()
        val pathOnly = try {
            if (stripped.startsWith("/")) {
                stripped.substringBefore('?').substringBefore('#')
            } else {
                URI(stripped).rawPath.orEmpty()
            }
        } catch (_: Throwable) {
            return null
        }
        if (pathOnly.contains("..") || pathOnly.contains('\\')) return null
        if (GATEWAY_FILE_ID_PATH_RE.matches(pathOnly) || GATEWAY_BUNDLE_PATH_RE.matches(pathOnly)) {
            return pathOnly
        }
        return null
    }

    fun extractGatewayFileId(rawUrl: String?): String? {
        val rel = extractSafeGatewayRelativePath(rawUrl) ?: return null
        val m = GATEWAY_FILE_ID_PATH_RE.matchEntire(rel) ?: return null
        return m.groupValues[1].takeIf { it.isNotBlank() }
    }

    fun isValidShareIdSegment(segment: String?): Boolean {
        if (segment.isNullOrBlank()) return false
        return SAFE_ID_SEGMENT_RE.matches(segment)
    }

    /**
     * Parses a relative path under `/shared-inbox/` into `(batchId, fileId)` with strict traversal checks.
     */
    fun parseSharedAssetPath(relPath: String?): Pair<String, String>? {
        if (relPath.isNullOrBlank()) return null
        val trimmed = relPath.trimStart('/')
        if (trimmed.contains("..") || trimmed.contains('\\')) return null
        val parts = trimmed.split('/')
        if (parts.size != 2) return null
        val batchId = parts[0]
        val fileId = parts[1]
        if (!isValidShareIdSegment(batchId) || !isValidShareIdSegment(fileId)) return null
        return batchId to fileId
    }

    fun isPreviewableImage(mimeType: String?, fileName: String): Boolean {
        val m = mimeType?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (m.startsWith("image/") && !m.contains("svg")) return true
        val lower = fileName.lowercase(Locale.ROOT)
        return lower.endsWith(".png") ||
            lower.endsWith(".jpg") ||
            lower.endsWith(".jpeg") ||
            lower.endsWith(".webp") ||
            lower.endsWith(".gif") ||
            lower.endsWith(".bmp") ||
            lower.endsWith(".avif")
    }

    fun extensionForMime(mimeType: String?): String? {
        val clean = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (clean.isEmpty() || clean == "*/*" || clean == "application/octet-stream") return null
        MIME_TO_EXT[clean]?.let { return it }
        return null
    }

    fun sanitizeSharedFileName(
        rawName: String?,
        mimeType: String?,
        fallbackIndex: Int = 1,
        systemMimeExtFallback: ((String) -> String?)? = null,
    ): String {
        val candidate = rawName
            ?.trim()
            ?.substringAfterLast('/')
            ?.substringAfterLast('\\')
            ?.replace(INVALID_FILENAME_CHARS_RE, "_")
            ?.replace("..", "_")
            ?.trim(' ', '.')
            .orEmpty()

        val cleanMime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val inferredExt = extensionForMime(cleanMime)
            ?: (if (cleanMime.isNotEmpty() && cleanMime != "*/*") systemMimeExtFallback?.invoke(cleanMime) else null)
                ?.trim('.')
                ?.lowercase(Locale.ROOT)
                ?.takeIf { it.matches(Regex("^[a-z0-9]{1,8}$")) }

        var baseName = if (candidate.isNotEmpty()) {
            candidate
        } else {
            val prefix = when {
                cleanMime.startsWith("image/") -> "shared_image"
                cleanMime.startsWith("text/") -> "shared_text"
                cleanMime.startsWith("video/") -> "shared_video"
                cleanMime.startsWith("audio/") -> "shared_audio"
                else -> "shared_file"
            }
            if (inferredExt != null) "${prefix}_${fallbackIndex}.$inferredExt" else "${prefix}_${fallbackIndex}.bin"
        }

        val hasDotExt = baseName.lastIndexOf('.').let { idx -> idx > 0 && idx < baseName.length - 1 }
        if (!hasDotExt && inferredExt != null) {
            baseName = "$baseName.$inferredExt"
        }

        if (baseName.length > 120) {
            val dot = baseName.lastIndexOf('.')
            baseName = if (dot > 0 && baseName.length - dot <= 12) {
                val ext = baseName.substring(dot)
                baseName.substring(0, (120 - ext.length).coerceAtLeast(16)) + ext
            } else {
                baseName.substring(0, 120)
            }
        }
        return baseName
    }

    fun normalizeSharedText(rawText: String?, rawSubject: String?): Pair<String, String> {
        val text = rawText?.trim().orEmpty().take(MAX_SHARED_TEXT_CHARS)
        val subject = rawSubject?.trim().orEmpty().take(512)
        return text to subject
    }

    fun buildSharePayloadJson(batch: StagedShareBatch): String {
        val filesArr = JSONArray()
        for (f in batch.files) {
            val assetUrl = if (f.diskFile != null) {
                "${SHARED_ASSET_ORIGIN_URL}${batch.batchId}/${f.id}"
            } else {
                f.sourceUrl.orEmpty()
            }
            val itemObj = JSONObject()
                .put("id", f.id)
                .put("name", f.name)
                .put("mime_type", f.mimeType)
                .put("size_bytes", f.sizeBytes)
                .put("is_image", f.isImage)
                .put("url", assetUrl)
            if (!f.fileId.isNullOrBlank()) {
                itemObj.put("file_id", f.fileId)
            }
            if (!f.sourceUrl.isNullOrBlank()) {
                itemObj.put("source_url", f.sourceUrl)
            }
            if (!f.sourceScope.isNullOrBlank()) {
                itemObj.put("source_scope", f.sourceScope)
            }
            filesArr.put(itemObj)
        }
        val skippedArr = JSONArray()
        for (reason in batch.skippedReasons) {
            skippedArr.put(reason)
        }
        val rootObj = JSONObject()
            .put("batch_id", batch.batchId)
            .put("created_at_ms", batch.createdAtMs)
            .put("mode", if (batch.mode == "forward") "forward" else "share")
            .put("text", batch.text)
            .put("subject", batch.subject)
            .put("files", filesArr)
            .put("skipped_reasons", skippedArr)
        if (!batch.sourceEntityId.isNullOrBlank()) {
            rootObj.put("source_entity_id", batch.sourceEntityId)
        }
        return rootObj.toString()
    }
}

/**
 * Runtime coordinator for Android system Share / Open-With intents (`ACTION_SEND`,
 * `ACTION_SEND_MULTIPLE`, `ACTION_VIEW` with `content://`) and in-app attachment forwarding.
 */
object IncomingShareManager {

    private const val INBOX_DIR_NAME = "shared_inbox"

    private data class OpenShareDescriptor(
        val id: String,
        val displayName: String,
        val mimeType: String,
        val pfd: ParcelFileDescriptor,
    )

    private val stagingExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-share-inbox").apply { isDaemon = true }
    }

    private val shareGeneration = AtomicLong(0L)
    private val batchLock = Any()
    private val pendingBatchRef = AtomicReference<IncomingShareProtocol.StagedShareBatch?>(null)
    private val activeBatchPins = ConcurrentHashMap<String, AtomicInteger>()
    private val deferredDeleteDirs = ConcurrentHashMap<String, File>()

    private fun isBatchPinnedLocked(batchId: String): Boolean {
        return (activeBatchPins[batchId]?.get() ?: 0) > 0
    }

    private fun isBatchPinned(batchId: String): Boolean {
        synchronized(batchLock) {
            return isBatchPinnedLocked(batchId)
        }
    }

    private fun scheduleDeleteBatchDirLocked(batchId: String, dir: File?): File? {
        if (dir == null) return null
        if (isBatchPinnedLocked(batchId)) {
            deferredDeleteDirs[batchId] = dir
            return null
        }
        return dir
    }

    private fun releaseBatchPin(batchId: String) {
        val dirToDelete: File?
        synchronized(batchLock) {
            val counter = activeBatchPins[batchId]
            val remaining = if (counter != null) counter.decrementAndGet() else 0
            if (remaining <= 0) {
                activeBatchPins.remove(batchId)
                dirToDelete = deferredDeleteDirs.remove(batchId)
            } else {
                dirToDelete = null
            }
        }
        if (dirToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(dirToDelete) }
        }
    }

    fun handleIncomingIntent(context: Context, intent: Intent?): Boolean {
        if (intent == null) return false
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return false
        }
        val action = intent.action ?: return false
        if (!IncomingShareProtocol.isSupportedShareAction(action)) {
            return false
        }

        val appCtx = context.applicationContext
        val rawText = if (action == Intent.ACTION_VIEW) {
            null
        } else {
            try {
                intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            } catch (_: Throwable) {
                null
            }
        }
        val rawSubject = if (action == Intent.ACTION_VIEW) {
            null
        } else {
            try {
                intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
            } catch (_: Throwable) {
                null
            }
        }
        val (sharedText, sharedSubject) = IncomingShareProtocol.normalizeSharedText(rawText, rawSubject)
        val intentMime = intent.type?.trim().orEmpty()

        val rawUris = LinkedHashSet<Uri>()
        try {
            when (action) {
                Intent.ACTION_VIEW -> {
                    intent.data?.let { rawUris.add(it) }
                }
                Intent.ACTION_SEND -> {
                    extractSingleStreamUri(intent)?.let { rawUris.add(it) }
                }
                else -> {
                    extractMultipleStreamUris(intent).forEach { rawUris.add(it) }
                }
            }
            // Fallback: some apps attach shared URIs via ClipData even when EXTRA_STREAM / data is omitted
            if (rawUris.isEmpty()) {
                val clip = intent.clipData
                if (clip != null) {
                    for (i in 0 until clip.itemCount) {
                        clip.getItemAt(i)?.uri?.let { rawUris.add(it) }
                    }
                }
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "ShareIn", "Failed to extract share URIs: ${t.javaClass.simpleName}: ${t.message}")
        }

        if (rawUris.isEmpty() && sharedText.isEmpty() && sharedSubject.isEmpty()) {
            CatLinkDiagLogger.log("WARN", "ShareIn", "Ignored empty share intent action=$action")
            return false
        }

        val generation = shareGeneration.incrementAndGet()
        val batchId = "sh_${System.currentTimeMillis().toString(36)}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
        val skipped = ArrayList<String>()
        val openDescriptors = ArrayList<OpenShareDescriptor>()

        try {
            val uriList = rawUris.toList()
            if (uriList.size > IncomingShareProtocol.MAX_SHARED_FILES) {
                skipped.add("单次最多分享 ${IncomingShareProtocol.MAX_SHARED_FILES} 个文件，已自动忽略多余的 ${uriList.size - IncomingShareProtocol.MAX_SHARED_FILES} 个")
            }

            val resolver = appCtx.contentResolver
            val ownPkg = appCtx.packageName
            var estimatedTotalBytes = 0L
            var ownAuthorityBlockedCount = 0

            for ((idx, uri) in uriList.take(IncomingShareProtocol.MAX_SHARED_FILES).withIndex()) {
                if (!IncomingShareProtocol.isAllowedShareUriScheme(uri.scheme)) {
                    skipped.add("已拦截不安全的本地路径来源（仅支持标准系统内容分享）")
                    CatLinkDiagLogger.log("WARN", "ShareIn", "Rejected disallowed share URI scheme=${uri.scheme} action=$action")
                    continue
                }

                val authority = uri.authority
                val resolvedProviderPkg = try {
                    if (!authority.isNullOrBlank()) {
                        @Suppress("DEPRECATION")
                        appCtx.packageManager.resolveContentProvider(authority, 0)?.packageName
                    } else {
                        null
                    }
                } catch (_: Throwable) {
                    null
                }
                if (IncomingShareProtocol.isOwnPackageAuthority(authority, ownPkg, resolvedProviderPkg)) {
                    ownAuthorityBlockedCount++
                    skipped.add("已拦截指向应用内部私有目录的分享来源")
                    CatLinkDiagLogger.log("WARN", "ShareIn", "Blocked self-provider share authority=$authority")
                    continue
                }

                val (queriedName, queriedSize) = queryDisplayNameAndSize(resolver, uri)
                val queriedMime = try {
                    resolver.getType(uri)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "ShareIn", "resolver.getType failed: ${t.javaClass.simpleName}: ${t.message}")
                    null
                }
                val rawResolvedMime = IncomingShareProtocol.normalizeMimeType(queriedMime, intentMime)
                val cleanName = IncomingShareProtocol.sanitizeSharedFileName(
                    rawName = queriedName,
                    mimeType = rawResolvedMime,
                    fallbackIndex = idx + 1,
                    systemMimeExtFallback = { mime ->
                        try {
                            MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
                        } catch (_: Throwable) {
                            null
                        }
                    },
                )
                val resolvedMime = if (rawResolvedMime == "application/octet-stream") {
                    AttachmentFileHelpers.resolveMimeType(cleanName, rawResolvedMime)
                } else {
                    rawResolvedMime
                }
                if (queriedSize > IncomingShareProtocol.MAX_SINGLE_FILE_BYTES) {
                    skipped.add("「$cleanName」超过 4 GiB 单文件上限，已跳过")
                    continue
                }
                if (queriedSize > 0L && estimatedTotalBytes + queriedSize > IncomingShareProtocol.MAX_BATCH_TOTAL_BYTES) {
                    skipped.add("「$cleanName」超出单次分享 4 GiB 总大小上限，已跳过")
                    continue
                }
                val usableSpace = try {
                    appCtx.cacheDir.usableSpace
                } catch (_: Throwable) {
                    Long.MAX_VALUE
                }
                if (queriedSize > 0L && usableSpace != Long.MAX_VALUE &&
                    usableSpace - (estimatedTotalBytes + queriedSize) < IncomingShareProtocol.MIN_FREE_STORAGE_RESERVE_BYTES
                ) {
                    skipped.add("手机剩余存储空间不足，无法暂存「$cleanName」")
                    continue
                }

                val pfd = try {
                    resolver.openFileDescriptor(uri, "r")
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "ShareIn", "Failed to open share URI ($cleanName): ${t.javaClass.simpleName}: ${t.message}")
                    skipped.add("无法读取「$cleanName」（来源应用未授予读取权限）")
                    null
                } ?: continue

                if (queriedSize > 0L) {
                    estimatedTotalBytes += queriedSize
                }
                val fileId = "f_${idx + 1}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
                openDescriptors.add(
                    OpenShareDescriptor(
                        id = fileId,
                        displayName = cleanName,
                        mimeType = resolvedMime,
                        pfd = pfd,
                    )
                )
            }

            if (openDescriptors.isEmpty() && sharedText.isEmpty() && sharedSubject.isEmpty()) {
                CatLinkDiagLogger.log("WARN", "ShareIn", "Share intent yielded no readable files or text (skipped=${skipped.size})")
                if (ownAuthorityBlockedCount > 0 && ownAuthorityBlockedCount == skipped.size) {
                    CatLinkAttachmentManager.showToast(
                        appCtx,
                        "该文件已在猫猫连线内，请直接使用预览页或消息的「转发」按钮",
                    )
                    return false
                }
                if (skipped.isNotEmpty()) {
                    val errBatch = IncomingShareProtocol.StagedShareBatch(
                        batchId = batchId,
                        createdAtMs = System.currentTimeMillis(),
                        mode = "share",
                        text = "",
                        subject = "",
                        files = emptyList(),
                        skippedReasons = skipped.toList(),
                        batchDir = null,
                    )
                    installPendingBatchAndNotify(errBatch, generation)
                    return true
                }
                return false
            }

            // Fast path: pure text / URL share with zero files
            if (openDescriptors.isEmpty()) {
                val textBatch = IncomingShareProtocol.StagedShareBatch(
                    batchId = batchId,
                    createdAtMs = System.currentTimeMillis(),
                    mode = "share",
                    text = sharedText,
                    subject = sharedSubject,
                    files = emptyList(),
                    skippedReasons = skipped.toList(),
                    batchDir = null,
                )
                installPendingBatchAndNotify(textBatch, generation)
                CatLinkDiagLogger.log("INFO", "ShareIn", "Accepted pure text share batch=$batchId gen=$generation chars=${sharedText.length}")
                return true
            }

            val initialSkipped = skipped.toList()
            val descriptorsToStage = openDescriptors.toList()
            // Clear any stale previous batch immediately so resuming MainActivity never flashes an older share modal
            clearPendingBatchBeforeAsyncStage()

            // Stage files asynchronously off the main thread using already-opened ParcelFileDescriptors
            stagingExecutor.execute {
                val batchDir = File(File(appCtx.cacheDir, INBOX_DIR_NAME), batchId)
                val stagedFiles = ArrayList<IncomingShareProtocol.StagedShareFile>()
                val workerSkipped = ArrayList<String>(initialSkipped)
                var batchTotalCopiedBytes = 0L
                var superseded = false

                try {
                    if (generation != shareGeneration.get()) {
                        superseded = true
                        return@execute
                    }
                    if (!batchDir.exists()) batchDir.mkdirs()
                    val buf = ByteArray(64 * 1024)
                    for (desc in descriptorsToStage) {
                        if (generation != shareGeneration.get()) {
                            superseded = true
                            break
                        }
                        val outFile = File(batchDir, "${desc.id}.bin")
                        var copiedBytes = 0L
                        var nextSpaceCheckBytes = 4L * 1024L * 1024L
                        var exceededSingle = false
                        var exceededBatch = false
                        var exceededStorage = false
                        try {
                            FileInputStream(desc.pfd.fileDescriptor).use { input ->
                                FileOutputStream(outFile).use { output ->
                                    while (true) {
                                        if (generation != shareGeneration.get()) {
                                            superseded = true
                                            break
                                        }
                                        val n = input.read(buf)
                                        if (n < 0) break
                                        if (n == 0) continue
                                        copiedBytes += n.toLong()
                                        if (copiedBytes > IncomingShareProtocol.MAX_SINGLE_FILE_BYTES) {
                                            exceededSingle = true
                                            break
                                        }
                                        if (batchTotalCopiedBytes + copiedBytes > IncomingShareProtocol.MAX_BATCH_TOTAL_BYTES) {
                                            exceededBatch = true
                                            break
                                        }
                                        if (copiedBytes >= nextSpaceCheckBytes) {
                                            nextSpaceCheckBytes = copiedBytes + 4L * 1024L * 1024L
                                            val avail = try {
                                                batchDir.usableSpace
                                            } catch (_: Throwable) {
                                                Long.MAX_VALUE
                                            }
                                            if (avail != Long.MAX_VALUE && avail < IncomingShareProtocol.MIN_FREE_STORAGE_RESERVE_BYTES) {
                                                exceededStorage = true
                                                break
                                            }
                                        }
                                        output.write(buf, 0, n)
                                    }
                                    if (!superseded && !exceededSingle && !exceededBatch && !exceededStorage) {
                                        output.flush()
                                    }
                                }
                            }
                        } catch (t: Throwable) {
                            CatLinkDiagLogger.log("WARN", "ShareIn", "Copy failed for ${desc.displayName}: ${t.javaClass.simpleName}: ${t.message}")
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("读取「${desc.displayName}」失败，已跳过")
                            continue
                        } finally {
                            try { desc.pfd.close() } catch (_: Exception) {}
                        }

                        if (superseded) {
                            try { outFile.delete() } catch (_: Exception) {}
                            break
                        }
                        if (exceededStorage) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("手机剩余存储空间不足，无法暂存「${desc.displayName}」")
                            continue
                        }
                        if (exceededSingle) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("「${desc.displayName}」超过 4 GiB 单文件上限，已跳过")
                            continue
                        }
                        if (exceededBatch) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("「${desc.displayName}」超出单次分享 4 GiB 总大小上限，已跳过")
                            continue
                        }
                        if (copiedBytes <= 0L) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("「${desc.displayName}」为空文件，已跳过")
                            continue
                        }

                        batchTotalCopiedBytes += copiedBytes
                        stagedFiles.add(
                            IncomingShareProtocol.StagedShareFile(
                                id = desc.id,
                                name = desc.displayName,
                                mimeType = desc.mimeType,
                                sizeBytes = copiedBytes,
                                isImage = IncomingShareProtocol.isPreviewableImage(desc.mimeType, desc.displayName),
                                diskFile = outFile,
                            )
                        )
                    }

                    if (superseded || generation != shareGeneration.get()) {
                        deleteDirQuietly(batchDir)
                        CatLinkDiagLogger.log("INFO", "ShareIn", "Aborted superseded share batch=$batchId gen=$generation")
                        return@execute
                    }

                    if (stagedFiles.isEmpty()) {
                        deleteDirQuietly(batchDir)
                    }
                    if (stagedFiles.isEmpty() && sharedText.isEmpty() && sharedSubject.isEmpty() && workerSkipped.isEmpty()) {
                        return@execute
                    }
                    val batch = IncomingShareProtocol.StagedShareBatch(
                        batchId = batchId,
                        createdAtMs = System.currentTimeMillis(),
                        mode = "share",
                        text = sharedText,
                        subject = sharedSubject,
                        files = stagedFiles.toList(),
                        skippedReasons = workerSkipped.toList(),
                        batchDir = if (stagedFiles.isNotEmpty()) batchDir else null,
                    )
                    val installed = installPendingBatchAndNotify(batch, generation)
                    if (installed) {
                        CatLinkDiagLogger.log(
                            "INFO",
                            "ShareIn",
                            "Staged share action=$action batch=$batchId gen=$generation files=${stagedFiles.size} skipped=${workerSkipped.size} textChars=${sharedText.length}"
                        )
                    }
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "ShareIn", "Stage batch failed: ${t.javaClass.simpleName}: ${t.message}")
                    deleteDirQuietly(batchDir)
                } finally {
                    for (desc in descriptorsToStage) {
                        try { desc.pfd.close() } catch (_: Exception) {}
                    }
                }
            }
            return true
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "ShareIn", "handleIncomingIntent failed: ${t.javaClass.simpleName}: ${t.message}")
            for (desc in openDescriptors) {
                try { desc.pfd.close() } catch (_: Exception) {}
            }
            return false
        }
    }

    /**
     * Stages an in-app attachment opened inside `AttachmentViewerActivity` so the user can
     * forward it to any CatLink conversation, board, or File Transfer Helper without leaving the app.
     */
    fun stageInAppForwardFromViewer(
        context: Context,
        rawUrl: String,
        displayName: String,
        mimeType: String,
        expectedBytes: Long,
        cachedFile: File?,
        sourceEntityId: String? = null,
    ): Boolean {
        val appCtx = context.applicationContext
        val safeRelPath = IncomingShareProtocol.extractSafeGatewayRelativePath(rawUrl)
        val gatewayFileId = IncomingShareProtocol.extractGatewayFileId(rawUrl)
        val rawCleanMime = IncomingShareProtocol.normalizeMimeType(mimeType)
        val cleanName = IncomingShareProtocol.sanitizeSharedFileName(
            rawName = displayName,
            mimeType = rawCleanMime,
            fallbackIndex = 1,
            systemMimeExtFallback = { mime ->
                try {
                    MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
                } catch (_: Throwable) {
                    null
                }
            },
        )
        val cleanMime = if (rawCleanMime == "application/octet-stream") {
            AttachmentFileHelpers.resolveMimeType(cleanName, rawCleanMime)
        } else {
            rawCleanMime
        }
        val validCached = cachedFile?.takeIf { it.isFile && it.length() > 0L && it.length() <= IncomingShareProtocol.MAX_SINGLE_FILE_BYTES }
        if (safeRelPath == null && validCached == null) {
            return false
        }

        val cleanSourceEntityId = sourceEntityId?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedSourceScope = when (cleanSourceEntityId) {
            "owner:transfer" -> "transfer"
            null -> null
            else -> "uploads"
        }

        val generation = shareGeneration.incrementAndGet()
        val batchId = "fw_${System.currentTimeMillis().toString(36)}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
        val itemId = "f_1_${UUID.randomUUID().toString().replace("-", "").take(8)}"

        // Zero-copy fast path: expose gateway file_id + source_url for zero-reupload forwarding,
        // and if validCached exists, also bind diskFile (with batchDir=null so consume never deletes download cache)
        // so frontend can transparently fall back to local cached upload if gateway LRU evicted file_id.
        if (safeRelPath != null) {
            val sizeBytes = validCached?.length() ?: expectedBytes.coerceAtLeast(0L)
            val batch = IncomingShareProtocol.StagedShareBatch(
                batchId = batchId,
                createdAtMs = System.currentTimeMillis(),
                mode = "forward",
                sourceEntityId = cleanSourceEntityId,
                text = "",
                subject = "",
                files = listOf(
                    IncomingShareProtocol.StagedShareFile(
                        id = itemId,
                        name = cleanName,
                        mimeType = cleanMime,
                        sizeBytes = sizeBytes,
                        isImage = IncomingShareProtocol.isPreviewableImage(cleanMime, cleanName),
                        diskFile = validCached,
                        fileId = gatewayFileId,
                        sourceUrl = safeRelPath,
                        sourceScope = resolvedSourceScope,
                    )
                ),
                skippedReasons = emptyList(),
                batchDir = null,
            )
            installPendingBatchAndNotify(batch, generation)
            CatLinkDiagLogger.log("INFO", "ShareIn", "Queued in-app viewer forward batch=$batchId fileId=${gatewayFileId ?: "-"} src=${cleanSourceEntityId ?: "-"}")
            return true
        }

        // Local cached fallback if rawUrl had no gateway path
        val srcFile = validCached ?: return false
        clearPendingBatchBeforeAsyncStage()
        stagingExecutor.execute {
            val batchDir = File(File(appCtx.cacheDir, INBOX_DIR_NAME), batchId)
            try {
                if (generation != shareGeneration.get()) return@execute
                if (!batchDir.exists()) batchDir.mkdirs()
                val outFile = File(batchDir, "$itemId.bin")
                srcFile.copyTo(outFile, overwrite = true)
                if (generation != shareGeneration.get()) {
                    deleteDirQuietly(batchDir)
                    return@execute
                }
                val batch = IncomingShareProtocol.StagedShareBatch(
                    batchId = batchId,
                    createdAtMs = System.currentTimeMillis(),
                    mode = "forward",
                    sourceEntityId = cleanSourceEntityId,
                    text = "",
                    subject = "",
                    files = listOf(
                        IncomingShareProtocol.StagedShareFile(
                            id = itemId,
                            name = cleanName,
                            mimeType = cleanMime,
                            sizeBytes = outFile.length(),
                            isImage = IncomingShareProtocol.isPreviewableImage(cleanMime, cleanName),
                            diskFile = outFile,
                            fileId = null,
                            sourceUrl = null,
                            sourceScope = resolvedSourceScope,
                        )
                    ),
                    skippedReasons = emptyList(),
                    batchDir = batchDir,
                )
                installPendingBatchAndNotify(batch, generation)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "ShareIn", "stageInAppForwardFromViewer copy failed: ${t.message}")
                deleteDirQuietly(batchDir)
            }
        }
        return true
    }

    private fun clearPendingBatchBeforeAsyncStage() {
        val prevToDelete: File?
        synchronized(batchLock) {
            val prev = pendingBatchRef.getAndSet(null)
            prevToDelete = if (prev != null) scheduleDeleteBatchDirLocked(prev.batchId, prev.batchDir) else null
        }
        if (prevToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(prevToDelete) }
        }
    }

    private fun installPendingBatchAndNotify(
        batch: IncomingShareProtocol.StagedShareBatch,
        generation: Long,
    ): Boolean {
        val prevToDelete: File?
        synchronized(batchLock) {
            if (generation != shareGeneration.get()) {
                val staleDir = scheduleDeleteBatchDirLocked(batch.batchId, batch.batchDir)
                if (staleDir != null) {
                    stagingExecutor.execute { deleteDirQuietly(staleDir) }
                }
                return false
            }
            val prev = pendingBatchRef.getAndSet(batch)
            prevToDelete = if (prev != null && prev.batchId != batch.batchId) {
                scheduleDeleteBatchDirLocked(prev.batchId, prev.batchDir)
            } else {
                null
            }
        }
        if (prevToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(prevToDelete) }
        }
        replayPendingToUi()
        return true
    }

    data class ResolvedStagedShareFile(
        val file: File,
        val fileName: String,
        val mimeType: String,
        val sizeBytes: Long,
        private val onClose: (() -> Unit)? = null,
    ) : AutoCloseable {
        private val closed = AtomicBoolean(false)

        override fun close() {
            if (closed.compareAndSet(false, true)) {
                try {
                    onClose?.invoke()
                } catch (_: Throwable) {
                }
            }
        }
    }

    /**
     * Resolves a staged file from the currently active share batch for zero-WebView-RAM native
     * chunked uploading (`POST /_local/shared-inbox/upload/<batchId>/<fileId>`).
     *
     * Callers MUST close the returned [ResolvedStagedShareFile] (e.g. via `.use { ... }`) so the
     * active batch directory remains pinned against concurrent deletion while uploading.
     */
    fun resolveStagedShareFile(batchId: String, fileId: String): ResolvedStagedShareFile? {
        val cleanBatch = batchId.trim()
        val cleanFileId = fileId.trim()
        if (cleanBatch.isEmpty() || cleanFileId.isEmpty()) return null
        if (cleanBatch.contains('/') || cleanBatch.contains('\\') || cleanBatch.contains("..")) return null
        if (cleanFileId.contains('/') || cleanFileId.contains('\\') || cleanFileId.contains("..")) return null
        synchronized(batchLock) {
            val batch = pendingBatchRef.get() ?: return null
            if (batch.batchId != cleanBatch) return null
            val entry = batch.files.firstOrNull { it.id == cleanFileId } ?: return null
            val diskFile = entry.diskFile ?: return null
            if (!diskFile.isFile || !diskFile.canRead()) return null
            val len = diskFile.length()
            if (len <= 0L) return null
            activeBatchPins.computeIfAbsent(cleanBatch) { AtomicInteger(0) }.incrementAndGet()
            return ResolvedStagedShareFile(
                file = diskFile,
                fileName = entry.name,
                mimeType = entry.mimeType,
                sizeBytes = len,
                onClose = { releaseBatchPin(cleanBatch) },
            )
        }
    }

    fun getPendingShareJson(): String {
        val batch = pendingBatchRef.get() ?: return ""
        return IncomingShareProtocol.buildSharePayloadJson(batch)
    }

    fun replayPendingToUi() {
        val batch = pendingBatchRef.get() ?: return
        val payloadJson = IncomingShareProtocol.buildSharePayloadJson(batch)
        RelayPushService.broadcastRealtimeEvent("""{"type":"incoming_share","data":$payloadJson}""")
    }

    fun consumePendingShare(batchId: String?): Boolean {
        val target = batchId?.trim().orEmpty()
        val dirToDelete: File?
        val consumedId: String
        synchronized(batchLock) {
            val current = pendingBatchRef.get() ?: return false
            if (target.isNotEmpty() && current.batchId != target) {
                return false
            }
            if (!pendingBatchRef.compareAndSet(current, null)) {
                return false
            }
            dirToDelete = scheduleDeleteBatchDirLocked(current.batchId, current.batchDir)
            consumedId = current.batchId
        }
        if (dirToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(dirToDelete) }
        }
        CatLinkDiagLogger.log("INFO", "ShareIn", "Consumed share batch=$consumedId")
        return true
    }

    /**
     * Atomically adopts kept files from the active share/forward batch into the persistent
     * [NativeOutboxFileVault] (`filesDir/outbox/`).
     *
     * Security invariant: `allowedMoveRoot` is strictly locked to `cacheDir/shared_inbox` so
     * external system shares use fast same-filesystem move while in-app forwards referencing
     * viewer download caches always stream-copy and never mutate or delete viewer cache files.
     */
    fun adoptBatchFilesToOutboxVault(
        cacheDir: File,
        batchId: String,
        keptFileIds: Set<String>,
        vault: NativeOutboxFileVault,
    ): JSONObject {
        val targetBatchId = batchId.trim()
        if (targetBatchId.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "INVALID_BATCH_ID")
        }
        val allowedMoveRoot = File(cacheDir, INBOX_DIR_NAME)
        val dirToDelete: File?
        val filesArr = JSONArray()
        val adoptedIds = ArrayList<String>()

        synchronized(batchLock) {
            val current = pendingBatchRef.get()
            if (current == null || current.batchId != targetBatchId) {
                return JSONObject().put("ok", false).put("error", "SHARE_BATCH_NOT_FOUND")
            }

            val selected = if (keptFileIds.isEmpty()) {
                emptyList()
            } else {
                current.files.filter { keptFileIds.contains(it.id) }
            }
            if (keptFileIds.isNotEmpty() && selected.size != keptFileIds.size) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "PARTIAL_FILES_MISSING")
            }

            // Pre-flight existence & quota check before touching shared_inbox.
            var totalSelectedBytes = 0L
            for (entry in selected) {
                val diskFile = entry.diskFile
                if (diskFile == null || !diskFile.isFile || !diskFile.canRead()) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "附件「${entry.name}」本地缓存不可用，请重新选择或分享")
                }
                val fileSize = diskFile.length()
                if (fileSize > NativeOutboxFileVault.MAX_SINGLE_FILE_BYTES) {
                    return JSONObject()
                        .put("ok", false)
                        .put("error", "附件「${entry.name}」超过 4 GiB 单文件上限")
                }
                totalSelectedBytes += fileSize
            }
            if (totalSelectedBytes > 0L &&
                vault.totalBytes() + vault.reservedBytes() + totalSelectedBytes > NativeOutboxFileVault.MAX_TOTAL_VAULT_BYTES
            ) {
                return JSONObject()
                    .put("ok", false)
                    .put("error", "本地待发箱空间不足，请先清理待发项")
            }

            // Use non-destructive copy when adopting multiple files so any mid-batch rollback preserves all source files intact.
            val moveRootForBatch: File? = if (selected.size <= 1) allowedMoveRoot else null
            try {
                for (entry in selected) {
                    val diskFile = entry.diskFile!!
                    val meta = vault.adoptFile(
                        sourceFile = diskFile,
                        allowedMoveRoot = moveRootForBatch,
                        fileName = entry.name,
                        mimeType = entry.mimeType,
                    )
                    adoptedIds.add(meta.vaultId)
                    filesArr.put(
                        JSONObject()
                            .put("source_file_id", entry.id)
                            .put("vault_id", meta.vaultId)
                            .put("name", meta.fileName)
                            .put("mime_type", meta.mimeType)
                            .put("size_bytes", meta.sizeBytes)
                            .put("sha256", meta.sha256)
                    )
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                for (vid in adoptedIds) {
                    try {
                        vault.delete(vid)
                    } catch (_: Throwable) {
                    }
                }
                CatLinkDiagLogger.log(
                    "WARN",
                    "ShareIn",
                    "adoptBatchFilesToOutboxVault failed batch=$targetBatchId: ${t.javaClass.simpleName}: ${t.message}"
                )
                return JSONObject()
                    .put("ok", false)
                    .put("error", t.message?.takeIf { it.isNotBlank() } ?: "ADOPT_FAILED")
            }

            pendingBatchRef.compareAndSet(current, null)
            dirToDelete = scheduleDeleteBatchDirLocked(current.batchId, current.batchDir)
        }

        if (dirToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(dirToDelete) }
        }
        CatLinkDiagLogger.log(
            "INFO",
            "ShareIn",
            "Adopted ${adoptedIds.size} file(s) from batch=$targetBatchId into outbox vault"
        )
        return JSONObject()
            .put("ok", true)
            .put("files", filesArr)
    }

    fun cleanupStaleInboxAsync(cacheDir: File) {
        stagingExecutor.execute {
            try {
                val root = File(cacheDir, INBOX_DIR_NAME)
                if (!root.isDirectory) return@execute
                val activeBatchId = pendingBatchRef.get()?.batchId
                val now = System.currentTimeMillis()
                root.listFiles()?.forEach { child ->
                    if (child.name == activeBatchId || isBatchPinned(child.name)) return@forEach
                    if (now - child.lastModified() > IncomingShareProtocol.STALE_BATCH_AGE_MS) {
                        deleteDirQuietly(child)
                    }
                }
            } catch (_: Throwable) {
            }
        }
    }

    private fun buildNotFoundResponse(): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Not Found",
            hashMapOf(
                "Cache-Control" to "no-store",
                "X-Content-Type-Options" to "nosniff",
            ),
            ByteArrayInputStream(ByteArray(0)),
        )
    }

    fun createAssetPathHandler(): WebViewAssetLoader.PathHandler {
        return WebViewAssetLoader.PathHandler { relPath ->
            val parsed = IncomingShareProtocol.parseSharedAssetPath(relPath) ?: return@PathHandler buildNotFoundResponse()
            val (batchId, fileId) = parsed
            val batch = pendingBatchRef.get() ?: return@PathHandler buildNotFoundResponse()
            if (batch.batchId != batchId) return@PathHandler buildNotFoundResponse()
            val entry = batch.files.firstOrNull { it.id == fileId } ?: return@PathHandler buildNotFoundResponse()
            val diskFile = entry.diskFile ?: return@PathHandler buildNotFoundResponse()
            if (!diskFile.isFile) return@PathHandler buildNotFoundResponse()
            try {
                val headers = hashMapOf(
                    "Cache-Control" to "no-store",
                    "Content-Length" to diskFile.length().toString(),
                    "X-Content-Type-Options" to "nosniff",
                )
                WebResourceResponse(
                    entry.mimeType,
                    null,
                    200,
                    "OK",
                    headers,
                    FileInputStream(diskFile),
                )
            } catch (_: Throwable) {
                buildNotFoundResponse()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun extractSingleStreamUri(intent: Intent): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
    }

    @Suppress("DEPRECATION")
    private fun extractMultipleStreamUris(intent: Intent): List<Uri> {
        val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
        }
        return list?.filterNotNull().orEmpty()
    }

    private fun queryDisplayNameAndSize(
        resolver: android.content.ContentResolver,
        uri: Uri,
    ): Pair<String?, Long> {
        var name: String? = null
        var size = -1L
        try {
            resolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        name = cursor.getString(nameIdx)
                    }
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        size = cursor.getLong(sizeIdx)
                    }
                }
            }
        } catch (_: Throwable) {
        }
        if (name.isNullOrBlank()) {
            name = uri.lastPathSegment
        }
        return name to size
    }

    private fun deleteDirQuietly(dir: File) {
        try {
            if (dir.isDirectory) {
                dir.listFiles()?.forEach { child -> deleteDirQuietly(child) }
            }
            dir.delete()
        } catch (_: Throwable) {
        }
    }
}
