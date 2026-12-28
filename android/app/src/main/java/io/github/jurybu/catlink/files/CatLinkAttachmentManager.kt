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
import io.github.jurybu.catlink.NativeDownloadProgressBus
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
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Manages streaming local attachment caching (LAN & 5G CBIN-V1 via LocalHttpProxyBridge),
 * account/domain-scoped persistent offline storage (`filesDir/attachment_cache`, <= 320 MiB LRU;
 * combined with 32 MiB thumbnails + 160 MiB original images/web cache = 512 MiB total budget),
 * silent background prefetching, cooperative cancellation, and native Android actions:
 * - In-app rich full-screen viewer (WebGL2 HTML / Markdown / native PDF / OOXML Office /
 *   native Video & Audio / LaTeX / CSV / SVG / ZIP manifest / formatted JSON & code)
 * - Open with external apps (format-matched MIME via FileProvider ACTION_VIEW chooser)
 * - Save to public Downloads/CatLink (MediaStore on Android 10+ zero permission)
 * - Share / forward to WeChat / QQ friends (ACTION_SEND with ClipData URI grant)
 */
object CatLinkAttachmentManager {

    private const val MAX_PERSISTENT_CACHE_TOTAL_BYTES = AttachmentFileHelpers.MAX_PERSISTENT_ATTACHMENT_CACHE_BYTES
    private const val MAX_TEMP_CACHE_TOTAL_BYTES = 128L * 1024L * 1024L
    private const val MAX_SINGLE_FILE_BYTES = 4L * 1024L * 1024L * 1024L
    private const val MAX_PREFETCH_SINGLE_BYTES = AttachmentFileHelpers.MAX_AUTO_PREFETCH_ATTACHMENT_BYTES
    private const val STREAM_BUFFER_BYTES = 65_536
    private const val MAX_PREFETCH_BATCH_ITEMS = 12
    private const val MAX_ERROR_BODY_SNIPPET_BYTES = 4096

    @Volatile
    var lastUiDarkTheme: Boolean? = null

    private val cacheClearGeneration = AtomicLong(0L)
    private val proxyCacheIndex = ConcurrentHashMap<String, File>()
    private val expectedBytesByCanonical = ConcurrentHashMap<String, Long>()
    private val verifiedBytesByBucket = ConcurrentHashMap<String, Long>()

    private val downloadExecutor = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "catlink-att-dl").apply { isDaemon = true }
    }

    private val prefetchExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-att-prefetch").apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY - 1
        }
    }

    private val saveExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-att-save").apply { isDaemon = true }
    }

    private val prefetchHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    private val prefetchQueuedBuckets = ConcurrentHashMap<String, Long>()
    private val prefetchTokenSeq = AtomicLong(0L)
    private val inFlightPrefetchCalls = ConcurrentHashMap<String, Call>()

    fun cancelActivePrefetch() {
        try {
            val snapshot = inFlightPrefetchCalls.values.toList()
            inFlightPrefetchCalls.clear()
            for (call in snapshot) {
                try {
                    call.cancel()
                } catch (_: Exception) {
                }
            }
            prefetchHttpClient.dispatcher.cancelAll()
        } catch (_: Throwable) {
        }
    }

    /**
     * Cleans up legacy v0.9.8 `cacheDir/downloads/att_*` buckets and stale `social_preview_tmp`
     * copies on app startup so upgrades never double-occupy storage or keep leftover decrypted copies.
     */
    fun cleanupLegacyAndSocialTempCachesAsync(context: Context) {
        val appCtx = context.applicationContext
        prefetchExecutor.execute {
            try {
                val legacyRoot = File(appCtx.cacheDir, "downloads")
                legacyRoot.listFiles()?.forEach { entry ->
                    val name = entry.name
                    if (name == "inline_widgets" || isBucketProtected(name)) return@forEach
                    entry.deleteRecursively()
                }
            } catch (_: Throwable) {
            }
            try {
                val socialTmp = File(appCtx.cacheDir, "social_preview_tmp")
                socialTmp.listFiles()?.forEach { entry ->
                    if (isBucketProtected(entry.name)) return@forEach
                    entry.deleteRecursively()
                }
            } catch (_: Throwable) {
            }
        }
    }

    fun cleanupSocialPreviewBucket(context: Context, bucketId: String) {
        if (bucketId.isBlank() || isBucketProtected(bucketId)) return
        val appCtx = context.applicationContext
        prefetchExecutor.execute {
            if (isBucketProtected(bucketId)) return@execute
            try {
                val dir = File(socialPreviewTempDir(appCtx), bucketId)
                if (dir.exists()) dir.deleteRecursively()
            } catch (_: Throwable) {
            }
        }
    }

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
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
    private val foregroundViewerCount = AtomicInteger(0)

    fun onViewerResumed() {
        foregroundViewerCount.incrementAndGet()
        refreshDownloadNotification()
        RelayPushService.syncPowerSaveModeForUiForeground()
    }

    fun onViewerPaused() {
        while (true) {
            val cur = foregroundViewerCount.get()
            if (cur <= 0) break
            if (foregroundViewerCount.compareAndSet(cur, cur - 1)) break
        }
        refreshDownloadNotification()
        RelayPushService.syncPowerSaveModeForUiForeground()
    }

    fun hasForegroundViewer(): Boolean = foregroundViewerCount.get() > 0

    /**
     * Authoritative read-only snapshot of downloads currently eligible for the Android
     * notification bar (respecting foreground/background UI state). Safe to invoke while
     * holding [RelayPushService] notification lock (strict lock order: transferNotifLock ->
     * activeDownloadsLock).
     */
    fun buildCurrentDownloadNotificationSnapshot(): DownloadNotificationSnapshot {
        return synchronized(activeDownloadsLock) {
            buildDownloadNotificationSnapshotLocked()
        }
    }

    /**
     * Re-evaluates active downloads against current foreground/background UI state and immediately
     * posts or cancels the Android notification bar progress entry. Called outside locks to avoid
     * lock-ordering inversion with [RelayPushService].
     */
    fun refreshDownloadNotification() {
        val snap = buildCurrentDownloadNotificationSnapshot()
        RelayPushService.onBackgroundDownloadProgress(snap)
    }

    data class DownloadNotificationSnapshot(
        val activeCount: Int,
        val primaryBucketId: String,
        val primaryRawUrl: String,
        val primaryFileName: String,
        val primaryMimeType: String,
        val primaryExpectedBytes: Long,
        val percent: Int,
        val downloadedBytes: Long,
        val totalBytes: Long,
        val speedBps: Long,
        val message: String,
    )

    data class DownloadTerminalNotice(
        val bucketId: String,
        val rawUrl: String,
        val fileName: String,
        val mimeType: String,
        val totalBytes: Long,
        val success: Boolean,
        val cancelled: Boolean,
        val errorMessage: String?,
        val backgrounded: Boolean,
        val remainingActiveCount: Int,
    )

    interface DownloadObserver {
        fun onProgress(progress: DownloadProgress)
        fun onComplete(file: File)
        fun onError(error: Throwable, cancelled: Boolean)
    }

    interface DownloadAttachHandle {
        /**
         * Detaches the viewer UI observer. For non-social active downloads, promotes the transfer
         * to continue in the background with status-bar progress and returns true. For social E2EE
         * previews or already-finished tasks, cancels/cleans up and returns false.
         */
        fun detachToBackground(): Boolean

        /** Explicitly cancels the underlying download regardless of foreground/background state. */
        fun cancelDownload()

        fun isRunning(): Boolean
    }

    private class ActiveDownloadTask(
        val bucketId: String,
        val rawUrl: String,
        val cleanUrl: String,
        val fileName: String,
        val mimeType: String,
        val expectedBytes: Long,
        val cancelHandle: DownloadCancelHandle,
        val startedAtMs: Long = System.currentTimeMillis(),
    ) {
        val listeners = CopyOnWriteArraySet<DownloadObserver>()
        @Volatile var backgrounded: Boolean = false
        @Volatile var finished: Boolean = false
        @Volatile var lastSpeedBps: Long = 0L
        @Volatile var lastBytesSampleAtMs: Long = startedAtMs
        @Volatile var lastBytesSampleValue: Long = 0L
        @Volatile var lastProgress: DownloadProgress = DownloadProgress(
            url = cleanUrl,
            fileName = fileName,
            phase = "downloading",
            percent = 1,
            downloadedBytes = 0L,
            totalBytes = expectedBytes.coerceAtLeast(0L),
            message = "正在准备下载...",
        )
    }

    private val activeDownloadsLock = Any()
    private val activeDownloadsByBucket = LinkedHashMap<String, ActiveDownloadTask>()

    private fun isBucketProtected(bucketId: String): Boolean {
        if (bucketId.isBlank()) return false
        if (activeBuckets.contains(bucketId)) return true
        synchronized(activeDownloadsLock) {
            return activeDownloadsByBucket.containsKey(bucketId)
        }
    }

    fun activeBackgroundDownloadCount(): Int {
        synchronized(activeDownloadsLock) {
            return activeDownloadsByBucket.size
        }
    }

    fun cancelBackgroundDownload(bucketId: String): Boolean {
        val target = synchronized(activeDownloadsLock) {
            activeDownloadsByBucket[bucketId]
        } ?: return false
        target.cancelHandle.cancel()
        return true
    }

    fun cancelAllActiveDownloads() {
        val snapshot = synchronized(activeDownloadsLock) {
            activeDownloadsByBucket.values.toList()
        }
        for (task in snapshot) {
            try {
                task.cancelHandle.cancel()
            } catch (_: Throwable) {
            }
        }
    }

    private fun buildDownloadNotificationSnapshotLocked(): DownloadNotificationSnapshot {
        val isUiForeground = RelayPushService.isAppForeground || hasForegroundViewer()
        val eligible = if (isUiForeground) {
            activeDownloadsByBucket.values.filter { it.backgrounded }
        } else {
            activeDownloadsByBucket.values.toList()
        }
        if (eligible.isEmpty()) {
            return DownloadNotificationSnapshot(
                activeCount = 0,
                primaryBucketId = "",
                primaryRawUrl = "",
                primaryFileName = "",
                primaryMimeType = "",
                primaryExpectedBytes = 0L,
                percent = 0,
                downloadedBytes = 0L,
                totalBytes = 0L,
                speedBps = 0L,
                message = "",
            )
        }
        val primary = eligible.firstOrNull { it.backgrounded } ?: eligible.first()
        val p = primary.lastProgress
        var totalSpeed = 0L
        for (t in eligible) {
            totalSpeed += t.lastSpeedBps.coerceAtLeast(0L)
        }
        return DownloadNotificationSnapshot(
            activeCount = eligible.size,
            primaryBucketId = primary.bucketId,
            primaryRawUrl = primary.rawUrl,
            primaryFileName = primary.fileName,
            primaryMimeType = primary.mimeType,
            primaryExpectedBytes = if (p.totalBytes > 0L) p.totalBytes else primary.expectedBytes,
            percent = p.percent.coerceIn(0, 100),
            downloadedBytes = p.downloadedBytes.coerceAtLeast(0L),
            totalBytes = if (p.totalBytes > 0L) p.totalBytes else primary.expectedBytes.coerceAtLeast(0L),
            speedBps = totalSpeed,
            message = p.message,
        )
    }

    private fun shouldPublishDownloadNotification(task: ActiveDownloadTask, @Suppress("UNUSED_PARAMETER") progress: DownloadProgress): Boolean {
        val isUiForeground = RelayPushService.isAppForeground || hasForegroundViewer()
        return task.backgrounded || !isUiForeground
    }

    /**
     * Starts or attaches to an in-flight download for [AttachmentViewerActivity].
     * - Non-social attachments are single-flighted by `bucketId`, stream progress to the viewer,
     *   chat attachment card (`attachment_progress`), and Android notification bar, and continue
     *   downloading seamlessly in the background when the user navigates away or backgrounds the app.
     * - Social E2EE previews remain strictly ephemeral and cancel immediately on viewer exit.
     */
    fun startOrAttachViewerDownload(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeType: String,
        expectedBytes: Long,
        forceRedownload: Boolean,
        observer: DownloadObserver,
    ): DownloadAttachHandle {
        val appCtx = context.applicationContext
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val resolvedMime = AttachmentFileHelpers.resolveMimeType(safeName, mimeType)
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val slot = resolveCacheSlot(appCtx, rawUrl, safeName)

        // Social E2EE previews must NEVER survive viewer close or leak into persistent background tasks
        if (slot.isSocialMedia) {
            val cancelHandle = DownloadCancelHandle()
            val finished = AtomicBoolean(false)
            downloadExecutor.execute {
                try {
                    val file = ensureCachedBlocking(
                        context = appCtx,
                        rawUrl = rawUrl,
                        fileName = safeName,
                        expectedBytes = expectedBytes,
                        forceRedownload = forceRedownload,
                        cancelHandle = cancelHandle,
                    ) { prog ->
                        if (!cancelHandle.isCancelled()) {
                            observer.onProgress(prog)
                        }
                    }
                    finished.set(true)
                    if (!cancelHandle.isCancelled()) {
                        observer.onComplete(file)
                    }
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    finished.set(true)
                    observer.onError(t, cancelHandle.isCancelled())
                }
            }
            return object : DownloadAttachHandle {
                override fun detachToBackground(): Boolean {
                    cancelHandle.cancel()
                    return false
                }

                override fun cancelDownload() {
                    cancelHandle.cancel()
                }

                override fun isRunning(): Boolean = !finished.get() && !cancelHandle.isCancelled()
            }
        }

        // Fast path: already cached on disk and intact when not forcing redownload
        if (!forceRedownload && isCachedFileIntactForSlot(slot, expectedBytes)) {
            if (slot.isPersistent) {
                rememberProxyCacheEntry(slot.cacheScope, cleanUrl, slot.targetFile, expectedBytes)
            }
            val now = System.currentTimeMillis()
            slot.targetFile.setLastModified(now)
            slot.targetFile.parentFile?.setLastModified(now)
            val readyProg = DownloadProgress(
                url = cleanUrl,
                fileName = safeName,
                phase = "ready",
                percent = 100,
                downloadedBytes = slot.targetFile.length(),
                totalBytes = slot.targetFile.length(),
                message = "已从本地缓存秒开",
            )
            downloadExecutor.execute {
                observer.onProgress(readyProg)
                observer.onComplete(slot.targetFile)
            }
            return object : DownloadAttachHandle {
                override fun detachToBackground(): Boolean = false
                override fun cancelDownload() {}
                override fun isRunning(): Boolean = false
            }
        }

        val task: ActiveDownloadTask
        var startedNew = false
        synchronized(activeDownloadsLock) {
            val existing = activeDownloadsByBucket[slot.bucketId]
            if (!forceRedownload && existing != null && !existing.finished && !existing.cancelHandle.isCancelled()) {
                existing.backgrounded = false
                existing.listeners.add(observer)
                task = existing
            } else {
                if (existing != null && forceRedownload) {
                    existing.cancelHandle.cancel()
                    activeDownloadsByBucket.remove(slot.bucketId)
                }
                val created = ActiveDownloadTask(
                    bucketId = slot.bucketId,
                    rawUrl = rawUrl,
                    cleanUrl = cleanUrl,
                    fileName = safeName,
                    mimeType = resolvedMime,
                    expectedBytes = expectedBytes.coerceAtLeast(0L),
                    cancelHandle = DownloadCancelHandle(),
                )
                created.listeners.add(observer)
                activeDownloadsByBucket[slot.bucketId] = created
                task = created
                startedNew = true
            }
        }

        if (!startedNew) {
            val reattachedSnap = synchronized(activeDownloadsLock) {
                buildDownloadNotificationSnapshotLocked()
            }
            RelayPushService.onBackgroundDownloadProgress(reattachedSnap)
            val replayProg = task.lastProgress
            downloadExecutor.execute {
                if (task.listeners.contains(observer)) {
                    observer.onProgress(replayProg)
                }
            }
        } else {
            val initialSnap = synchronized(activeDownloadsLock) {
                if (shouldPublishDownloadNotification(task, task.lastProgress)) {
                    buildDownloadNotificationSnapshotLocked()
                } else {
                    null
                }
            }
            if (initialSnap != null) {
                RelayPushService.onBackgroundDownloadProgress(initialSnap)
            }

            downloadExecutor.execute {
                try {
                    val file = ensureCachedBlocking(
                        context = appCtx,
                        rawUrl = rawUrl,
                        fileName = safeName,
                        expectedBytes = expectedBytes,
                        forceRedownload = forceRedownload,
                        cancelHandle = task.cancelHandle,
                    ) { prog ->
                        val (effectiveProg, snapToPublish) = synchronized(activeDownloadsLock) {
                            val now = System.currentTimeMillis()
                            val prevProg = task.lastProgress
                            val mergedProg = if (
                                prog.phase == "downloading" &&
                                prevProg.phase == "downloading" &&
                                prog.downloadedBytes <= prevProg.downloadedBytes &&
                                prog.percent < prevProg.percent
                            ) {
                                prevProg
                            } else if (
                                prog.phase == "downloading" &&
                                prevProg.phase == "downloading" &&
                                (prog.percent < prevProg.percent || prog.downloadedBytes < prevProg.downloadedBytes)
                            ) {
                                val mergedBytes = maxOf(prevProg.downloadedBytes, prog.downloadedBytes)
                                val mergedTotal = maxOf(prevProg.totalBytes, prog.totalBytes)
                                val mergedPct = maxOf(prevProg.percent, prog.percent)
                                val mergedMsg = if (
                                    mergedBytes > prog.downloadedBytes &&
                                    mergedTotal > 0L &&
                                    prog.message.startsWith("正在下载 ")
                                ) {
                                    "正在下载 ${AttachmentFileHelpers.formatBytesReadable(mergedBytes)} / ${AttachmentFileHelpers.formatBytesReadable(mergedTotal)}"
                                } else {
                                    prog.message
                                }
                                prog.copy(
                                    percent = mergedPct,
                                    downloadedBytes = mergedBytes,
                                    totalBytes = mergedTotal,
                                    message = mergedMsg,
                                )
                            } else {
                                prog
                            }
                            val dtMs = now - task.lastBytesSampleAtMs
                            if (dtMs >= 500L && mergedProg.downloadedBytes >= task.lastBytesSampleValue) {
                                val dBytes = mergedProg.downloadedBytes - task.lastBytesSampleValue
                                val instantBps = (dBytes * 1000L) / dtMs
                                task.lastSpeedBps = if (task.lastSpeedBps > 0L) {
                                    (task.lastSpeedBps * 2L + instantBps) / 3L
                                } else {
                                    instantBps
                                }
                                task.lastBytesSampleAtMs = now
                                task.lastBytesSampleValue = mergedProg.downloadedBytes
                            } else if (mergedProg.downloadedBytes > 0L && task.lastSpeedBps == 0L) {
                                val elapsed = (now - task.startedAtMs).coerceAtLeast(200L)
                                task.lastSpeedBps = (mergedProg.downloadedBytes * 1000L) / elapsed
                            }
                            task.lastProgress = mergedProg
                            val snap = if (activeDownloadsByBucket[slot.bucketId] === task &&
                                shouldPublishDownloadNotification(task, mergedProg)
                            ) {
                                buildDownloadNotificationSnapshotLocked()
                            } else {
                                null
                            }
                            mergedProg to snap
                        }
                        for (l in task.listeners) {
                            try {
                                l.onProgress(effectiveProg)
                            } catch (_: Throwable) {
                            }
                        }
                        RelayPushService.broadcastRealtimeEvent(effectiveProg.toEventJson())
                        if (snapToPublish != null) {
                            RelayPushService.onBackgroundDownloadProgress(snapToPublish)
                        }
                    }

                    task.finished = true
                    val remainingSnap: DownloadNotificationSnapshot
                    val remainingCount: Int
                    synchronized(activeDownloadsLock) {
                        if (activeDownloadsByBucket[slot.bucketId] === task) {
                            activeDownloadsByBucket.remove(slot.bucketId)
                        }
                        remainingCount = activeDownloadsByBucket.size
                        remainingSnap = buildDownloadNotificationSnapshotLocked()
                    }
                    RelayPushService.broadcastRealtimeEvent(
                        JSONObject()
                            .put("type", "attachment_cached")
                            .put(
                                "data",
                                JSONObject()
                                    .put("key", "")
                                    .put("url", cleanUrl)
                                    .put("name", safeName)
                                    .put("bytes", file.length())
                                    .put("status", "ok")
                            )
                            .toString()
                    )
                    for (l in task.listeners) {
                        try {
                            l.onComplete(file)
                        } catch (_: Throwable) {
                        }
                    }
                    task.listeners.clear()
                    RelayPushService.onBackgroundDownloadProgress(remainingSnap)
                    RelayPushService.onBackgroundDownloadTerminal(
                        DownloadTerminalNotice(
                            bucketId = slot.bucketId,
                            rawUrl = rawUrl,
                            fileName = safeName,
                            mimeType = resolvedMime,
                            totalBytes = file.length(),
                            success = true,
                            cancelled = false,
                            errorMessage = null,
                            backgrounded = task.backgrounded,
                            remainingActiveCount = remainingCount,
                        )
                    )
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    val wasCancelled = task.cancelHandle.isCancelled()
                    task.finished = true
                    var wasCurrent = false
                    val remainingSnap: DownloadNotificationSnapshot
                    val remainingCount: Int
                    synchronized(activeDownloadsLock) {
                        if (activeDownloadsByBucket[slot.bucketId] === task) {
                            activeDownloadsByBucket.remove(slot.bucketId)
                            wasCurrent = true
                        }
                        remainingCount = activeDownloadsByBucket.size
                        remainingSnap = buildDownloadNotificationSnapshotLocked()
                    }
                    val errMsg = if (wasCancelled) "下载已取消" else (t.message ?: "下载失败")
                    if (wasCurrent) {
                        RelayPushService.broadcastRealtimeEvent(
                            DownloadProgress(
                                url = cleanUrl,
                                fileName = safeName,
                                phase = "error",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = expectedBytes.coerceAtLeast(0L),
                                message = errMsg,
                            ).toEventJson()
                        )
                    }
                    for (l in task.listeners) {
                        try {
                            l.onError(t, wasCancelled)
                        } catch (_: Throwable) {
                        }
                    }
                    task.listeners.clear()
                    if (wasCurrent) {
                        RelayPushService.onBackgroundDownloadProgress(remainingSnap)
                        RelayPushService.onBackgroundDownloadTerminal(
                            DownloadTerminalNotice(
                                bucketId = slot.bucketId,
                                rawUrl = rawUrl,
                                fileName = safeName,
                                mimeType = resolvedMime,
                                totalBytes = expectedBytes.coerceAtLeast(0L),
                                success = false,
                                cancelled = wasCancelled,
                                errorMessage = errMsg,
                                backgrounded = task.backgrounded,
                                remainingActiveCount = remainingCount,
                            )
                        )
                    }
                }
            }
        }

        return object : DownloadAttachHandle {
            override fun detachToBackground(): Boolean {
                task.listeners.remove(observer)
                if (task.finished || task.cancelHandle.isCancelled()) {
                    return false
                }
                task.backgrounded = true
                val snap = synchronized(activeDownloadsLock) {
                    if (activeDownloadsByBucket[slot.bucketId] === task && !task.finished) {
                        buildDownloadNotificationSnapshotLocked()
                    } else {
                        null
                    }
                }
                if (snap != null) {
                    CatLinkDiagLogger.log(
                        "INFO",
                        "Attachment",
                        "Download detached to background ext=${AttachmentFileHelpers.extractExtension(safeName).ifBlank { "none" }} pct=${snap.percent} downloaded=${snap.downloadedBytes} total=${snap.totalBytes}"
                    )
                    RelayPushService.onBackgroundDownloadProgress(snap)
                    return true
                }
                return false
            }

            override fun cancelDownload() {
                task.listeners.remove(observer)
                task.cancelHandle.cancel()
            }

            override fun isRunning(): Boolean = !task.finished && !task.cancelHandle.isCancelled()
        }
    }

    class DownloadCancelHandle {
        private val cancelled = AtomicBoolean(false)

        @Volatile
        private var activeCall: Call? = null

        @Volatile
        private var activeDownloadId: String? = null

        fun isCancelled(): Boolean = cancelled.get()

        fun attachDownloadId(downloadId: String?) {
            activeDownloadId = downloadId
            if (cancelled.get() && !downloadId.isNullOrBlank()) {
                NativeDownloadProgressBus.markCancelled(downloadId)
            }
        }

        fun clearDownloadId(downloadId: String?) {
            if (activeDownloadId == downloadId) {
                activeDownloadId = null
            }
        }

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
            val dlId = activeDownloadId
            if (!dlId.isNullOrBlank()) {
                NativeDownloadProgressBus.markCancelled(dlId)
            }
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

    fun persistentCacheRootDir(context: Context): File {
        val dir = File(context.applicationContext.filesDir, "attachment_cache")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun socialPreviewTempDir(context: Context): File {
        val dir = File(context.applicationContext.cacheDir, "social_preview_tmp")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun resolveCacheScope(context: Context): String {
        return try {
            RelayConfigStore(context.applicationContext).loadConnectionConfig().computeAttachmentCacheScope()
        } catch (_: Exception) {
            ""
        }
    }

    private data class ResolvedCacheSlot(
        val bucketId: String,
        val rootDir: File,
        val targetFile: File,
        val isPersistent: Boolean,
        val isSocialMedia: Boolean,
        val cacheScope: String,
    )

    private fun resolveCacheSlot(context: Context, rawUrl: String, fileName: String): ResolvedCacheSlot {
        val appCtx = context.applicationContext
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val isSocial = CatLinkNativeHelpers.extractSocialMediaBundleId(cleanUrl) != null
        if (isSocial) {
            val bucketId = AttachmentFileHelpers.computeCacheBucketId(cleanUrl, safeName)
            val root = socialPreviewTempDir(appCtx)
            return ResolvedCacheSlot(
                bucketId = bucketId,
                rootDir = root,
                targetFile = File(File(root, bucketId), safeName),
                isPersistent = false,
                isSocialMedia = true,
                cacheScope = "",
            )
        }
        val scope = resolveCacheScope(appCtx)
        val canonical = AttachmentFileHelpers.canonicalizeCacheUrl(cleanUrl)
        if (scope.isNotEmpty() && canonical != null) {
            val bucketId = AttachmentFileHelpers.computeScopedCacheBucketId(canonical, safeName, scope)
            val root = persistentCacheRootDir(appCtx)
            return ResolvedCacheSlot(
                bucketId = bucketId,
                rootDir = root,
                targetFile = File(File(root, bucketId), safeName),
                isPersistent = true,
                isSocialMedia = false,
                cacheScope = scope,
            )
        }
        val bucketId = AttachmentFileHelpers.computeCacheBucketId(cleanUrl, safeName)
        val root = cacheRootDir(appCtx)
        return ResolvedCacheSlot(
            bucketId = bucketId,
            rootDir = root,
            targetFile = File(File(root, bucketId), safeName),
            isPersistent = false,
            isSocialMedia = false,
            cacheScope = scope,
        )
    }

    fun resolveBucketId(context: Context, rawUrl: String, fileName: String): String =
        resolveCacheSlot(context, rawUrl, fileName).bucketId

    fun resolveCachedFile(context: Context, rawUrl: String, fileName: String): File =
        resolveCacheSlot(context, rawUrl, fileName).targetFile

    private fun recordExpectedBytesHint(cacheScope: String, rawUrl: String, expectedBytes: Long) {
        if (cacheScope.isEmpty() || expectedBytes <= 0L) return
        val canonical = AttachmentFileHelpers.canonicalizeCacheUrl(rawUrl) ?: return
        if (!canonical.startsWith("/api/v1/files/") || canonical.contains("?variant=thumb")) return
        expectedBytesByCanonical["$cacheScope|$canonical"] = expectedBytes
    }

    private fun rememberProxyCacheEntry(
        cacheScope: String,
        rawUrl: String,
        file: File,
        expectedBytes: Long = 0L,
    ) {
        if (cacheScope.isEmpty() || !file.isFile || file.length() <= 0L) return
        val canonical = AttachmentFileHelpers.canonicalizeCacheUrl(rawUrl) ?: return
        if (!canonical.startsWith("/api/v1/files/") || canonical.contains("?variant=thumb")) return
        proxyCacheIndex["$cacheScope|$canonical"] = file
        if (expectedBytes > 0L) {
            expectedBytesByCanonical["$cacheScope|$canonical"] = expectedBytes
        }
    }

    private fun isCachedFileIntactForSlot(slot: ResolvedCacheSlot, expectedBytes: Long): Boolean {
        val f = slot.targetFile
        if (!f.isFile) return false
        val verified = verifiedBytesByBucket[slot.bucketId] ?: 0L
        return AttachmentFileHelpers.isCachedFileSizeIntact(
            actualBytes = f.length(),
            expectedBytes = expectedBytes,
            verifiedBytes = verified,
        )
    }

    /**
     * Resolves an intact persistent owner attachment file for [io.github.jurybu.catlink.LocalHttpProxyBridge]
     * from a canonical `/api/v1/files/<id>` path so WebView inline `<audio>` / `<video>` / modal previews
     * play in 0ms offline without hitting 5G/LAN when already cached on disk.
     */
    fun resolvePersistentCachedFileForProxy(context: Context, canonicalPath: String): File? {
        val appCtx = context.applicationContext
        val canonical = AttachmentFileHelpers.canonicalizeCacheUrl(canonicalPath) ?: return null
        if (!canonical.startsWith("/api/v1/files/") || canonical.contains("?variant=thumb")) {
            return null
        }
        val scope = resolveCacheScope(appCtx)
        if (scope.isEmpty()) return null
        val indexKey = "$scope|$canonical"
        val expectedBytes = expectedBytesByCanonical[indexKey] ?: 0L
        val rootDir = persistentCacheRootDir(appCtx)

        val indexed = proxyCacheIndex[indexKey]
        if (indexed != null) {
            val bucketDir = indexed.parentFile
            val bucketName = bucketDir?.name.orEmpty()
            val verified = if (bucketName.isNotEmpty()) verifiedBytesByBucket[bucketName] ?: 0L else 0L
            val canonicalRoot = try {
                rootDir.canonicalFile
            } catch (_: Exception) {
                null
            }
            val canonicalIndexed = try {
                indexed.canonicalFile
            } catch (_: Exception) {
                null
            }
            val insideRoot = canonicalRoot != null && canonicalIndexed != null &&
                canonicalIndexed.path.startsWith(canonicalRoot.path + File.separator)
            val bucketMatches = bucketName.isNotEmpty() &&
                AttachmentFileHelpers.computeScopedCacheBucketId(canonical, indexed.name, scope) == bucketName
            if (insideRoot &&
                bucketMatches &&
                indexed.isFile &&
                AttachmentFileHelpers.isCachedFileSizeIntact(indexed.length(), expectedBytes, verified)
            ) {
                return indexed
            }
            proxyCacheIndex.remove(indexKey, indexed)
        }

        val found = AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
            persistentRoot = rootDir,
            rawCanonicalPath = canonical,
            cacheScope = scope,
            expectedBytes = expectedBytes,
        ) ?: return null
        val foundBucket = found.parentFile?.name.orEmpty()
        val foundVerified = if (foundBucket.isNotEmpty()) verifiedBytesByBucket[foundBucket] ?: 0L else 0L
        if (!AttachmentFileHelpers.isCachedFileSizeIntact(found.length(), expectedBytes, foundVerified)) {
            return null
        }
        proxyCacheIndex[indexKey] = found
        return found
    }

    fun isCached(context: Context, rawUrl: String, fileName: String, expectedBytes: Long = 0L): Boolean {
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        val socialBundleId = CatLinkNativeHelpers.extractSocialMediaBundleId(cleanUrl)
        if (socialBundleId != null && SocialManager.hasLocalMediaFile(context, socialBundleId)) {
            return true
        }
        val slot = resolveCacheSlot(context, rawUrl, fileName)
        if (slot.isPersistent && expectedBytes > 0L) {
            recordExpectedBytesHint(slot.cacheScope, cleanUrl, expectedBytes)
        }
        val intact = isCachedFileIntactForSlot(slot, expectedBytes)
        if (intact && slot.isPersistent) {
            rememberProxyCacheEntry(slot.cacheScope, cleanUrl, slot.targetFile, expectedBytes)
        }
        return intact
    }

    fun getPersistentCacheStatsJson(context: Context): String {
        return try {
            val root = persistentCacheRootDir(context.applicationContext)
            var totalBytes = 0L
            var fileCount = 0
            root.listFiles()?.forEach { bucket ->
                if (bucket.isDirectory) {
                    bucket.listFiles()?.forEach { child ->
                        if (child.isFile && !child.name.endsWith(".dl.tmp")) {
                            totalBytes += child.length().coerceAtLeast(0L)
                            fileCount++
                        }
                    }
                } else if (bucket.isFile && !bucket.name.endsWith(".dl.tmp")) {
                    totalBytes += bucket.length().coerceAtLeast(0L)
                    fileCount++
                }
            }
            JSONObject()
                .put("bytes", totalBytes)
                .put("files", fileCount)
                .put("budget_bytes", MAX_PERSISTENT_CACHE_TOTAL_BYTES)
                .toString()
        } catch (_: Throwable) {
            JSONObject()
                .put("bytes", 0L)
                .put("files", 0)
                .put("budget_bytes", MAX_PERSISTENT_CACHE_TOTAL_BYTES)
                .toString()
        }
    }

    fun clearPersistentAttachmentCache(context: Context): Boolean {
        cacheClearGeneration.incrementAndGet()
        proxyCacheIndex.clear()
        expectedBytesByCanonical.clear()
        verifiedBytesByBucket.clear()
        cancelActivePrefetch()
        prefetchQueuedBuckets.clear()
        val appCtx = context.applicationContext
        var ok = true
        val rootsToClear = listOf(
            persistentCacheRootDir(appCtx) to false,
            socialPreviewTempDir(appCtx) to false,
            cacheRootDir(appCtx) to true,
        )
        for ((root, keepInlineWidgets) in rootsToClear) {
            try {
                root.listFiles()?.forEach { entry ->
                    val name = entry.name
                    if (keepInlineWidgets && name == "inline_widgets") return@forEach
                    if (isBucketProtected(name)) return@forEach
                    if (!entry.deleteRecursively()) {
                        ok = false
                    }
                }
            } catch (_: Throwable) {
                ok = false
            }
        }
        CatLinkDiagLogger.log("INFO", "Attachment", "clearPersistentAttachmentCache ok=$ok")
        return ok
    }

    /**
     * Low-priority single-threaded background prefetch for recent lightweight non-image documents
     * (<= 4 MiB) on Wi-Fi & 5G. Runs strictly while app is foreground, never touches friend E2EE media,
     * never blocks user-initiated downloads, and emits `attachment_cached` when a file lands cleanly.
     */
    fun prefetchAttachmentsAsync(
        context: Context,
        itemsJson: String,
        onCached: ((String) -> Unit)? = null,
    ): Boolean {
        val appCtx = context.applicationContext
        if (!RelayPushService.isAppForeground) return false
        val bridgePort = RelayPushService.localBridgePort
        if (bridgePort <= 0) return false
        val scope = resolveCacheScope(appCtx)
        if (scope.isEmpty()) return false

        val parsedItems = try {
            val arr = JSONArray(itemsJson)
            val list = ArrayList<JSONObject>(minOf(arr.length(), MAX_PREFETCH_BATCH_ITEMS))
            val cap = minOf(arr.length(), MAX_PREFETCH_BATCH_ITEMS)
            for (i in 0 until cap) {
                val obj = arr.optJSONObject(i) ?: continue
                list.add(obj)
            }
            list
        } catch (_: Throwable) {
            return false
        }
        if (parsedItems.isEmpty()) return false

        val startGen = cacheClearGeneration.get()
        val emitPrefetchStatus = { itemKey: String, cleanUrl: String, safeName: String, bytes: Long, status: String ->
            val ev = JSONObject()
                .put("type", "attachment_cached")
                .put(
                    "data",
                    JSONObject()
                        .put("key", itemKey)
                        .put("url", cleanUrl)
                        .put("name", safeName)
                        .put("bytes", bytes)
                        .put("status", status)
                )
                .toString()
            onCached?.invoke(ev)
        }
        for (item in parsedItems) {
            val itemKey = item.optString("key", "").trim()
            val rawUrl = item.optString("url", "").trim()
            val fileName = item.optString("name", "").trim()
            val mimeHint = item.optString("mime", "").trim()
            val expectedBytes = item.optLong("bytes", 0L).coerceAtLeast(0L)
            if (rawUrl.isEmpty() || fileName.isEmpty()) continue

            val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
            // Never prefetch friend E2EE media or arbitrary URLs
            if (CatLinkNativeHelpers.extractSocialMediaBundleId(cleanUrl) != null) continue
            if (!CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, bridgePort)) continue
            val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
            if (!AttachmentFileHelpers.isEligibleAutoPrefetchAttachment(safeName, mimeHint, expectedBytes, MAX_PREFETCH_SINGLE_BYTES)) {
                continue
            }
            val slot = resolveCacheSlot(appCtx, rawUrl, safeName)
            if (!slot.isPersistent || slot.cacheScope != scope) continue
            if (slot.targetFile.isFile && slot.targetFile.length() > 0L) {
                emitPrefetchStatus(itemKey, cleanUrl, safeName, slot.targetFile.length(), "ok")
                continue
            }
            val queueToken = prefetchTokenSeq.incrementAndGet()
            if (prefetchQueuedBuckets.putIfAbsent(slot.bucketId, queueToken) != null) continue

            prefetchExecutor.execute {
                var activeCall: Call? = null
                var tmpFile: File? = null
                try {
                    if (!RelayPushService.isAppForeground || startGen != cacheClearGeneration.get()) return@execute
                    if (resolveCacheScope(appCtx) != scope) return@execute
                    if (slot.targetFile.isFile && slot.targetFile.length() > 0L) {
                        emitPrefetchStatus(itemKey, cleanUrl, safeName, slot.targetFile.length(), "ok")
                        return@execute
                    }
                    val currentPort = RelayPushService.localBridgePort
                    if (currentPort <= 0 || !CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, currentPort)) return@execute

                    // Stream to an isolated temporary file WITHOUT holding bucketLock so user-initiated opens are never blocked
                    val bucketDir = slot.targetFile.parentFile ?: return@execute
                    if (!bucketDir.exists()) bucketDir.mkdirs()
                    val staging = File(bucketDir, "$safeName.${System.nanoTime()}.pf.tmp")
                    tmpFile = staging
                    if (staging.exists()) staging.delete()

                    val store = RelayConfigStore(appCtx)
                    val bearerToken = store.loadConnectionConfig().authToken.trim()
                        .ifBlank { CatLinkNativeHelpers.extractQueryToken(rawUrl) }
                    val reqBuilder = Request.Builder().url(cleanUrl).get()
                    reqBuilder.header("X-CatLink-Bypass-Cache", "1")
                    if (bearerToken.isNotEmpty()) {
                        reqBuilder.header("Authorization", "Bearer $bearerToken")
                    }

                    val call = prefetchHttpClient.newCall(reqBuilder.build())
                    activeCall = call
                    inFlightPrefetchCalls[slot.bucketId] = call

                    var reachedEof = false
                    var downloaded = 0L
                    var outcomeStatus = "offline"

                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            val errSnippet = if (resp.code == 403 || resp.code == 404 || resp.code == 409 || resp.code == 410) {
                                readBoundedErrorBodySnippet(resp)
                            } else {
                                ""
                            }
                            outcomeStatus = if (AttachmentFileHelpers.isPermanentAttachmentPrefetchError(resp.code, errSnippet)) {
                                "permanent_err"
                            } else {
                                "offline"
                            }
                            return@use
                        }
                        val body = resp.body ?: run {
                            outcomeStatus = "offline"
                            return@use
                        }
                        val declaredLen = body.contentLength()
                        if (declaredLen > MAX_PREFETCH_SINGLE_BYTES) {
                            outcomeStatus = "permanent_err"
                            call.cancel()
                            return@use
                        }

                        var abortedLimit = false
                        var abortedState = false
                        FileOutputStream(staging, false).use { fos ->
                            body.byteStream().use { input ->
                                val buf = ByteArray(STREAM_BUFFER_BYTES)
                                while (true) {
                                    if (!RelayPushService.isAppForeground || startGen != cacheClearGeneration.get()) {
                                        abortedState = true
                                        call.cancel()
                                        break
                                    }
                                    val n = input.read(buf)
                                    if (n < 0) {
                                        reachedEof = true
                                        break
                                    }
                                    if (n > 0) {
                                        downloaded += n.toLong()
                                        if (downloaded > MAX_PREFETCH_SINGLE_BYTES) {
                                            abortedLimit = true
                                            call.cancel()
                                            break
                                        }
                                        fos.write(buf, 0, n)
                                    }
                                }
                            }
                            if (reachedEof && !abortedLimit && !abortedState) {
                                fos.flush()
                            }
                        }

                        if (abortedLimit) {
                            outcomeStatus = "permanent_err"
                            return@use
                        }
                        if (!reachedEof || abortedState || downloaded <= 0L || downloaded > MAX_PREFETCH_SINGLE_BYTES ||
                            (declaredLen > 0L && downloaded != declaredLen)
                        ) {
                            outcomeStatus = "offline"
                            return@use
                        }
                        outcomeStatus = "ready_to_commit"
                    }

                    if (outcomeStatus != "ready_to_commit") {
                        if (startGen == cacheClearGeneration.get()) {
                            emitPrefetchStatus(itemKey, cleanUrl, safeName, 0L, outcomeStatus)
                        }
                        return@execute
                    }

                    // Brief bucketLock ONLY for atomic commit; discard cleanly if cache was cleared or user already downloaded
                    val lock = acquireBucketLock(slot.bucketId)
                    var committed = false
                    var finalBytes = downloaded
                    try {
                        synchronized(lock) {
                            if (startGen != cacheClearGeneration.get() || resolveCacheScope(appCtx) != scope) {
                                return@synchronized
                            }
                            if (slot.targetFile.isFile && slot.targetFile.length() > 0L) {
                                finalBytes = slot.targetFile.length()
                                committed = true
                                return@synchronized
                            }
                            if (!staging.renameTo(slot.targetFile)) {
                                staging.copyTo(slot.targetFile, overwrite = true)
                                staging.delete()
                            }
                            val now = System.currentTimeMillis()
                            slot.targetFile.setLastModified(now)
                            bucketDir.setLastModified(now)
                            verifiedBytesByBucket[slot.bucketId] = downloaded
                            rememberProxyCacheEntry(scope, cleanUrl, slot.targetFile, expectedBytes)
                            committed = true
                        }
                    } finally {
                        releaseBucketLock(slot.bucketId, lock)
                    }

                    if (committed) {
                        pruneCacheLruQuietly(slot.rootDir, MAX_PERSISTENT_CACHE_TOTAL_BYTES, protectBucketId = slot.bucketId)
                        emitPrefetchStatus(itemKey, cleanUrl, safeName, finalBytes, "ok")
                    }
                } catch (_: Throwable) {
                    if (startGen == cacheClearGeneration.get() && RelayPushService.isAppForeground) {
                        emitPrefetchStatus(itemKey, cleanUrl, safeName, 0L, "offline")
                    }
                } finally {
                    val c = activeCall
                    if (c != null) {
                        inFlightPrefetchCalls.remove(slot.bucketId, c)
                    }
                    try {
                        if (tmpFile != null && tmpFile.exists()) tmpFile.delete()
                    } catch (_: Exception) {
                    }
                    prefetchQueuedBuckets.remove(slot.bucketId, queueToken)
                }
            }
        }
        return true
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
                val expectedBytes = item.optLong("bytes", 0L).coerceAtLeast(0L)
                if (key.isNotEmpty() && url.isNotEmpty() && name.isNotEmpty()) {
                    out.put(key, isCached(context, url, name, expectedBytes))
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
        val isLiveLocalBridge = CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, bridgePort)
        val isSafeOfflineLookup = socialBundleId != null || isLiveLocalBridge || AttachmentFileHelpers.isSafeOfflineCacheLookupUrl(cleanUrl)
        if (!isSafeOfflineLookup) {
            throw IOException("仅允许从已认证的本地加密代理或本地社交解密媒体库读取附件")
        }
        if (cancelHandle?.isCancelled() == true) {
            throw IOException("下载已取消")
        }
        val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName(fileName)
        val slot = resolveCacheSlot(appCtx, rawUrl, safeName)
        val canonicalForHint = if (slot.isPersistent) AttachmentFileHelpers.canonicalizeCacheUrl(cleanUrl) else null
        val effectiveExpectedBytes = when {
            expectedBytes > 0L -> {
                if (slot.isPersistent && canonicalForHint != null) {
                    recordExpectedBytesHint(slot.cacheScope, cleanUrl, expectedBytes)
                }
                expectedBytes
            }
            slot.isPersistent && canonicalForHint != null -> {
                expectedBytesByCanonical["${slot.cacheScope}|$canonicalForHint"] ?: 0L
            }
            else -> 0L
        }
        val bucketId = slot.bucketId
        val targetFile = slot.targetFile
        val bucketDir = targetFile.parentFile ?: File(slot.rootDir, bucketId)
        val startGen = cacheClearGeneration.get()

        // Preempt any low-priority background prefetch for the same bucket so user-initiated opens proceed immediately
        inFlightPrefetchCalls.remove(bucketId)?.let { pfCall ->
            try {
                pfCall.cancel()
            } catch (_: Exception) {
            }
        }

        val lock = acquireBucketLock(bucketId)
        try {
            synchronized(lock) {
                if (cancelHandle?.isCancelled() == true) {
                    throw IOException("下载已取消")
                }
                if (!forceRedownload && isCachedFileIntactForSlot(slot, effectiveExpectedBytes)) {
                    if (slot.isPersistent) {
                        rememberProxyCacheEntry(slot.cacheScope, cleanUrl, targetFile, effectiveExpectedBytes)
                    }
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

                // If a stale truncated remnant sits on disk, evict it before redownloading cleanly
                if (targetFile.isFile && (forceRedownload || !isCachedFileIntactForSlot(slot, effectiveExpectedBytes))) {
                    verifiedBytesByBucket.remove(bucketId)
                    if (slot.isPersistent) {
                        AttachmentFileHelpers.canonicalizeCacheUrl(cleanUrl)?.let { canon ->
                            proxyCacheIndex.remove("${slot.cacheScope}|$canon")
                        }
                    }
                    if (!forceRedownload) {
                        try {
                            targetFile.delete()
                        } catch (_: Exception) {
                        }
                    }
                }

                // Resolve active local loopback URL cleanly even if rawUrl was built before cold-start
                // port binding or across a RelayPushService restart (port change).
                val currentPort = RelayPushService.localBridgePort
                val liveRequestUrl = if (socialBundleId != null) {
                    cleanUrl
                } else if (CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, currentPort)) {
                    cleanUrl
                } else {
                    AttachmentFileHelpers.rewriteLoopbackBridgeFileUrl(cleanUrl, currentPort)
                }
                if (socialBundleId == null && (liveRequestUrl == null || !CatLinkNativeHelpers.isLocalBridgeFileUrl(liveRequestUrl, currentPort))) {
                    throw IOException("来源电脑当前离线或本地网关未就绪，上线后点重试即可查看")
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
                        if (startGen != cacheClearGeneration.get()) {
                            throw IOException("缓存已重置，请重新打开")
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
                    pruneCacheLruQuietly(slot.rootDir, MAX_TEMP_CACHE_TOTAL_BYTES, protectBucketId = bucketId)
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
                        totalBytes = effectiveExpectedBytes.coerceAtLeast(0L),
                        message = "正在通过加密通道拉取文件...",
                    )
                )

                val reqBuilder = Request.Builder().url(liveRequestUrl!!).get()
                reqBuilder.header("X-CatLink-Bypass-Cache", "1")
                if (bearerToken.isNotEmpty()) {
                    reqBuilder.header("Authorization", "Bearer $bearerToken")
                }
                if (effectiveExpectedBytes > 0L) {
                    reqBuilder.header("X-CatLink-Expected-Bytes", effectiveExpectedBytes.toString())
                }

                val progressTracker = AttachmentFileHelpers.MonotonicDownloadProgressTracker(effectiveExpectedBytes)
                val downloadId = if (onProgress != null || cancelHandle != null) {
                    "dl_${UUID.randomUUID().toString().replace("-", "").take(12)}"
                } else {
                    null
                }
                if (downloadId != null) {
                    reqBuilder.header("X-CatLink-Download-Id", downloadId)
                    cancelHandle?.attachDownloadId(downloadId)
                    if (onProgress != null) {
                        NativeDownloadProgressBus.register(downloadId) { gotBytes, totBytes, stage ->
                            if (cancelHandle?.isCancelled() == true) return@register
                            val frame = progressTracker.onNativeBusEvent(
                                gotBytes = gotBytes,
                                totBytes = totBytes,
                                stage = stage,
                            ) ?: return@register
                            onProgress.invoke(
                                DownloadProgress(
                                    url = cleanUrl,
                                    fileName = safeName,
                                    phase = "downloading",
                                    percent = frame.percent,
                                    downloadedBytes = frame.downloadedBytes,
                                    totalBytes = frame.totalBytes,
                                    message = frame.message,
                                )
                            )
                        }
                    }
                }

                var ok = false
                val call = httpClient.newCall(reqBuilder.build())
                cancelHandle?.attachCall(call)
                try {
                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            val snippet = readBoundedErrorBodySnippet(resp)
                            throw IOException(AttachmentFileHelpers.formatDownloadHttpError(resp.code, snippet))
                        }
                        val body = resp.body ?: throw IOException("响应内容为空")
                        val declaredRespLen = body.contentLength()
                        val contentLen = declaredRespLen.let { if (it > 0L) it else effectiveExpectedBytes.coerceAtLeast(0L) }
                        if (contentLen > MAX_SINGLE_FILE_BYTES) {
                            throw IOException("文件大小超过安全下载上限 (${AttachmentFileHelpers.formatBytesReadable(MAX_SINGLE_FILE_BYTES)})")
                        }
                        val availSpace = try {
                            slot.rootDir.usableSpace
                        } catch (_: Throwable) {
                            Long.MAX_VALUE
                        }
                        if (contentLen > 0L && availSpace != Long.MAX_VALUE && availSpace - contentLen < 256L * 1024L * 1024L) {
                            throw IOException("手机剩余存储空间不足，无法下载该大文件（需至少保留 256 MiB 余量）")
                        }
                        var downloaded = 0L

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
                                        if (onProgress != null) {
                                            val frame = progressTracker.onHttpStreamBytes(
                                                downloaded = downloaded,
                                                contentLen = contentLen,
                                            )
                                            if (frame != null) {
                                                onProgress.invoke(
                                                    DownloadProgress(
                                                        url = cleanUrl,
                                                        fileName = safeName,
                                                        phase = "downloading",
                                                        percent = frame.percent,
                                                        downloadedBytes = frame.downloadedBytes,
                                                        totalBytes = frame.totalBytes,
                                                        message = frame.message,
                                                    )
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                            fos.flush()
                        }
                        if (downloaded <= 0L) {
                            throw IOException("下载文件内容为空")
                        }
                        if (declaredRespLen > 0L && downloaded != declaredRespLen) {
                            throw IOException(
                                "文件下载不完整（已收到 ${AttachmentFileHelpers.formatBytesReadable(downloaded)} / ${AttachmentFileHelpers.formatBytesReadable(declaredRespLen)}），请重试"
                            )
                        }
                        if (declaredRespLen <= 0L && effectiveExpectedBytes > 0L && downloaded < effectiveExpectedBytes) {
                            throw IOException(
                                "文件下载不完整（已收到 ${AttachmentFileHelpers.formatBytesReadable(downloaded)} / ${AttachmentFileHelpers.formatBytesReadable(effectiveExpectedBytes)}），请重试"
                            )
                        }
                        if (startGen != cacheClearGeneration.get()) {
                            throw IOException("缓存已重置，请重新打开")
                        }
                        // Same-directory rename is atomic on Linux/Android ext4/f2fs (avoids delete-before-rename window)
                        if (!tmpFile.renameTo(targetFile)) {
                            tmpFile.copyTo(targetFile, overwrite = true)
                            tmpFile.delete()
                        }
                        val now = System.currentTimeMillis()
                        targetFile.setLastModified(now)
                        bucketDir.setLastModified(now)
                        verifiedBytesByBucket[bucketId] = downloaded
                        if (slot.isPersistent) {
                            rememberProxyCacheEntry(slot.cacheScope, cleanUrl, targetFile, effectiveExpectedBytes)
                        }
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
                    NativeDownloadProgressBus.unregister(downloadId)
                    cancelHandle?.clearDownloadId(downloadId)
                    cancelHandle?.clearCall(call)
                    if (!ok) {
                        try {
                            if (tmpFile.exists()) tmpFile.delete()
                        } catch (_: Exception) {
                        }
                    }
                }
                val baseBudget = if (slot.isPersistent) MAX_PERSISTENT_CACHE_TOTAL_BYTES else MAX_TEMP_CACHE_TOTAL_BYTES
                val downloadedSize = targetFile.length().coerceAtLeast(0L)
                // Do not let a single large download (> 64 MiB) wipe out the entire persistent small-file cache
                val effectiveBudget = if (downloadedSize > 64L * 1024L * 1024L) {
                    downloadedSize + baseBudget
                } else {
                    baseBudget
                }
                pruneCacheLruQuietly(slot.rootDir, effectiveBudget, protectBucketId = bucketId)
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
        val isLocal = CatLinkNativeHelpers.isSocialMediaAssetUrl(cleanUrl) ||
            CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, RelayPushService.localBridgePort) ||
            (AttachmentFileHelpers.isSafeOfflineCacheLookupUrl(cleanUrl) &&
                (RelayPushService.localBridgePort > 0 || isCached(context, rawUrl, fileName, expectedBytes)))
        if (!isLocal) {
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
        val isTrustedSource = CatLinkNativeHelpers.isSocialMediaAssetUrl(cleanUrl) ||
            CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, RelayPushService.localBridgePort) ||
            AttachmentFileHelpers.isSafeOfflineCacheLookupUrl(cleanUrl)
        if (!isTrustedSource) {
            return JSONObject().put("ok", false).put("error", "不支持从非本地可信来源打开附件")
        }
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
            } catch (t: Throwable) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "Attachment",
                    "openLocalFileWithExternalApp failed (mime=$resolvedMime): ${t.javaClass.simpleName}: ${t.message}"
                )
                showToast(appCtx, "手机上未找到可打开此格式的应用，可先保存到手机或转发", Toast.LENGTH_LONG)
            }
        }
    }

    private val INLINE_IMAGE_DATA_URI_RE =
        Regex("^data:(image/(?:png|jpe?g|webp|gif|bmp|avif));base64,([A-Za-z0-9+/=\\s]+)$", RegexOption.IGNORE_CASE)
    private val INLINE_ZIP_DATA_URI_RE =
        Regex("^data:(application/zip|application/x-zip-compressed|application/octet-stream);base64,([A-Za-z0-9+/=\\s]+)$", RegexOption.IGNORE_CASE)
    private const val MAX_INLINE_SHARE_IMAGE_BYTES = 16 * 1024 * 1024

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
            return JSONObject().put("ok", false).put("error", "图片超过 16 MiB 分享上限")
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
        val isTrustedSource = CatLinkNativeHelpers.isSocialMediaAssetUrl(cleanUrl) ||
            CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, RelayPushService.localBridgePort) ||
            AttachmentFileHelpers.isSafeOfflineCacheLookupUrl(cleanUrl)
        if (!isTrustedSource) {
            return JSONObject().put("ok", false).put("error", "不支持从非本地可信来源转发附件")
        }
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

    private fun saveInlineDataImageAsync(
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
            return JSONObject().put("ok", false).put("error", "图片超过 16 MiB 保存上限")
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
        saveExecutor.execute {
            try {
                val rawBytes = Base64.decode(b64, Base64.DEFAULT)
                if (rawBytes.isEmpty() || rawBytes.size > MAX_INLINE_SHARE_IMAGE_BYTES) {
                    showToast(appCtx, "图片内容无效或超出上限，无法保存", Toast.LENGTH_LONG)
                    return@execute
                }
                val tmpDir = File(cacheRootDir(appCtx), "inline_img_save")
                if (!tmpDir.exists()) tmpDir.mkdirs()
                val tmpFile = File(tmpDir, "save_${System.nanoTime()}_$finalName")
                try {
                    FileOutputStream(tmpFile).use { it.write(rawBytes) }
                    val savedLabel = saveLocalFileToPhoneDownloads(appCtx, tmpFile, finalName, mime)
                    showToast(appCtx, savedLabel, Toast.LENGTH_LONG)
                } finally {
                    try {
                        if (tmpFile.exists()) tmpFile.delete()
                    } catch (_: Exception) {
                    }
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Attachment", "saveInlineDataImageAsync failed: ${t.message}")
                showToast(appCtx, "保存图片失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_LONG)
            }
        }
        return JSONObject().put("ok", true).put("started", true)
    }

    fun saveToDownloadsAsync(
        context: Context,
        rawUrl: String,
        fileName: String,
        mimeHint: String?,
        onProgress: ((DownloadProgress) -> Unit)? = null,
    ): JSONObject {
        val trimmedUrl = rawUrl.trim()
        if (trimmedUrl.startsWith("data:image/", ignoreCase = true)) {
            return saveInlineDataImageAsync(context, trimmedUrl, fileName)
        }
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

    private fun readBoundedErrorBodySnippet(resp: okhttp3.Response): String {
        return try {
            val body = resp.body ?: return ""
            body.byteStream().use { input ->
                val buf = ByteArray(MAX_ERROR_BODY_SNIPPET_BYTES)
                var total = 0
                while (total < buf.size) {
                    val n = input.read(buf, total, buf.size - total)
                    if (n <= 0) break
                    total += n
                }
                if (total <= 0) "" else String(buf, 0, total, Charsets.UTF_8)
            }
        } catch (_: Throwable) {
            ""
        }
    }

    private fun pruneCacheLruQuietly(root: File, maxTotalBytes: Long, protectBucketId: String) {
        try {
            val entries = root.listFiles()?.toList().orEmpty()
            var totalBytes = 0L
            val sized = entries.mapNotNull { entry ->
                val size = computePathBytes(entry)
                val latestMtime = computeLatestMtime(entry)
                totalBytes += size
                Triple(entry, size, latestMtime)
            }
            if (totalBytes <= maxTotalBytes) return
            val targetBytes = (maxTotalBytes * 3L) / 4L
            for ((entry, size, _) in sized.sortedBy { it.third }) {
                if (totalBytes <= targetBytes) break
                val name = entry.name
                if (name == protectBucketId || name == "inline_widgets" || isBucketProtected(name)) continue
                if (entry.deleteRecursively()) {
                    totalBytes -= size
                    verifiedBytesByBucket.remove(name)
                    proxyCacheIndex.entries.removeIf { it.value.parentFile?.name == name }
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
