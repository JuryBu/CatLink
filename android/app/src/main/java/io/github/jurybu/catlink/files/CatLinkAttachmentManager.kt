package io.github.jurybu.catlink.files

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.widget.Toast
import androidx.core.content.FileProvider
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayPushService
import io.github.jurybu.catlink.social.SocialManager
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Manages streaming local attachment caching (LAN & 5G CBIN-V1 via LocalHttpProxyBridge),
 * bounded LRU disk hygiene (<= 256 MiB), cooperative cancellation, and native Android actions:
 * - In-app rich full-screen viewer (WebGL2 HTML / Markdown / native PDF / OOXML Office /
 *   native Video & Audio / LaTeX / CSV / SVG / ZIP manifest / formatted JSON & code)
 * - Open with external apps (format-matched MIME via FileProvider ACTION_VIEW chooser)
 * - Save to public Downloads/CatLink (MediaStore on Android 10+ zero permission)
 * - Share / forward to WeChat / QQ friends (ACTION_SEND with ClipData URI grant)
 */
object CatLinkAttachmentManager {

    private const val MAX_CACHE_TOTAL_BYTES = 256L * 1024L * 1024L
    private const val MAX_SINGLE_FILE_BYTES = AttachmentFileHelpers.MAX_HTML_CACHE_BYTES
    private const val STREAM_BUFFER_BYTES = 65_536

    @Volatile
    var lastUiDarkTheme: Boolean? = null

    private val downloadExecutor = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "catlink-att-dl").apply { isDaemon = true }
    }

    private val saveExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-att-save").apply { isDaemon = true }
    }

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(300, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    private class BucketLockEntry {
        var refs: Int = 0
    }

    private val activeBuckets = ConcurrentHashMap.newKeySet<String>()
    private val bucketLocksGuard = Any()
    private val inFlightDownloads = HashMap<String, BucketLockEntry>()

    class DownloadCancelHandle {
        private val cancelled = AtomicBoolean(false)

        @Volatile
        private var activeCall: Call? = null

        fun isCancelled(): Boolean = cancelled.get()

        fun attachCall(call: Call) {
            activeCall = call
            if (cancelled.get()) {
                try {
                    call.cancel()
                } catch (_: Exception) {
                }
            }
        }

        fun clearCall(call: Call) {
            if (activeCall === call) {
                activeCall = null
            }
        }

        fun cancel() {
            cancelled.set(true)
            val call = activeCall
            if (call != null) {
                try {
                    call.cancel()
                } catch (_: Exception) {
                }
            }
        }
    }

    data class DownloadProgress(
        val url: String,
        val fileName: String,
        val phase: String,
        val percent: Int,
        val downloadedBytes: Long,
        val totalBytes: Long,
        val message: String,
    ) {
        fun toEventJson(): String = JSONObject()
            .put("type", "attachment_progress")
            .put(
                "data",
                JSONObject()
                    .put("url", url)
                    .put("name", fileName)
                    .put("phase", phase)
                    .put("percent", percent.coerceIn(0, 100))
                    .put("downloaded_bytes", downloadedBytes)
                    .put("total_bytes", totalBytes)
                    .put("message", message)
            )
            .toString()
    }

    private fun acquireBucketLock(bucketId: String): BucketLockEntry {
        synchronized(bucketLocksGuard) {
            val entry = inFlightDownloads.getOrPut(bucketId) { BucketLockEntry() }
            entry.refs++
            return entry
        }
    }

    private fun releaseBucketLock(bucketId: String, entry: BucketLockEntry) {
        synchronized(bucketLocksGuard) {
            entry.refs--
            if (entry.refs <= 0 && inFlightDownloads[bucketId] === entry) {
                inFlightDownloads.remove(bucketId)
            }
        }
    }

    fun cacheRootDir(context: Context): File {
        val dir = File(context.applicationContext.cacheDir, "downloads")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun resolveCachedFile(context: Context, rawUrl: String, fileName: String): File {
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val bucketId = AttachmentFileHelpers.computeCacheBucketId(cleanUrl, safeName)
        val bucketDir = File(cacheRootDir(context), bucketId)
        return File(bucketDir, safeName)
    }

    fun isCached(context: Context, rawUrl: String, fileName: String): Boolean {
        val f = resolveCachedFile(context, rawUrl, fileName)
        if (f.isFile && f.length() > 0L) return true
        val socialBundleId = CatLinkNativeHelpers.extractSocialMediaBundleId(rawUrl)
        if (socialBundleId != null && SocialManager.hasLocalMediaFile(context, socialBundleId)) {
            return true
        }
        return false
    }

    fun queryCacheStatusMapJson(context: Context, itemsJson: String): String {
        val out = JSONObject()
        try {
            val arr = JSONArray(itemsJson)
            val count = minOf(arr.length(), 100)
            for (i in 0 until count) {
                val item = arr.optJSONObject(i) ?: continue
                val key = item.optString("key", "").trim()
                val url = item.optString("url", "").trim()
                val name = item.optString("name", "").trim()
                if (key.isNotEmpty() && url.isNotEmpty() && name.isNotEmpty()) {
                    out.put(key, isCached(context, url, name))
                }
            }
        } catch (_: Exception) {
        }
        return out.toString()
    }

    fun markBucketActive(bucketId: String) {
        if (bucketId.isNotBlank()) activeBuckets.add(bucketId)
    }

    fun unmarkBucketActive(bucketId: String) {
        if (bucketId.isNotBlank()) activeBuckets.remove(bucketId)
    }

    /**
     * Synchronously ensure attachment is cached on local disk (call from background thread only).
     */
    @Throws(IOException::class)
    fun ensureCachedBlocking(
        context: Context,
        rawUrl: String,
        fileName: String,
        expectedBytes: Long = 0L,
        forceRedownload: Boolean = false,
        cancelHandle: DownloadCancelHandle? = null,
        onProgress: ((DownloadProgress) -> Unit)? = null,
    ): File {
        val appCtx = context.applicationContext
        val bridgePort = RelayPushService.localBridgePort
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val socialBundleId = CatLinkNativeHelpers.extractSocialMediaBundleId(cleanUrl)
        if (socialBundleId == null && !CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, bridgePort)) {
            throw IOException("仅允许从已认证的本地加密代理或本地社交解密媒体库读取附件")
        }
        if (cancelHandle?.isCancelled() == true) {
            throw IOException("下载已取消")
        }
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val bucketId = AttachmentFileHelpers.computeCacheBucketId(cleanUrl, safeName)
        val bucketDir = File(cacheRootDir(appCtx), bucketId)
        val targetFile = File(bucketDir, safeName)

        val lock = acquireBucketLock(bucketId)
        try {
            synchronized(lock) {
                if (cancelHandle?.isCancelled() == true) {
                    throw IOException("下载已取消")
                }
                if (!forceRedownload && targetFile.isFile && targetFile.length() > 0L) {
                    val now = System.currentTimeMillis()
                    targetFile.setLastModified(now)
                    bucketDir.setLastModified(now)
                    onProgress?.invoke(
                        DownloadProgress(
                            url = cleanUrl,
                            fileName = safeName,
                            phase = "ready",
                            percent = 100,
                            downloadedBytes = targetFile.length(),
                            totalBytes = targetFile.length(),
                            message = "已从本地缓存秒开",
                        )
                    )
                    return targetFile
                }

                if (!bucketDir.exists()) bucketDir.mkdirs()
                val tmpFile = File(bucketDir, "$safeName.${System.nanoTime()}.dl.tmp")
                if (tmpFile.exists()) tmpFile.delete()

                // Direct local decrypted read for /social-media/<bundle_id> (zero OkHttp, zero bridgePort dependency)
                if (socialBundleId != null) {
                    onProgress?.invoke(
                        DownloadProgress(
                            url = cleanUrl,
                            fileName = safeName,
                            phase = "downloading",
                            percent = 10,
                            downloadedBytes = 0L,
                            totalBytes = expectedBytes.coerceAtLeast(0L),
                            message = "正在准备已解密的社交附件...",
                        )
                    )
                    var ok = false
                    try {
                        val localMedia = SocialManager.resolveOrDownloadLocalMediaFile(appCtx, socialBundleId)
                        if (cancelHandle?.isCancelled() == true || Thread.currentThread().isInterrupted) {
                            throw IOException("下载已取消")
                        }
                        val totalBytes = localMedia.length()
                        if (totalBytes <= 0L) {
                            throw IOException("社交附件内容为空")
                        }
                        if (totalBytes > MAX_SINGLE_FILE_BYTES) {
                            throw IOException("文件大小超过安全下载上限 (${AttachmentFileHelpers.formatBytesReadable(MAX_SINGLE_FILE_BYTES)})")
                        }
                        var copied = 0L
                        FileInputStream(localMedia).use { input ->
                            FileOutputStream(tmpFile, false).use { fos ->
                                val buf = ByteArray(STREAM_BUFFER_BYTES)
                                while (true) {
                                    if (cancelHandle?.isCancelled() == true || Thread.currentThread().isInterrupted) {
                                        throw IOException("下载已取消")
                                    }
                                    val n = input.read(buf)
                                    if (n < 0) break
                                    if (n > 0) {
                                        copied += n.toLong()
                                        if (copied > MAX_SINGLE_FILE_BYTES) {
                                            throw IOException("文件大小超过安全下载上限")
                                        }
                                        fos.write(buf, 0, n)
                                    }
                                }
                                fos.flush()
                            }
                        }
                        if (copied <= 0L) {
                            throw IOException("社交附件内容为空")
                        }
                        if (!tmpFile.renameTo(targetFile)) {
                            tmpFile.copyTo(targetFile, overwrite = true)
                            tmpFile.delete()
                        }
                        val now = System.currentTimeMillis()
                        targetFile.setLastModified(now)
                        bucketDir.setLastModified(now)
                        ok = true
                        onProgress?.invoke(
                            DownloadProgress(
                                url = cleanUrl,
                                fileName = safeName,
                                phase = "ready",
                                percent = 100,
                                downloadedBytes = copied,
                                totalBytes = copied,
                                message = "已准备就绪",
                            )
                        )
                    } finally {
                        if (!ok) {
                            try {
                                if (tmpFile.exists()) tmpFile.delete()
                            } catch (_: Exception) {
                            }
                        }
                    }
                    pruneCacheLruQuietly(appCtx, protectBucketId = bucketId)
                    return targetFile
                }

                val store = RelayConfigStore(appCtx)
                val bearerToken = store.loadConnectionConfig().authToken.trim()
                    .ifBlank { CatLinkNativeHelpers.extractQueryToken(rawUrl) }

                onProgress?.invoke(
                    DownloadProgress(
                        url = cleanUrl,
                        fileName = safeName,
                        phase = "downloading",
                        percent = 1,
                        downloadedBytes = 0L,
                        totalBytes = expectedBytes.coerceAtLeast(0L),
                        message = "正在通过加密通道拉取文件...",
                    )
                )

                val reqBuilder = Request.Builder().url(cleanUrl).get()
                if (bearerToken.isNotEmpty()) {
                    reqBuilder.header("Authorization", "Bearer $bearerToken")
                }

                var ok = false
                val call = httpClient.newCall(reqBuilder.build())
                cancelHandle?.attachCall(call)
                try {
                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            throw IOException("下载失败 (HTTP ${resp.code})")
                        }
                        val body = resp.body ?: throw IOException("响应内容为空")
                        val contentLen = body.contentLength().let { if (it > 0L) it else expectedBytes.coerceAtLeast(0L) }
                        var downloaded = 0L
                        var lastEmitMs = 0L
                        var lastEmitPct = -1

                        FileOutputStream(tmpFile, false).use { fos ->
                            body.byteStream().use { input ->
                                val buf = ByteArray(STREAM_BUFFER_BYTES)
                                while (true) {
                                    if (cancelHandle?.isCancelled() == true || Thread.currentThread().isInterrupted) {
                                        throw IOException("下载已取消")
                                    }
                                    val n = input.read(buf)
                                    if (n < 0) break
                                    if (n > 0) {
                                        downloaded += n.toLong()
                                        if (downloaded > MAX_SINGLE_FILE_BYTES) {
                                            throw IOException("文件大小超过安全下载上限 (${AttachmentFileHelpers.formatBytesReadable(MAX_SINGLE_FILE_BYTES)})")
                                        }
                                        fos.write(buf, 0, n)
                                        val now = System.currentTimeMillis()
                                        val pct = if (contentLen > 0L) {
                                            ((downloaded * 99L) / contentLen).toInt().coerceIn(1, 99)
                                        } else {
                                            ((downloaded / (256 * 1024)).toInt().coerceIn(5, 95))
                                        }
                                        if (pct != lastEmitPct && (now - lastEmitMs >= 160L || pct >= 99)) {
                                            lastEmitMs = now
                                            lastEmitPct = pct
                                            onProgress?.invoke(
                                                DownloadProgress(
                                                    url = cleanUrl,
                                                    fileName = safeName,
                                                    phase = "downloading",
                                                    percent = pct,
                                                    downloadedBytes = downloaded,
                                                    totalBytes = contentLen,
                                                    message = if (contentLen > 0L) {
                                                        "正在下载 ${AttachmentFileHelpers.formatBytesReadable(downloaded)} / ${AttachmentFileHelpers.formatBytesReadable(contentLen)}"
                                                    } else {
                                                        "正在下载 ${AttachmentFileHelpers.formatBytesReadable(downloaded)}"
                                                    },
                                                )
                                            )
                                        }
                                    }
                                }
                            }
                            fos.flush()
                        }
                        if (downloaded <= 0L) {
                            throw IOException("下载文件内容为空")
                        }
                        // Same-directory rename is atomic on Linux/Android ext4/f2fs (avoids delete-before-rename window)
                        if (!tmpFile.renameTo(targetFile)) {
                            tmpFile.copyTo(targetFile, overwrite = true)
                            tmpFile.delete()
                        }
                        val now = System.currentTimeMillis()
                        targetFile.setLastModified(now)
                        bucketDir.setLastModified(now)
                        ok = true
                        onProgress?.invoke(
                            DownloadProgress(
                                url = cleanUrl,
                                fileName = safeName,
                                phase = "ready",
                                percent = 100,
                                downloadedBytes = downloaded,
                                totalBytes = downloaded,
                                message = "已下载完成",
                            )
                        )
                    }
                } finally {
                    cancelHandle?.clearCall(call)
                    if (!ok) {
                        try {
                            if (tmpFile.exists()) tmpFile.delete()
                        } catch (_: Exception) {
                        }
                    }
                }
                pruneCacheLruQuietly(appCtx, protectBucketId = bucketId)
                return targetFile
            }
        } finally {
            releaseBucketLock(bucketId, lock)
        }
    }

    fun launchInlineHtmlWidget(
        context: Context,
        htmlText: String,
        displayTitle: String,
        fileName: String,
        allowExternalHttps: Boolean = false,
    ): JSONObject {
        val rawBytes = htmlText.toByteArray(Charsets.UTF_8)
        if (rawBytes.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "交互网页内容为空")
        }
        val maxInlineBytes = 8 * 1024 * 1024
        if (rawBytes.size > maxInlineBytes) {
            return JSONObject().put("ok", false).put("error", "内联交互网页超过 8 MiB 上限，请作为文件附件打开")
        }
        val safeBase = AttachmentFileHelpers.sanitizeAttachmentFileName(
            fileName.ifBlank { "widget.html" }
        )
        val safeHtmlName = if (safeBase.lowercase(java.util.Locale.ROOT).endsWith(".html") ||
            safeBase.lowercase(java.util.Locale.ROOT).endsWith(".htm")
        ) {
            safeBase
        } else {
            "$safeBase.html"
        }
        return try {
            val inlineDir = File(cacheRootDir(context), "inline_widgets")
            if (!inlineDir.exists()) inlineDir.mkdirs()
            // Prune stale orphaned inline widget temp files (> 20 min old or beyond 8 files)
            val existing = inlineDir.listFiles()?.sortedBy { it.lastModified() }.orEmpty()
            val cutoff = System.currentTimeMillis() - 20L * 60L * 1000L
            for ((idx, f) in existing.withIndex()) {
                if (f.lastModified() < cutoff || existing.size - idx > 8) {
                    try {
                        f.delete()
                    } catch (_: Exception) {
                    }
                }
            }
            val token = java.util.UUID.randomUUID().toString().replace("-", "").take(16)
            val outFile = File(inlineDir, "w_${token}_${safeHtmlName}")
            FileOutputStream(outFile, false).use { fos ->
                fos.write(rawBytes)
                fos.flush()
            }
            val intent = AttachmentViewerActivity.createInlineHtmlIntent(
                context = context,
                localFilePath = outFile.absolutePath,
                displayTitle = displayTitle.trim().ifBlank { safeHtmlName },
                fileName = safeHtmlName,
                allowExternalHttps = allowExternalHttps,
            )
            val usableActivity = (context as? Activity)?.takeIf { !it.isFinishing && !it.isDestroyed }
            if (usableActivity != null) {
                usableActivity.runOnUiThread {
                    try {
                        usableActivity.startActivity(intent)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "Attachment", "startActivity inline HTML failed: ${t.message}")
                    }
                }
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.applicationContext.startActivity(intent)
            }
            JSONObject().put("ok", true).put("started", true)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "Attachment", "launchInlineHtmlWidget failed: ${t.message}")
            JSONObject().put("ok", false).put("error", t.message ?: "无法启动原生零桥交互画布")
        }
    }

    fun launchInAppViewer(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeHint: String?,
        expectedBytes: Long,
    ): JSONObject {
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        if (!CatLinkNativeHelpers.isSocialMediaAssetUrl(cleanUrl) &&
            !CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, RelayPushService.localBridgePort)
        ) {
            return JSONObject().put("ok", false).put("error", "不支持预览非本地加密网关或社交解密媒体文件")
        }
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeHint)
        return try {
            val intent = AttachmentViewerActivity.createLaunchIntent(
                context = context,
                rawUrl = rawUrl,
                fileName = safeName,
                mimeType = resolvedMime,
                expectedBytes = expectedBytes,
            )
            val usableActivity = (context as? Activity)?.takeIf { !it.isFinishing && !it.isDestroyed }
            if (usableActivity != null) {
                usableActivity.runOnUiThread {
                    try {
                        usableActivity.startActivity(intent)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "Attachment", "startActivity viewer failed: ${t.message}")
                    }
                }
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.applicationContext.startActivity(intent)
            }
            JSONObject().put("ok", true).put("started", true)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "Attachment", "launchInAppViewer failed: ${t.message}")
            JSONObject().put("ok", false).put("error", t.message ?: "无法打开应用内预览器")
        }
    }

    fun openExternalAsync(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeHint: String?,
        onProgress: ((DownloadProgress) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeHint)
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val existing = resolveCachedFile(appCtx, rawUrl, safeName)
        // Fast path: already cached on disk -> launch external chooser immediately without queuing behind slow 5G downloads
        if (existing.isFile && existing.length() > 0L) {
            val now = System.currentTimeMillis()
            existing.setLastModified(now)
            existing.parentFile?.setLastModified(now)
            onProgress?.invoke(
                DownloadProgress(cleanUrl, safeName, "ready", 100, existing.length(), existing.length(), "已从本地缓存打开")
            )
            openLocalFileWithExternalApp(context, existing, resolvedMime)
            return JSONObject().put("ok", true).put("started", true)
        }
        if (onProgress == null) {
            showToast(appCtx, "正在准备文件以用外部应用打开...", Toast.LENGTH_SHORT)
        }
        downloadExecutor.execute {
            try {
                val file = ensureCachedBlocking(appCtx, rawUrl, safeName, onProgress = onProgress)
                openLocalFileWithExternalApp(context, file, resolvedMime)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "openExternalAsync failed: ${t.message}")
                onProgress?.invoke(
                    DownloadProgress(cleanUrl, safeName, "error", 0, 0, 0, t.message ?: "打开失败")
                )
                if (onProgress == null) {
                    showToast(appCtx, "无法打开文件：${t.message ?: "请检查网络"}", Toast.LENGTH_LONG)
                }
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    fun openLocalFileWithExternalApp(context: Context, file: File, mimeType: String) {
        val appCtx = context.applicationContext
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(file.name, mimeType)
        val contentUri = try {
            FileProvider.getUriForFile(appCtx, "${appCtx.packageName}.fileprovider", file)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "Attachment", "FileProvider URI failed: ${t.message}")
            showToast(appCtx, "文件缓存暂不可访问，请重试打开", Toast.LENGTH_LONG)
            return
        }
        Handler(Looper.getMainLooper()).post {
            try {
                val clip = ClipData.newUri(appCtx.contentResolver, file.name, contentUri)
                var viewIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(contentUri, resolvedMime)
                    clipData = clip
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                // Explicitly probe external handlers first (excluding CatLink's own OpenInCatLinkAlias)
                // so unsupported exact MIME types (e.g. text/markdown) still gracefully fall back to */*
                val resolvedHandlers = try {
                    appCtx.packageManager.queryIntentActivities(viewIntent, PackageManager.MATCH_DEFAULT_ONLY)
                } catch (_: Throwable) {
                    emptyList()
                }
                val externalHandlers = resolvedHandlers.filter { info ->
                    info.activityInfo?.packageName != appCtx.packageName
                }
                if (externalHandlers.isEmpty() && resolvedMime != "*/*") {
                    viewIntent = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(contentUri, "*/*")
                        clipData = clip
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                }
                val chooser = Intent.createChooser(viewIntent, "选择其他应用打开 ${file.name}").apply {
                    // Explicitly attach clipData on chooser too for strict OEM ResolverActivity URI grants
                    clipData = clip
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    // Exclude CatLink's own share/open-with receivers to avoid recursive self-open loop
                    putExtra(
                        Intent.EXTRA_EXCLUDE_COMPONENTS,
                        arrayOf(
                            ComponentName(appCtx, ShareIngressActivity::class.java),
                            ComponentName(appCtx.packageName, "${appCtx.packageName}.files.OpenInCatLinkAlias"),
                        )
                    )
                }
                val usableActivity = (context as? Activity)?.takeIf { !it.isFinishing && !it.isDestroyed }
                if (usableActivity != null) {
                    usableActivity.startActivity(chooser)
                } else {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    appCtx.startActivity(chooser)
                }
            } catch (_: Throwable) {
                showToast(appCtx, "手机上未找到可打开此格式的应用，可先保存到手机或转发", Toast.LENGTH_LONG)
            }
        }
    }

    private val INLINE_IMAGE_DATA_URI_RE =
        Regex("^data:(image/(?:png|jpe?g|webp|gif|bmp|avif));base64,([A-Za-z0-9+/=\\s]+)$", RegexOption.IGNORE_CASE)
    private val INLINE_ZIP_DATA_URI_RE =
        Regex("^data:(application/zip|application/x-zip-compressed|application/octet-stream);base64,([A-Za-z0-9+/=\\s]+)$", RegexOption.IGNORE_CASE)
    private const val MAX_INLINE_SHARE_IMAGE_BYTES = 8 * 1024 * 1024

    private fun handleInlineZipDataUriAsync(
        context: Context,
        dataUrl: String,
        fileName: String,
        alsoShare: Boolean,
    ): JSONObject {
        val appCtx = context.applicationContext
        val match = INLINE_ZIP_DATA_URI_RE.matchEntire(dataUrl.trim())
            ?: return JSONObject().put("ok", false).put("error", "不支持的离线反馈包格式")
        val b64 = match.groupValues[2].replace(Regex("\\s+"), "")
        if (b64.length > (MAX_INLINE_SHARE_IMAGE_BYTES * 4) / 3 + 16) {
            return JSONObject().put("ok", false).put("error", "离线反馈包超过 8 MiB 上限")
        }
        val sanitizedBase = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val finalName = if (sanitizedBase.lowercase(java.util.Locale.ROOT).endsWith(".zip")) {
            sanitizedBase
        } else {
            "$sanitizedBase.zip"
        }
        downloadExecutor.execute {
            try {
                val rawBytes = Base64.decode(b64, Base64.DEFAULT)
                val validZipHeader = rawBytes.size >= 22 &&
                    rawBytes[0] == 0x50.toByte() &&
                    rawBytes[1] == 0x4B.toByte() &&
                    rawBytes[2] == 0x03.toByte() &&
                    rawBytes[3] == 0x04.toByte()
                if (!validZipHeader || rawBytes.size > MAX_INLINE_SHARE_IMAGE_BYTES) {
                    showToast(appCtx, "离线反馈包内容校验失败，请重试", Toast.LENGTH_LONG)
                    return@execute
                }
                val bucketId = AttachmentFileHelpers.computeCacheBucketId("inline-zip:${rawBytes.size}:${b64.take(64)}", finalName)
                val bucketDir = File(cacheRootDir(appCtx), bucketId)
                if (!bucketDir.exists()) bucketDir.mkdirs()
                val outFile = File(bucketDir, finalName)
                FileOutputStream(outFile).use { it.write(rawBytes) }

                // Always dual-save a visible copy in Downloads/CatLink so users never lose the bundle if a ROM share sheet drops it
                val savedNote = try {
                    saveLocalFileToPhoneDownloads(appCtx, outFile, finalName, "application/zip")
                } catch (saveErr: Throwable) {
                    CatLinkDiagLogger.log("WARN", "Attachment", "Dual-save feedback zip failed: ${saveErr.message}")
                    null
                }
                if (alsoShare) {
                    if (!savedNote.isNullOrBlank()) {
                        showToast(appCtx, "$savedNote，正在拉起系统分享...", Toast.LENGTH_SHORT)
                    }
                    shareLocalFileToApps(context, outFile, "application/zip")
                } else {
                    showToast(appCtx, savedNote ?: "已保存离线反馈包：$finalName", Toast.LENGTH_LONG)
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "handleInlineZipDataUriAsync failed: ${t.message}")
                showToast(appCtx, "导出离线反馈包失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_LONG)
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    private fun shareInlineDataImageAsync(
        context: Context,
        dataUrl: String,
        fileName: String,
    ): JSONObject {
        val appCtx = context.applicationContext
        val match = INLINE_IMAGE_DATA_URI_RE.matchEntire(dataUrl.trim())
            ?: return JSONObject().put("ok", false).put("error", "不支持的图片数据格式")
        val mime = match.groupValues[1].lowercase(java.util.Locale.ROOT)
        val b64 = match.groupValues[2].replace(Regex("\\s+"), "")
        if (b64.length > (MAX_INLINE_SHARE_IMAGE_BYTES * 4) / 3 + 16) {
            return JSONObject().put("ok", false).put("error", "图片超过 8 MiB 分享上限")
        }
        val ext = when (mime) {
            "image/jpeg", "image/jpg" -> "jpg"
            "image/webp" -> "webp"
            "image/gif" -> "gif"
            "image/bmp" -> "bmp"
            "image/avif" -> "avif"
            else -> "png"
        }
        val sanitizedBase = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val finalName = if (Regex("\\.(png|jpe?g|webp|gif|bmp|avif)$", RegexOption.IGNORE_CASE).containsMatchIn(sanitizedBase)) {
            sanitizedBase
        } else {
            "$sanitizedBase.$ext"
        }
        downloadExecutor.execute {
            try {
                val rawBytes = Base64.decode(b64, Base64.DEFAULT)
                if (rawBytes.isEmpty() || rawBytes.size > MAX_INLINE_SHARE_IMAGE_BYTES) {
                    showToast(appCtx, "图片内容无效或超出上限，无法分享", Toast.LENGTH_LONG)
                    return@execute
                }
                val bucketId = AttachmentFileHelpers.computeCacheBucketId("inline:${rawBytes.size}:${b64.take(64)}", finalName)
                val bucketDir = File(cacheRootDir(appCtx), bucketId)
                if (!bucketDir.exists()) bucketDir.mkdirs()
                val outFile = File(bucketDir, finalName)
                FileOutputStream(outFile).use { it.write(rawBytes) }
                shareLocalFileToApps(context, outFile, mime)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "shareInlineDataImageAsync failed: ${t.message}")
                showToast(appCtx, "准备分享图片失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_LONG)
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    fun shareAsync(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeHint: String?,
        onProgress: ((DownloadProgress) -> Unit)? = null,
    ): JSONObject {
        val trimmedUrl = rawUrl.trim()
        if (trimmedUrl.startsWith("data:image/", ignoreCase = true)) {
            return shareInlineDataImageAsync(context, trimmedUrl, fileName)
        }
        if (trimmedUrl.startsWith("data:application/zip", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/x-zip-compressed", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/octet-stream", ignoreCase = true)
        ) {
            return handleInlineZipDataUriAsync(context, trimmedUrl, fileName, alsoShare = true)
        }
        val appCtx = context.applicationContext
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeHint)
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val existing = resolveCachedFile(appCtx, rawUrl, safeName)
        if (existing.isFile && existing.length() > 0L) {
            val now = System.currentTimeMillis()
            existing.setLastModified(now)
            existing.parentFile?.setLastModified(now)
            onProgress?.invoke(
                DownloadProgress(cleanUrl, safeName, "ready", 100, existing.length(), existing.length(), "已准备转发分享")
            )
            shareLocalFileToApps(context, existing, resolvedMime)
            return JSONObject().put("ok", true).put("started", true)
        }
        if (onProgress == null) {
            showToast(appCtx, "正在拉取文件以转发分享...", Toast.LENGTH_SHORT)
        }
        downloadExecutor.execute {
            try {
                val file = ensureCachedBlocking(appCtx, rawUrl, safeName, onProgress = onProgress)
                shareLocalFileToApps(context, file, resolvedMime)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "shareAsync failed: ${t.message}")
                onProgress?.invoke(
                    DownloadProgress(cleanUrl, safeName, "error", 0, 0, 0, t.message ?: "分享失败")
                )
                if (onProgress == null) {
                    showToast(appCtx, "准备分享文件失败：${t.message ?: "请检查网络"}", Toast.LENGTH_LONG)
                }
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    fun shareLocalFileToApps(context: Context, file: File, mimeType: String) {
        val appCtx = context.applicationContext
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(file.name, mimeType)
        val contentUri = try {
            FileProvider.getUriForFile(appCtx, "${appCtx.packageName}.fileprovider", file)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "Attachment", "Share FileProvider URI failed: ${t.message}")
            showToast(appCtx, "文件缓存暂不可访问，请重试转发", Toast.LENGTH_LONG)
            return
        }
        Handler(Looper.getMainLooper()).post {
            try {
                val clip = ClipData.newUri(appCtx.contentResolver, file.name, contentUri)
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = resolvedMime
                    putExtra(Intent.EXTRA_STREAM, contentUri)
                    putExtra(Intent.EXTRA_SUBJECT, file.name)
                    clipData = clip
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(sendIntent, "转发或分享 ${file.name}").apply {
                    clipData = clip
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    putExtra(
                        Intent.EXTRA_EXCLUDE_COMPONENTS,
                        arrayOf(
                            ComponentName(appCtx, ShareIngressActivity::class.java),
                            ComponentName(appCtx.packageName, "${appCtx.packageName}.files.OpenInCatLinkAlias"),
                        )
                    )
                }
                val usableActivity = (context as? Activity)?.takeIf { !it.isFinishing && !it.isDestroyed }
                if (usableActivity != null) {
                    usableActivity.startActivity(chooser)
                } else {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    appCtx.startActivity(chooser)
                }
            } catch (t: Throwable) {
                showToast(appCtx, "调起系统分享失败：${t.message ?: "未知错误"}", Toast.LENGTH_LONG)
            }
        }
    }

    fun saveLocalFileToDownloadsAsync(
        context: Context,
        sourceFile: File,
        desiredName: String,
        mimeType: String,
    ) {
        val appCtx = context.applicationContext
        showToast(appCtx, "正在保存到手机下载目录...", Toast.LENGTH_SHORT)
        saveExecutor.execute {
            try {
                val msg = saveLocalFileToPhoneDownloads(appCtx, sourceFile, desiredName, mimeType)
                showToast(appCtx, msg, Toast.LENGTH_LONG)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "saveLocalFileToDownloadsAsync failed: ${t.message}")
                showToast(appCtx, "保存失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_LONG)
            }
        }
    }

    fun saveToDownloadsAsync(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeHint: String?,
        onProgress: ((DownloadProgress) -> Unit)? = null,
    ): JSONObject {
        val trimmedUrl = rawUrl.trim()
        if (trimmedUrl.startsWith("data:application/zip", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/x-zip-compressed", ignoreCase = true) ||
            trimmedUrl.startsWith("data:application/octet-stream", ignoreCase = true)
        ) {
            return handleInlineZipDataUriAsync(context, trimmedUrl, fileName, alsoShare = false)
        }
        val appCtx = context.applicationContext
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeHint)
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        if (onProgress == null) {
            showToast(appCtx, "正在保存到手机下载目录...", Toast.LENGTH_SHORT)
        }
        val existing = resolveCachedFile(appCtx, rawUrl, safeName)
        val executor = if (existing.isFile && existing.length() > 0L) saveExecutor else downloadExecutor
        executor.execute {
            try {
                val file = ensureCachedBlocking(appCtx, rawUrl, safeName, onProgress = onProgress)
                val savedLabel = saveLocalFileToPhoneDownloads(appCtx, file, safeName, resolvedMime)
                onProgress?.invoke(
                    DownloadProgress(cleanUrl, safeName, "saved", 100, file.length(), file.length(), savedLabel)
                )
                if (onProgress == null) {
                    showToast(appCtx, savedLabel, Toast.LENGTH_LONG)
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "saveToDownloadsAsync failed: ${t.message}")
                onProgress?.invoke(
                    DownloadProgress(cleanUrl, safeName, "error", 0, 0, 0, t.message ?: "保存失败")
                )
                if (onProgress == null) {
                    showToast(appCtx, "保存失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_LONG)
                }
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    @Throws(IOException::class)
    fun saveLocalFileToPhoneDownloads(
        context: Context,
        sourceFile: File,
        desiredName: String,
        mimeType: String,
    ): String {
        val appCtx = context.applicationContext
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(desiredName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeType)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = appCtx.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                put(MediaStore.Downloads.MIME_TYPE, resolvedMime)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/CatLink")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val itemUri: Uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("无法在系统下载目录创建文件")
            try {
                resolver.openOutputStream(itemUri)?.use { out ->
                    FileInputStream(sourceFile).use { input ->
                        val buf = ByteArray(STREAM_BUFFER_BYTES)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            if (n > 0) out.write(buf, 0, n)
                        }
                    }
                    out.flush()
                } ?: throw IOException("无法写入系统下载目录")
                val readyValues = ContentValues().apply {
                    put(MediaStore.Downloads.IS_PENDING, 0)
                }
                resolver.update(itemUri, readyValues, null, null)
            } catch (t: Throwable) {
                try {
                    resolver.delete(itemUri, null, null)
                } catch (_: Exception) {
                }
                throw t
            }
            CatLinkDiagLogger.log("INFO", "Attachment", "Saved to Downloads/CatLink/$safeName")
            return "已保存到手机：Downloads/CatLink/$safeName"
        }

        val targetDir = appCtx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: File(appCtx.cacheDir, "downloads")
        if (!targetDir.exists()) targetDir.mkdirs()
        val outFile = resolveUniqueFile(targetDir, safeName)
        sourceFile.copyTo(outFile, overwrite = false)
        return "已保存到应用下载目录：${outFile.name}"
    }

    private fun resolveUniqueFile(dir: File, safeName: String): File {
        val first = File(dir, safeName)
        if (!first.exists()) return first
        val dot = safeName.lastIndexOf('.')
        val stem = if (dot > 0) safeName.substring(0, dot) else safeName
        val ext = if (dot > 0) safeName.substring(dot) else ""
        for (i in 1..999) {
            val cand = File(dir, "${stem}_$i$ext")
            if (!cand.exists()) return cand
        }
        return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
    }

    private fun pruneCacheLruQuietly(context: Context, protectBucketId: String) {
        try {
            val root = cacheRootDir(context)
            val entries = root.listFiles()?.toList().orEmpty()
            var totalBytes = 0L
            val sized = entries.mapNotNull { entry ->
                val size = computePathBytes(entry)
                val latestMtime = computeLatestMtime(entry)
                totalBytes += size
                Triple(entry, size, latestMtime)
            }
            if (totalBytes <= MAX_CACHE_TOTAL_BYTES) return
            val targetBytes = (MAX_CACHE_TOTAL_BYTES * 3L) / 4L
            for ((entry, size, _) in sized.sortedBy { it.third }) {
                if (totalBytes <= targetBytes) break
                val name = entry.name
                if (name == protectBucketId || activeBuckets.contains(name)) continue
                if (entry.deleteRecursively()) {
                    totalBytes -= size
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun computePathBytes(file: File): Long {
        if (!file.exists()) return 0L
        if (file.isFile) return file.length()
        return file.listFiles()?.sumOf { computePathBytes(it) } ?: 0L
    }

    private fun computeLatestMtime(file: File): Long {
        if (!file.exists()) return 0L
        var best = file.lastModified()
        if (file.isDirectory) {
            file.listFiles()?.forEach { child ->
                val cm = computeLatestMtime(child)
                if (cm > best) best = cm
            }
        }
        return best
    }

    fun showToast(context: Context, msg: String, duration: Int = Toast.LENGTH_SHORT) {
        val appCtx = context.applicationContext
        Handler(Looper.getMainLooper()).post {
            try {
                Toast.makeText(appCtx, msg, duration).show()
            } catch (_: Exception) {
            }
        }
    }
}
