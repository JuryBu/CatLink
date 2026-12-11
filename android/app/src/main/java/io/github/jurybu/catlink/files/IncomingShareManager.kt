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
import io.github.jurybu.catlink.RelayPushService
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure JVM-testable security validation, filename sanitization, and payload serialization
 * for incoming Android system Share intents (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 */
object IncomingShareProtocol {

    const val MAX_SHARED_FILES = 10
    const val MAX_SINGLE_FILE_BYTES = 64L * 1024L * 1024L
    const val MAX_BATCH_TOTAL_BYTES = 160L * 1024L * 1024L
    const val MAX_SHARED_TEXT_CHARS = 65_536
    const val STALE_BATCH_AGE_MS = 30L * 60L * 1000L
    const val SHARED_ASSET_PATH_PREFIX = "/shared-inbox/"
    const val SHARED_ASSET_ORIGIN_URL = "https://appassets.androidplatform.net/shared-inbox/"

    private val SAFE_ID_SEGMENT_RE = Regex("^[A-Za-z0-9_-]{4,64}$")
    private val INVALID_FILENAME_CHARS_RE = Regex("[\\\\/:*?\"<>|\\u0000-\\u001F\\u007F]+")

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
        val diskFile: File,
    )

    data class StagedShareBatch(
        val batchId: String,
        val createdAtMs: Long,
        val text: String,
        val subject: String,
        val files: List<StagedShareFile>,
        val skippedReasons: List<String>,
        val batchDir: File?,
    )

    /**
     * Strictly allows only `content://` URIs so malicious apps can never trick CatLink into
     * reading private `file:///data/data/...` config or token files.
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
            filesArr.put(
                JSONObject()
                    .put("id", f.id)
                    .put("name", f.name)
                    .put("mime_type", f.mimeType)
                    .put("size_bytes", f.sizeBytes)
                    .put("is_image", f.isImage)
                    .put("url", "${SHARED_ASSET_ORIGIN_URL}${batch.batchId}/${f.id}")
            )
        }
        val skippedArr = JSONArray()
        for (reason in batch.skippedReasons) {
            skippedArr.put(reason)
        }
        return JSONObject()
            .put("batch_id", batch.batchId)
            .put("created_at_ms", batch.createdAtMs)
            .put("text", batch.text)
            .put("subject", batch.subject)
            .put("files", filesArr)
            .put("skipped_reasons", skippedArr)
            .toString()
    }
}

/**
 * Runtime coordinator for Android system Share Target (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 *
 * Security & lifecycle invariants:
 * - Synchronously opens `ParcelFileDescriptor` handles while the temporary
 *   `FLAG_GRANT_READ_URI_PERMISSION` grant is guaranteed active, then copies streams off
 *   the UI thread into private `cacheDir/shared_inbox/<batchId>/`.
 * - Enforces generation ordering (`shareGeneration`) so a slower background file copy can never
 *   overwrite a newer incoming text or file share.
 * - Rejects `file://` URIs and any `content://` URI owned by CatLink's own package/providers.
 * - Enforces strict streaming byte caps (64 MiB/file, 160 MiB/batch, max 10 files).
 * - Serves staged files strictly to CatLink's own WebView via same-origin `WebViewAssetLoader`
 *   under `/shared-inbox/<batchId>/<fileId>` (zero loopback TCP exposure; missing paths return 404).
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

    fun handleIncomingIntent(context: Context, intent: Intent?): Boolean {
        if (intent == null) return false
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return false
        }
        val action = intent.action ?: return false
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) {
            return false
        }

        val appCtx = context.applicationContext
        val rawText = try {
            intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        } catch (_: Throwable) {
            null
        }
        val rawSubject = try {
            intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
        } catch (_: Throwable) {
            null
        }
        val (sharedText, sharedSubject) = IncomingShareProtocol.normalizeSharedText(rawText, rawSubject)
        val intentMime = intent.type?.trim().orEmpty()

        val rawUris = LinkedHashSet<Uri>()
        try {
            if (action == Intent.ACTION_SEND) {
                extractSingleStreamUri(intent)?.let { rawUris.add(it) }
            } else {
                extractMultipleStreamUris(intent).forEach { rawUris.add(it) }
            }
            // Fallback: some apps attach shared URIs via ClipData even when EXTRA_STREAM is omitted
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

            for ((idx, uri) in uriList.take(IncomingShareProtocol.MAX_SHARED_FILES).withIndex()) {
                if (!IncomingShareProtocol.isAllowedShareUriScheme(uri.scheme)) {
                    skipped.add("已拦截不安全的本地路径来源（仅支持标准系统内容分享）")
                    CatLinkDiagLogger.log("WARN", "ShareIn", "Rejected disallowed share URI scheme=${uri.scheme}")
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
                val resolvedMime = IncomingShareProtocol.normalizeMimeType(queriedMime, intentMime)
                val cleanName = IncomingShareProtocol.sanitizeSharedFileName(
                    rawName = queriedName,
                    mimeType = resolvedMime,
                    fallbackIndex = idx + 1,
                    systemMimeExtFallback = { mime ->
                        try {
                            MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
                        } catch (_: Throwable) {
                            null
                        }
                    },
                )
                if (queriedSize > IncomingShareProtocol.MAX_SINGLE_FILE_BYTES) {
                    skipped.add("「$cleanName」超过 64 MiB 单文件上限，已跳过")
                    continue
                }
                if (queriedSize > 0L && estimatedTotalBytes + queriedSize > IncomingShareProtocol.MAX_BATCH_TOTAL_BYTES) {
                    skipped.add("「$cleanName」超出单次分享 160 MiB 总大小上限，已跳过")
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
                if (skipped.isNotEmpty()) {
                    val errBatch = IncomingShareProtocol.StagedShareBatch(
                        batchId = batchId,
                        createdAtMs = System.currentTimeMillis(),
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
                        var exceededSingle = false
                        var exceededBatch = false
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
                                        output.write(buf, 0, n)
                                    }
                                    if (!superseded && !exceededSingle && !exceededBatch) {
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
                        if (exceededSingle) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("「${desc.displayName}」超过 64 MiB 单文件上限，已跳过")
                            continue
                        }
                        if (exceededBatch) {
                            try { outFile.delete() } catch (_: Exception) {}
                            workerSkipped.add("「${desc.displayName}」超出单次分享 160 MiB 总大小上限，已跳过")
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
                            "Staged share batch=$batchId gen=$generation files=${stagedFiles.size} skipped=${workerSkipped.size} textChars=${sharedText.length}"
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

    private fun installPendingBatchAndNotify(
        batch: IncomingShareProtocol.StagedShareBatch,
        generation: Long,
    ): Boolean {
        val prevToDelete: File?
        synchronized(batchLock) {
            if (generation != shareGeneration.get()) {
                batch.batchDir?.let { staleDir ->
                    stagingExecutor.execute { deleteDirQuietly(staleDir) }
                }
                return false
            }
            val prev = pendingBatchRef.getAndSet(batch)
            prevToDelete = if (prev != null && prev.batchId != batch.batchId) prev.batchDir else null
        }
        if (prevToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(prevToDelete) }
        }
        replayPendingToUi()
        return true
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
            dirToDelete = current.batchDir
            consumedId = current.batchId
        }
        if (dirToDelete != null) {
            stagingExecutor.execute { deleteDirQuietly(dirToDelete) }
        }
        CatLinkDiagLogger.log("INFO", "ShareIn", "Consumed share batch=$consumedId")
        return true
    }

    fun cleanupStaleInboxAsync(cacheDir: File) {
        stagingExecutor.execute {
            try {
                val root = File(cacheDir, INBOX_DIR_NAME)
                if (!root.isDirectory) return@execute
                val activeBatchId = pendingBatchRef.get()?.batchId
                val now = System.currentTimeMillis()
                root.listFiles()?.forEach { child ->
                    if (child.name == activeBatchId) return@forEach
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
            if (!entry.diskFile.isFile) return@PathHandler buildNotFoundResponse()
            try {
                val headers = hashMapOf(
                    "Cache-Control" to "no-store",
                    "Content-Length" to entry.diskFile.length().toString(),
                    "X-Content-Type-Options" to "nosniff",
                )
                WebResourceResponse(
                    entry.mimeType,
                    null,
                    200,
                    "OK",
                    headers,
                    FileInputStream(entry.diskFile),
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
