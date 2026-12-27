package io.github.jurybu.catlink

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import java.net.Inet4Address
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicInteger

class RelayPushService : Service() {

    private lateinit var store: RelayConfigStore
    @Volatile private var outboxVault: io.github.jurybu.catlink.files.NativeOutboxFileVault? = null
    @Volatile private var backgroundUploadManager: io.github.jurybu.catlink.files.NativeBackgroundUploadManager? = null
    @Volatile private var pendingShutdownAfterTransfers: Boolean = false
    private val transferNotifLock = Any()
    @Volatile private var lastUploadNotifAtMs: Long = 0L
    @Volatile private var lastUploadNotifKey: String = ""
    @Volatile private var pendingUploadNotifSnapshot: io.github.jurybu.catlink.files.NativeBackgroundUploadManager.NotificationSnapshot? = null
    @Volatile private var uploadNotifFlushScheduled: Boolean = false
    @Volatile private var uploadNotifFlushDueAtMs: Long = 0L
    @Volatile private var lastDownloadNotifAtMs: Long = 0L
    @Volatile private var lastDownloadNotifKey: String = ""
    @Volatile private var lastDownloadNotifIndeterminate: Boolean? = null
    @Volatile private var downloadNotifFlushScheduled: Boolean = false
    @Volatile private var downloadNotifFlushDueAtMs: Long = 0L
    private val mainHandler = Handler(Looper.getMainLooper())
    private val powerSaveDebounceRunnable = Runnable {
        if (isDestroyedFlag) return@Runnable
        val anyUiForeground = isAppForeground || io.github.jurybu.catlink.files.CatLinkAttachmentManager.hasForegroundViewer()
        if (!anyUiForeground) {
            cloud5gTransport?.setPowerSaveMode(true)
            io.github.jurybu.catlink.social.SocialManager.setPowerSaveModeAsync(true)
        }
    }
    private val uploadNotifFlushRunnable = Runnable {
        synchronized(transferNotifLock) {
            uploadNotifFlushScheduled = false
            uploadNotifFlushDueAtMs = 0L
            val pending = pendingUploadNotifSnapshot
            pendingUploadNotifSnapshot = null
            if (!isDestroyedFlag && pending != null) {
                updateBackgroundUploadNotificationLocked(pending)
            }
        }
    }
    private val downloadNotifFlushRunnable = Runnable {
        synchronized(transferNotifLock) {
            downloadNotifFlushScheduled = false
            downloadNotifFlushDueAtMs = 0L
            if (!isDestroyedFlag) {
                updateBackgroundDownloadNotificationLocked()
            }
        }
    }
    private val clientCache = ConcurrentHashMap<String, OkHttpClient>()
    @Volatile private var localBridge: LocalHttpProxyBridge? = null
    private val cloud5gLock = Any()
    @Volatile private var activeWs: WebSocket? = null
    @Volatile private var cloud5gTransport: CloudRelay5gTransport? = null
    @Volatile private var lanWsConnected = false
    @Volatile private var cloud5gConnected = false
    @Volatile private var socialConnected = false
    @Volatile private var lastLanMachineId: String? = null
    private var activeEndpointIndex = 0
    private var backoffMs = 1000L
    @Volatile private var isDestroyedFlag = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private data class NetworkSnapshot(
        val handle: Long = 0L,
        val hasWifi: Boolean = false,
        val hasCellular: Boolean = false,
        val hasVpn: Boolean = false,
        val wifiIpv4s: List<String> = emptyList(),
        val lanFailedCount: Int = 0,
        val lanAllFailedHandle: Long = 0L,
        val lanEverConnectedHandle: Long = 0L,
    )

    private val netStateLock = Any()
    @Volatile private var netSnapshot: NetworkSnapshot = NetworkSnapshot()
    private val activeNetworkHandle: Long get() = netSnapshot.handle
    @Volatile private var lastPostedServiceStatusText: String = ""
    @Volatile private var lastLanLabel: String = ""
    @Volatile private var lastGoodLanUrl: String = ""
    @Volatile private var lastCloud5gLabel: String = ""
    @Volatile private var lastSocialLabel: String = ""
    @Volatile private var lastOfflineReason: String = "已启动 · 等待连线"
    @Volatile private var lastTransitionKey: String = ""
    @Volatile private var lastTransitionAtMs: Long = 0L
    @Volatile private var lastRemoteDiagUploadAtMs: Long = 0L

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        CatLinkDiagLogger.init(this)
        val startupCutoffMs = System.currentTimeMillis()
        cleanupOrphanedTempFilesAsync(startupCutoffMs)
        store = RelayConfigStore(this)
        val vault = getOutboxVault(this)
        outboxVault = vault
        Thread({
            try {
                val cleaned = vault.cleanupOrphanTempFiles()
                if (cleaned > 0) {
                    CatLinkDiagLogger.log("INFO", "PushSvc", "Cleaned $cleaned orphan outbox temp files")
                }
            } catch (_: Throwable) {
            }
        }, "catlink-outbox-tmp-cleanup").apply {
            isDaemon = true
        }.start()
        io.github.jurybu.catlink.social.SocialManager.ensureInitializedAsync(this)
        ensureChannels()
        probeInitialNetworkState()
        registerNetworkMonitor()

        backgroundUploadManager = io.github.jurybu.catlink.files.NativeBackgroundUploadManager(
            stateDir = File(applicationContext.filesDir, "outbox_bg"),
            vaultProvider = { outboxVault ?: getOutboxVault(applicationContext) },
            transportProvider = { localBridge?.createBackgroundUploadTransport() },
            emitRealtimeEvent = { raw -> dispatchEventToUi(raw) },
            onNotificationSnapshot = { snap -> updateBackgroundUploadNotification(snap) },
            onTaskTerminal = { notice -> handleBackgroundUploadTerminal(notice) },
        )

        localBridge = LocalHttpProxyBridge(
            endpointProvider = { resolveBridgeEndpoint() },
            tokenProvider = { store.loadConnectionConfig().authToken },
            clientProvider = { ep -> getOrCreateClient(ep) },
            rpcFallbackProvider = { cloud5gTransport },
            tempDirProvider = { applicationContext.cacheDir },
            isLanConnectedProvider = { lanWsConnected },
            outboxVaultProvider = { outboxVault ?: getOutboxVault(applicationContext) },
            ensureCloud5gAwake = { wakeCloud5gForFailover() },
            hasConfigured5gProvider = { hasCloud5gConfigured(store.loadConnectionConfig()) },
            lanMachineIdProvider = { lastLanMachineId },
            backgroundUploadManagerProvider = { backgroundUploadManager },
            persistentCachedFileResolver = { canonicalPath ->
                io.github.jurybu.catlink.files.CatLinkAttachmentManager.resolvePersistentCachedFileForProxy(
                    applicationContext,
                    canonicalPath,
                )
            },
        ).also {
            localBridgePort = it.start()
            localBridgeSecret = it.localBridgeSecret
            CatLinkDiagLogger.log("INFO", "PushSvc", "Service created, localBridgePort=$localBridgePort")
            dispatchEventToUi("""{"type":"bridge_ready","data":{"port":$localBridgePort}}""")
        }

        startAsForeground("已启动 · 等待连线")
        syncStatusSnapshot("已启动 · 等待连线")
        reconnectSoon(200L)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        CatLinkDiagLogger.log("INFO", "PushSvc", "onStartCommand action=${action ?: "<null>"}")
        when (action) {
            ACTION_RELOAD_CONFIG -> {
                val nowMs = System.currentTimeMillis()
                lastReconnectInitiatedAtMs = nowMs
                mainHandler.removeCallbacks(pauseCloud5gRunnable)
                resetLanFailureTracking()
                clearClientCache()
                activeEndpointIndex = 0
                lastGoodLanUrl = ""
                backoffMs = CatLinkNativeHelpers.RECONNECT_BACKOFF_MIN_MS
                closeActiveWs()
                stopCloud5g()
                io.github.jurybu.catlink.social.SocialManager.onConfigOrNetworkChangedAsync(
                    this,
                    store.loadConnectionConfig(),
                    "reload_config",
                )
                lastOfflineReason = "正在加载新配置..."
                syncStatusSnapshot(lastOfflineReason)
                updateServiceStatus(lastOfflineReason)
                replayStatusToUi()
                reconnectSoon(150L)
            }
            ACTION_FORCE_RECONNECT -> {
                val reason = intent?.getStringExtra(EXTRA_RECONNECT_REASON)?.ifBlank { "force_reconnect" }
                    ?: "force_reconnect"
                val nowMs = System.currentTimeMillis()
                lastReconnectInitiatedAtMs = nowMs
                CatLinkDiagLogger.log("INFO", "PushSvc", "ACTION_FORCE_RECONNECT reason=$reason")
                mainHandler.removeCallbacks(pauseCloud5gRunnable)
                probeInitialNetworkState()
                resetLanFailureTracking()
                clearClientCache()
                activeEndpointIndex = 0
                backoffMs = 1000L
                closeActiveWs()
                val existing5g = cloud5gTransport
                if (existing5g != null) {
                    cloud5gConnected = false
                    existing5g.forceReconnect(reason)
                }
                io.github.jurybu.catlink.social.SocialManager.onConfigOrNetworkChangedAsync(
                    this,
                    store.loadConnectionConfig(),
                    reason,
                )
                lastOfflineReason = "正在重新连线..."
                syncStatusSnapshot(lastOfflineReason)
                updateServiceStatus(lastOfflineReason)
                replayStatusToUi()
                reconnectSoon(150L)
            }
            ACTION_ENSURE_CHANNELS -> {
                ensureChannels()
            }
            ACTION_SYNC_KEEP_ALIVE -> {
                CatLinkDiagLogger.log(
                    "INFO",
                    "PushSvc",
                    "Synced keep-alive policy: backgroundKeepAlive=${store.loadBackgroundKeepAlive()}"
                )
            }
            io.github.jurybu.catlink.adb.AdbAuthorizationManager.ACTION_ADB_DENY -> {
                val sid = intent?.getStringExtra(io.github.jurybu.catlink.adb.AdbAuthorizationManager.EXTRA_ADB_SESSION_ID).orEmpty()
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.denyPendingSessionAsync(
                    context = this,
                    sessionId = sid,
                    reason = "denied_from_notification",
                    emitEvent = { dispatchEventToUi(it) },
                )
            }
            io.github.jurybu.catlink.adb.AdbAuthorizationManager.ACTION_ADB_REVOKE -> {
                val sid = intent?.getStringExtra(io.github.jurybu.catlink.adb.AdbAuthorizationManager.EXTRA_ADB_SESSION_ID).orEmpty()
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.revokeActiveSessionAsync(
                    context = this,
                    sessionId = sid,
                    reason = "revoked_from_notification",
                    notifyGateway = true,
                    emitEvent = { dispatchEventToUi(it) },
                )
            }
            io.github.jurybu.catlink.adb.AdbAuthorizationManager.ACTION_ADB_SUBMIT_PAIR_CODE -> {
                val sid = intent?.getStringExtra(io.github.jurybu.catlink.adb.AdbAuthorizationManager.EXTRA_ADB_SESSION_ID).orEmpty()
                val rawCode = intent?.let {
                    androidx.core.app.RemoteInput.getResultsFromIntent(it)
                        ?.getCharSequence(io.github.jurybu.catlink.adb.AdbAuthorizationManager.EXTRA_ADB_PAIR_CODE_KEY)
                        ?.toString()
                }.orEmpty()
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.submitPairCodeFromNotificationAsync(
                    context = this,
                    sessionId = sid,
                    rawPairCode = rawCode,
                    emitEvent = { dispatchEventToUi(it) },
                )
            }
            ACTION_CANCEL_BG_UPLOAD -> {
                val tid = intent?.getStringExtra(EXTRA_BG_UPLOAD_TASK_ID)?.trim().orEmpty()
                if (tid.isNotEmpty()) {
                    backgroundUploadManager?.cancelTask(tid)
                } else {
                    backgroundUploadManager?.cancelAllActive()
                }
            }
            ACTION_CANCEL_BG_DOWNLOAD -> {
                val bid = intent?.getStringExtra(EXTRA_BG_DOWNLOAD_BUCKET_ID)?.trim().orEmpty()
                if (bid.isNotEmpty()) {
                    io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelBackgroundDownload(bid)
                } else {
                    io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelAllActiveDownloads()
                }
            }
            ACTION_STOP -> {
                pendingShutdownAfterTransfers = false
                try {
                    backgroundUploadManager?.cancelAllActive()
                } catch (_: Throwable) {
                }
                try {
                    io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelAllActiveDownloads()
                } catch (_: Throwable) {
                }
                shutdownGracefully("user_stop")
                return START_NOT_STICKY
            }
            null -> {
                // Re-invoked while running (e.g., Activity resumed/recreated): replay live state and kick if offline
                replayStatusToUi()
                if (!lanWsConnected && !cloud5gConnected) {
                    probeInitialNetworkState()
                    if (!CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
                        backoffMs = 1000L
                        cloud5gTransport?.forceReconnect("service_resume")
                        io.github.jurybu.catlink.social.SocialManager.startIfConfiguredAsync(this, store.loadConnectionConfig())
                        reconnectSoon(150L)
                    }
                } else if (!socialConnected) {
                    io.github.jurybu.catlink.social.SocialManager.startIfConfiguredAsync(this, store.loadConnectionConfig())
                }
            }
        }
        return if (CatLinkNativeHelpers.shouldUseStickyService(store.loadBackgroundKeepAlive())) {
            START_STICKY
        } else {
            START_NOT_STICKY
        }
    }

    private fun activeBackgroundTransferCount(): Int {
        val uploads = backgroundUploadManager?.activeTaskCount() ?: 0
        val downloads = io.github.jurybu.catlink.files.CatLinkAttachmentManager.activeBackgroundDownloadCount()
        return uploads + downloads
    }

    private fun maybeCompleteDeferredShutdown() {
        if (!pendingShutdownAfterTransfers) return
        mainHandler.post {
            if (!isDestroyedFlag && pendingShutdownAfterTransfers && activeBackgroundTransferCount() <= 0) {
                pendingShutdownAfterTransfers = false
                shutdownGracefully("transfers_completed_after_task_removed")
            }
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        val keepAlive = store.loadBackgroundKeepAlive()
        val activeUploads = backgroundUploadManager?.activeTaskCount() ?: 0
        val activeDownloads = io.github.jurybu.catlink.files.CatLinkAttachmentManager.activeBackgroundDownloadCount()
        val totalActive = activeUploads + activeDownloads
        CatLinkDiagLogger.log(
            "INFO",
            "PushSvc",
            "onTaskRemoved backgroundKeepAlive=$keepAlive activeBgUploads=$activeUploads activeBgDownloads=$activeDownloads"
        )
        if (CatLinkNativeHelpers.shouldShutdownOnTaskRemoved(keepAlive)) {
            if (totalActive > 0) {
                pendingShutdownAfterTransfers = true
                // Re-check after arming the flag to close the narrow race where the last transfer
                // finished between counting above and setting pendingShutdownAfterTransfers = true.
                if (activeBackgroundTransferCount() <= 0) {
                    pendingShutdownAfterTransfers = false
                    shutdownGracefully("transfers_completed_after_task_removed")
                    return
                }
                CatLinkDiagLogger.log(
                    "INFO",
                    "PushSvc",
                    "Deferring shutdown until $totalActive active background transfer(s) complete"
                )
                return
            }
            shutdownGracefully("task_removed")
        }
    }

    private fun shutdownGracefully(reason: String) {
        val preserveTerminalTransferNotifs = reason == "transfers_completed_after_task_removed"
        synchronized(transferNotifLock) {
            if (isDestroyedFlag) return
            isDestroyedFlag = true
            pendingUploadNotifSnapshot = null
            uploadNotifFlushScheduled = false
            uploadNotifFlushDueAtMs = 0L
            downloadNotifFlushScheduled = false
            downloadNotifFlushDueAtMs = 0L
            mainHandler.removeCallbacks(powerSaveDebounceRunnable)
            mainHandler.removeCallbacks(uploadNotifFlushRunnable)
            mainHandler.removeCallbacks(downloadNotifFlushRunnable)
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.cancel(NOTIF_ID_UPLOAD)
                nm?.cancel(NOTIF_ID_DOWNLOAD)
                if (!preserveTerminalTransferNotifs) {
                    nm?.cancel(NOTIF_ID_UPLOAD_DONE)
                    nm?.cancel(NOTIF_ID_UPLOAD_FAIL)
                    nm?.cancel(NOTIF_ID_DOWNLOAD_DONE)
                }
            } catch (_: Exception) {
            }
        }
        CatLinkDiagLogger.log("INFO", "PushSvc", "shutdownGracefully reason=$reason")
        // Immediately detach foreground status first so Android 15+ FGS timeout windows never race cleanup
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(NOTIF_ID_SERVICE)
        } catch (_: Exception) {
        }
        try {
            io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelAllActiveDownloads()
        } catch (_: Exception) {
        }
        try {
            backgroundUploadManager?.shutdown()
        } catch (_: Exception) {
        }
        backgroundUploadManager = null
        pendingShutdownAfterTransfers = false
        if (activeInstance === this) {
            activeInstance = null
        }
        mainHandler.removeCallbacksAndMessages(null)
        unregisterNetworkMonitor()
        try {
            io.github.jurybu.catlink.adb.AdbAuthorizationManager.shutdownAll(this)
        } catch (_: Exception) {
        }
        closeActiveWs()
        stopCloud5g()
        io.github.jurybu.catlink.social.SocialManager.stopAsync()
        socialConnected = false
        clearClientCache()
        try {
            localBridge?.stop()
        } catch (_: Exception) {
        }
        localBridge = null
        localBridgePort = 0
        localBridgeSecret = ""
        lastLanMachineId = null
        lastPostedServiceStatusText = ""
        snapshotConnected = false
        snapshotLanConnected = false
        snapshotCloud5gConnected = false
        snapshotSocialConnected = false
        snapshotMode = "offline"
        snapshotLabel = "后台服务已停止"
        backgroundEventBuffer.clear()
        stopSelf()
    }

    override fun onDestroy() {
        synchronized(transferNotifLock) {
            isDestroyedFlag = true
            pendingUploadNotifSnapshot = null
            uploadNotifFlushScheduled = false
            uploadNotifFlushDueAtMs = 0L
            downloadNotifFlushScheduled = false
            downloadNotifFlushDueAtMs = 0L
            mainHandler.removeCallbacks(powerSaveDebounceRunnable)
            mainHandler.removeCallbacks(uploadNotifFlushRunnable)
            mainHandler.removeCallbacks(downloadNotifFlushRunnable)
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.cancel(NOTIF_ID_UPLOAD)
                nm?.cancel(NOTIF_ID_DOWNLOAD)
            } catch (_: Exception) {
            }
        }
        if (activeInstance === this) {
            activeInstance = null
        }
        mainHandler.removeCallbacksAndMessages(null)
        unregisterNetworkMonitor()
        try {
            io.github.jurybu.catlink.adb.AdbAuthorizationManager.shutdownAll(this)
        } catch (_: Exception) {
        }
        try {
            io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelAllActiveDownloads()
        } catch (_: Exception) {
        }
        try {
            backgroundUploadManager?.shutdown()
        } catch (_: Exception) {
        }
        backgroundUploadManager = null
        pendingShutdownAfterTransfers = false
        closeActiveWs()
        stopCloud5g()
        io.github.jurybu.catlink.social.SocialManager.stopAsync()
        socialConnected = false
        clearClientCache()
        localBridge?.stop()
        localBridge = null
        localBridgePort = 0
        localBridgeSecret = ""
        lastLanMachineId = null
        lastPostedServiceStatusText = ""
        snapshotConnected = false
        snapshotLanConnected = false
        snapshotCloud5gConnected = false
        snapshotSocialConnected = false
        snapshotMode = "offline"
        snapshotLabel = "后台服务已停止"
        backgroundEventBuffer.clear()
        CatLinkDiagLogger.log("INFO", "PushSvc", "Service destroyed")
        super.onDestroy()
    }

    private fun applyPowerSaveForCurrentUiForeground() {
        val anyUiForeground = isAppForeground || io.github.jurybu.catlink.files.CatLinkAttachmentManager.hasForegroundViewer()
        mainHandler.removeCallbacks(powerSaveDebounceRunnable)
        if (anyUiForeground) {
            cloud5gTransport?.setPowerSaveMode(false)
            io.github.jurybu.catlink.social.SocialManager.setPowerSaveModeAsync(false)
        } else if (!isDestroyedFlag) {
            // Brief debounce avoids transient background=true churn during MainActivity -> AttachmentViewerActivity handoff.
            mainHandler.postDelayed(powerSaveDebounceRunnable, 500L)
        }
    }

    private fun onAppForegroundChanged(foreground: Boolean) {
        if (foreground) {
            pendingShutdownAfterTransfers = false
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.cancel(NOTIF_ID_UPLOAD_DONE)
                nm?.cancel(NOTIF_ID_UPLOAD_FAIL)
                nm?.cancel(NOTIF_ID_DOWNLOAD_DONE)
            } catch (_: Throwable) {
            }
        }
        applyPowerSaveForCurrentUiForeground()
        io.github.jurybu.catlink.files.CatLinkAttachmentManager.refreshDownloadNotification()
        if (foreground && !isDestroyedFlag && (!lanWsConnected && !cloud5gConnected || !socialConnected)) {
            mainHandler.post {
                if (isDestroyedFlag) return@post
                val snap = netSnapshot
                if (CatLinkNativeHelpers.isNetworkCompletelyOffline(snap.hasWifi, snap.hasCellular, snap.handle)) {
                    probeInitialNetworkState()
                }
                val after = netSnapshot
                if (!CatLinkNativeHelpers.isNetworkCompletelyOffline(after.hasWifi, after.hasCellular, after.handle)) {
                    if (!socialConnected) {
                        io.github.jurybu.catlink.social.SocialManager.reconnectIfConfiguredAsync(
                            this,
                            store.loadConnectionConfig(),
                            "app_foreground",
                        )
                    }
                    if (!lanWsConnected && !cloud5gConnected) {
                        lastReconnectInitiatedAtMs = System.currentTimeMillis()
                        resetLanFailureTracking()
                        backoffMs = CatLinkNativeHelpers.RECONNECT_BACKOFF_MIN_MS
                        activeEndpointIndex = 0
                        cloud5gTransport?.forceReconnect("app_foreground")
                        reconnectSoon(120L)
                    } else if (cloud5gConnected && !lanWsConnected) {
                        cloud5gTransport?.probeEmptyCloudIfForegroundEligible()
                    }
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun isTunnelInterface(ifName: String?): Boolean {
        val lower = ifName?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return lower.startsWith("tun") || lower.startsWith("utun") || lower.startsWith("ppp") || lower.startsWith("wg")
    }

    private fun extractIpv4Strings(lp: LinkProperties?): List<String> {
        if (lp == null || isTunnelInterface(lp.interfaceName)) return emptyList()
        return lp.linkAddresses
            .mapNotNull { it.address as? Inet4Address }
            .filter { !it.isLoopbackAddress && !it.isLinkLocalAddress }
            .mapNotNull { it.hostAddress?.trim()?.takeIf { s -> s.isNotEmpty() } }
            .distinct()
    }

    private fun extractPhysicalWifiIpv4s(
        cm: ConnectivityManager,
        network: Network?,
        caps: NetworkCapabilities?,
    ): List<String> {
        val hasWifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        val hasVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
        if (!hasWifi && !hasVpn) return emptyList()
        // If active default network is a VPN tunnel, never feed its TUN virtual IP (e.g. 10.x/198.18.x)
        // into subnet comparison; inspect the underlying non-VPN Wi-Fi network instead.
        if (hasVpn) {
            return try {
                @Suppress("DEPRECATION")
                val underlying = cm.allNetworks.firstOrNull { net ->
                    val nc = try { cm.getNetworkCapabilities(net) } catch (_: Throwable) { null }
                    nc != null &&
                        nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                        !nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                }
                if (underlying != null) extractIpv4Strings(cm.getLinkProperties(underlying)) else emptyList()
            } catch (_: Throwable) {
                emptyList()
            }
        }
        if (network == null) return emptyList()
        return try {
            extractIpv4Strings(cm.getLinkProperties(network))
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun resetLanFailureTracking() {
        synchronized(netStateLock) {
            netSnapshot = netSnapshot.copy(lanFailedCount = 0, lanAllFailedHandle = 0L)
        }
    }

    private fun recordLanEndpointFailure(totalHttpEndpoints: Int) {
        synchronized(netStateLock) {
            val cur = netSnapshot
            if (cur.hasWifi && totalHttpEndpoints > 0 && cur.handle != 0L) {
                val nextCount = cur.lanFailedCount + 1
                val nextAllFailed = if (nextCount >= totalHttpEndpoints) cur.handle else cur.lanAllFailedHandle
                netSnapshot = cur.copy(lanFailedCount = nextCount, lanAllFailedHandle = nextAllFailed)
            }
        }
    }

    private fun updateNetworkSnapshot(
        handle: Long,
        hasWifi: Boolean,
        hasCellular: Boolean,
        hasVpn: Boolean,
        wifiIpv4s: List<String>,
        resetFailures: Boolean,
    ): Pair<NetworkSnapshot, NetworkSnapshot> {
        synchronized(netStateLock) {
            val prev = netSnapshot
            val handleChanged = prev.handle != handle
            val wifiFlipped = prev.hasWifi != hasWifi
            val clearFail = resetFailures || handleChanged || wifiFlipped
            val next = NetworkSnapshot(
                handle = handle,
                hasWifi = hasWifi,
                hasCellular = hasCellular,
                hasVpn = hasVpn,
                wifiIpv4s = wifiIpv4s,
                lanFailedCount = if (clearFail) 0 else prev.lanFailedCount,
                lanAllFailedHandle = if (clearFail) 0L else prev.lanAllFailedHandle,
                lanEverConnectedHandle = if (clearFail) 0L else prev.lanEverConnectedHandle,
            )
            netSnapshot = next
            hasWifiTransport = next.hasWifi
            hasCellularTransport = next.hasCellular
            return prev to next
        }
    }

    private fun isLanLikelyUnreachableOnCurrentWifi(cfg: ConnectionConfig, snap: NetworkSnapshot = netSnapshot): Boolean {
        if (!snap.hasWifi || lanWsConnected) return false
        val httpUrls = cfg.httpEndpoints().map { it.url }
        if (httpUrls.isEmpty()) return false
        if (snap.handle != 0L && snap.lanEverConnectedHandle == snap.handle) {
            return false
        }
        if (snap.handle != 0L && snap.lanAllFailedHandle == snap.handle) {
            return true
        }
        return CatLinkNativeHelpers.isForeignWifiSubnet(snap.wifiIpv4s, httpUrls)
    }

    private fun probeInitialNetworkState() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val active = cm.activeNetwork
            val caps = if (active != null) cm.getNetworkCapabilities(active) else null
            val nextHandle = active?.networkHandle ?: 0L
            val nextWifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            val nextCell = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
            val nextVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            val nextWifiIps = extractPhysicalWifiIpv4s(cm, active, caps)
            val (_, next) = updateNetworkSnapshot(
                handle = nextHandle,
                hasWifi = nextWifi,
                hasCellular = nextCell,
                hasVpn = nextVpn,
                wifiIpv4s = nextWifiIps,
                resetFailures = false,
            )
            CatLinkDiagLogger.log(
                "INFO",
                "NetMon",
                "Network probe: handle=${next.handle} wifi=${next.hasWifi} cell=${next.hasCellular} vpn=${next.hasVpn} wifiIps=${next.wifiIpv4s.size}"
            )
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "NetMon", "Network probe failed: ${t.javaClass.simpleName}: ${t.message}")
        }
    }

    private fun registerNetworkMonitor() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val handle = network.networkHandle
                    val caps = try {
                        cm.getNetworkCapabilities(network)
                    } catch (_: Throwable) {
                        null
                    }
                    val cur = netSnapshot
                    val nextWifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ?: cur.hasWifi
                    val nextCell = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ?: cur.hasCellular
                    val nextVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ?: cur.hasVpn
                    val nextIps = extractPhysicalWifiIpv4s(cm, network, caps)
                    val (prev, next) = updateNetworkSnapshot(
                        handle = handle,
                        hasWifi = nextWifi,
                        hasCellular = nextCell,
                        hasVpn = nextVpn,
                        wifiIpv4s = nextIps,
                        resetFailures = false,
                    )
                    val wifiFlipped = caps != null && next.hasWifi != prev.hasWifi
                    val handleChanged = prev.handle != next.handle
                    CatLinkDiagLogger.log(
                        "INFO",
                        "NetMon",
                        "onAvailable handle=${next.handle} prev=${prev.handle} wifi=${next.hasWifi} cell=${next.hasCellular} vpn=${next.hasVpn} wifiIps=${next.wifiIpv4s.size}"
                    )
                    if (handleChanged || wifiFlipped || (!lanWsConnected && !cloud5gConnected)) {
                        handleNetworkTransition("net_available")
                    }
                }

                override fun onLost(network: Network) {
                    val lostHandle = network.networkHandle
                    val currentActive = try {
                        cm.activeNetwork
                    } catch (_: Throwable) {
                        null
                    }
                    val currentCaps = try {
                        if (currentActive != null) cm.getNetworkCapabilities(currentActive) else null
                    } catch (_: Throwable) {
                        null
                    }
                    val newHandle = currentActive?.networkHandle ?: 0L
                    val nextWifi = currentCaps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
                    val nextCell = currentCaps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
                    val nextVpn = currentCaps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
                    val nextIps = extractPhysicalWifiIpv4s(cm, currentActive, currentCaps)
                    val (prev, next) = updateNetworkSnapshot(
                        handle = newHandle,
                        hasWifi = nextWifi,
                        hasCellular = nextCell,
                        hasVpn = nextVpn,
                        wifiIpv4s = nextIps,
                        resetFailures = false,
                    )
                    if (CatLinkNativeHelpers.shouldIgnoreStaleNetworkLost(lostHandle, next.handle, prev.handle)) {
                        CatLinkDiagLogger.log(
                            "INFO",
                            "NetMon",
                            "onLost ignored stale network lost=$lostHandle activeNow=${next.handle} wifi=${next.hasWifi} cell=${next.hasCellular}"
                        )
                        return
                    }
                    CatLinkDiagLogger.log(
                        "WARN",
                        "NetMon",
                        "onLost lost=$lostHandle activeNow=${next.handle} wifi=${next.hasWifi} cell=${next.hasCellular}"
                    )
                    handleNetworkTransition("net_lost")
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    val handle = network.networkHandle
                    val newWifi = networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    val newCell = networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                    val newVpn = networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                    val prevSnap = netSnapshot
                    val handleChanged = prevSnap.handle != handle
                    val wifiFlipped = newWifi != prevSnap.hasWifi
                    val vpnFlipped = newVpn != prevSnap.hasVpn
                    val nextIps = if (handleChanged || wifiFlipped || vpnFlipped || prevSnap.wifiIpv4s.isEmpty()) {
                        extractPhysicalWifiIpv4s(cm, network, networkCapabilities)
                    } else {
                        prevSnap.wifiIpv4s
                    }
                    val (prev, next) = updateNetworkSnapshot(
                        handle = handle,
                        hasWifi = newWifi,
                        hasCellular = newCell,
                        hasVpn = newVpn,
                        wifiIpv4s = nextIps,
                        resetFailures = false,
                    )
                    if (handleChanged || wifiFlipped) {
                        CatLinkDiagLogger.log(
                            "INFO",
                            "NetMon",
                            "onCapabilitiesChanged handle=${next.handle} wifi=${prev.hasWifi}->${next.hasWifi} cell=${prev.hasCellular}->${next.hasCellular} vpn=${next.hasVpn} wifiIps=${next.wifiIpv4s.size}"
                        )
                        handleNetworkTransition(if (wifiFlipped) "wifi_changed_${next.hasWifi}" else "net_handle_changed")
                    } else if (next.hasCellular != prev.hasCellular) {
                        CatLinkDiagLogger.log(
                            "INFO",
                            "NetMon",
                            "onCapabilitiesChanged cell=${prev.hasCellular}->${next.hasCellular} wifi=${next.hasWifi}"
                        )
                    }
                }

                override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                    val handle = network.networkHandle
                    val cur = netSnapshot
                    if (handle != cur.handle || !cur.hasWifi) return
                    val nextIps = if (cur.hasVpn) {
                        val caps = try { cm.getNetworkCapabilities(network) } catch (_: Throwable) { null }
                        extractPhysicalWifiIpv4s(cm, network, caps)
                    } else {
                        extractIpv4Strings(linkProperties)
                    }
                    if (nextIps != cur.wifiIpv4s) {
                        synchronized(netStateLock) {
                            val latest = netSnapshot
                            if (latest.handle == handle) {
                                // Clear stale LAN failure lock if DHCP later supplies a fresh Wi-Fi IP
                                netSnapshot = latest.copy(
                                    wifiIpv4s = nextIps,
                                    lanFailedCount = 0,
                                    lanAllFailedHandle = 0L,
                                )
                            }
                        }
                    }
                }
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "NetMon", "registerDefaultNetworkCallback failed: ${t.javaClass.simpleName}: ${t.message}")
        }
    }

    private fun unregisterNetworkMonitor() {
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "NetMon", "unregisterNetworkCallback failed: ${t.javaClass.simpleName}")
        }
    }

    private fun handleNetworkTransition(reason: String) {
        mainHandler.post {
            if (isDestroyedFlag) return@post
            val now = System.currentTimeMillis()
            val key = "$hasWifiTransport|$hasCellularTransport|$activeNetworkHandle"
            if (reason != "net_lost" && key == lastTransitionKey && now - lastTransitionAtMs < 350L) {
                return@post
            }
            lastTransitionKey = key
            lastTransitionAtMs = now
            lastNetworkTransitionAtMs = now
            lastReconnectInitiatedAtMs = now
            mainHandler.removeCallbacks(pauseCloud5gRunnable)
            CatLinkDiagLogger.log(
                "INFO",
                "NetMon",
                "handleNetworkTransition reason=$reason wifi=$hasWifiTransport cell=$hasCellularTransport handle=$activeNetworkHandle"
            )
            if (CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
                mainHandler.removeCallbacks(connectRunnable)
                closeActiveWs()
                stopCloud5g()
                io.github.jurybu.catlink.social.SocialManager.pauseForNoNetworkAsync()
                socialConnected = false
                clearClientCache()
                lastOfflineReason = "当前无网络连接，恢复后自动重连"
                syncStatusSnapshot(lastOfflineReason)
                updateServiceStatus(lastOfflineReason)
                dispatchEventToUi(buildNativeStatusEventJson(reasonOverride = "no_network"))
                CatLinkDiagLogger.log("INFO", "NetMon", "Completely offline; paused reconnect loops until onAvailable")
                return@post
            }
            cloud5gConnected = false
            cloud5gTransport?.forceReconnect(reason)
            io.github.jurybu.catlink.social.SocialManager.reconnectIfConfiguredAsync(
                this,
                store.loadConnectionConfig(),
                reason,
            )
            closeActiveWs()
            clearClientCache()
            backoffMs = 1000L
            lastOfflineReason = "网络切换，正在重连..."
            syncStatusSnapshot(lastOfflineReason)
            updateServiceStatus(lastOfflineReason)
            dispatchEventToUi(buildNativeStatusEventJson())
            if (hasWifiTransport) {
                activeEndpointIndex = 0
                reconnectSoon(250L)
            } else {
                reconnectSoon(250L)
            }
        }
    }

    private fun resolveBridgeEndpoint(): RelayEndpoint? {
        val cfg = store.loadConnectionConfig()
        val snap = netSnapshot
        val httpList = cfg.httpEndpoints()
        val cloudList = cfg.cloudRpcEndpoints()
        return when (
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = snap.hasWifi,
                hasCellularTransport = snap.hasCellular,
                lanWsConnected = lanWsConnected,
                cloud5gConnected = cloud5gConnected,
                hasHttpEndpoints = httpList.isNotEmpty(),
                hasCloudRpcEndpoints = cloudList.isNotEmpty(),
                lanLikelyUnreachable = isLanLikelyUnreachableOnCurrentWifi(cfg, snap),
            )
        ) {
            CatLinkNativeHelpers.TransportRouteDecision.CLOUD_5G -> cloudList.firstOrNull()
            CatLinkNativeHelpers.TransportRouteDecision.LAN_HTTP -> currentHttpEndpoint() ?: currentEndpoint()
            CatLinkNativeHelpers.TransportRouteDecision.NONE -> null
        }
    }

    private fun cleanupOrphanedTempFilesAsync(cutoffMs: Long) {
        val dir = applicationContext.cacheDir
        Thread({
            try {
                val files = dir.listFiles()
                if (files != null) {
                    for (file in files) {
                        if (file.isFile &&
                            file.name.startsWith("catlink_") &&
                            file.name.endsWith(".tmp") &&
                            file.lastModified() <= cutoffMs
                        ) {
                            try {
                                file.delete()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }, "catlink-tmp-cleanup").apply {
            isDaemon = true
        }.start()
    }

    private fun currentEndpoint(): RelayEndpoint? {
        val cfg = store.loadConnectionConfig()
        if (cfg.endpoints.isEmpty()) return null
        val idx = activeEndpointIndex % cfg.endpoints.size
        return cfg.endpoints[idx]
    }

    private fun orderedHttpEndpoints(cfg: ConnectionConfig = store.loadConnectionConfig()): List<RelayEndpoint> {
        return CatLinkNativeHelpers.prioritizePreferredEndpoint(
            endpoints = cfg.httpEndpoints(),
            preferredUrl = lastGoodLanUrl,
            urlSelector = { it.url },
        )
    }

    private fun currentHttpEndpoint(): RelayEndpoint? {
        val list = orderedHttpEndpoints()
        if (list.isEmpty()) return null
        return list[activeEndpointIndex % list.size]
    }

    private fun stopCloud5g() {
        val old: CloudRelay5gTransport?
        synchronized(cloud5gLock) {
            old = cloud5gTransport
            cloud5gTransport = null
            cloud5gConnected = false
        }
        try {
            old?.markPresenceNonAuthoritative()
        } catch (_: Exception) {
        }
        try {
            old?.stop()
        } catch (_: Exception) {
        }
    }

    private fun clearClientCache() {
        val old = ArrayList<OkHttpClient>()
        val keys = clientCache.keys.toList()
        for (k in keys) {
            clientCache.remove(k)?.let { old.add(it) }
        }
        if (old.isEmpty()) return
        Thread({
            for (client in old) {
                try {
                    client.dispatcher.cancelAll()
                    client.connectionPool.evictAll()
                } catch (_: Exception) {
                }
            }
        }, "catlink-okhttp-cleanup").apply {
            isDaemon = true
        }.start()
    }

    private fun getOrCreateClient(ep: RelayEndpoint): OkHttpClient {
        val key = "${ep.url}|${ep.sni}|${ep.certSha256}"
        return clientCache.computeIfAbsent(key) { PinnedTlsClientFactory.buildClient(ep) }
    }

    private fun ensureChannels() {
        try {
            ensureNotificationChannels(this)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "PushSvc", "ensureChannels failed: ${t.javaClass.simpleName}: ${t.message}")
        }
    }

    private fun buildServiceNotification(statusText: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            100,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = Intent(this, RelayPushService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
            this,
            101,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_notif_catlink)
            .setContentTitle("猫猫连线 CatLink")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(pi)
            .addAction(0, "断开退出", stopPi)
            .build()
    }

    private fun startAsForeground(statusText: String) {
        try {
            val notif = buildServiceNotification(statusText)
            val fgsType = if (CatLinkNativeHelpers.shouldUseRemoteMessagingFgsType(Build.VERSION.SDK_INT)) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            } else {
                0
            }
            ServiceCompat.startForeground(this, NOTIF_ID_SERVICE, notif, fgsType)
            lastPostedServiceStatusText = statusText.trim()
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("ERROR", "PushSvc", "startAsForeground failed: ${t.javaClass.simpleName}: ${t.message}")
            shutdownGracefully("fgs_start_failed")
        }
    }

    private fun formatCompactBytes(bytes: Long): String {
        val b = bytes.coerceAtLeast(0L)
        return when {
            b >= 1024L * 1024L * 1024L -> String.format(Locale.ROOT, "%.2f GB", b / (1024.0 * 1024.0 * 1024.0))
            b >= 1024L * 1024L -> String.format(Locale.ROOT, "%.1f MB", b / (1024.0 * 1024.0))
            b >= 1024L -> String.format(Locale.ROOT, "%.0f KB", b / 1024.0)
            else -> "$b B"
        }
    }

    private fun updateBackgroundUploadNotification(snapshot: io.github.jurybu.catlink.files.NativeBackgroundUploadManager.NotificationSnapshot) {
        synchronized(transferNotifLock) {
            updateBackgroundUploadNotificationLocked(snapshot)
        }
    }

    private fun updateBackgroundUploadNotificationLocked(snapshot: io.github.jurybu.catlink.files.NativeBackgroundUploadManager.NotificationSnapshot) {
        if (isDestroyedFlag) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (snapshot.activeCount <= 0 || (backgroundUploadManager?.activeTaskCount() ?: 0) <= 0) {
            lastUploadNotifKey = ""
            lastUploadNotifAtMs = 0L
            pendingUploadNotifSnapshot = null
            uploadNotifFlushScheduled = false
            uploadNotifFlushDueAtMs = 0L
            mainHandler.removeCallbacks(uploadNotifFlushRunnable)
            try {
                nm.cancel(NOTIF_ID_UPLOAD)
            } catch (_: Throwable) {
            }
            return
        }

        val nowMs = System.currentTimeMillis()
        val key = "${snapshot.activeCount}|${snapshot.primaryTaskId}|${snapshot.primaryFileName}|${snapshot.transport}|${snapshot.phase}|${snapshot.percent}|${snapshot.confirmedParts}"
        val phaseChanged = !lastUploadNotifKey.startsWith("${snapshot.activeCount}|${snapshot.primaryTaskId}|${snapshot.primaryFileName}|${snapshot.transport}|${snapshot.phase}|")
        val elapsedMs = nowMs - lastUploadNotifAtMs
        val throttleMs = when {
            phaseChanged || (snapshot.percent >= 99 && key != lastUploadNotifKey) -> 0L
            key == lastUploadNotifKey -> 1_000L
            else -> 350L
        }
        if (throttleMs > 0L && elapsedMs in 0L until throttleMs) {
            pendingUploadNotifSnapshot = snapshot
            val delayMs = (throttleMs - elapsedMs).coerceAtLeast(50L)
            val desiredDueAt = nowMs + delayMs
            if (!uploadNotifFlushScheduled || desiredDueAt + 20L < uploadNotifFlushDueAtMs) {
                mainHandler.removeCallbacks(uploadNotifFlushRunnable)
                uploadNotifFlushScheduled = true
                uploadNotifFlushDueAtMs = desiredDueAt
                mainHandler.postDelayed(uploadNotifFlushRunnable, delayMs)
            }
            return
        }
        pendingUploadNotifSnapshot = null
        uploadNotifFlushScheduled = false
        uploadNotifFlushDueAtMs = 0L
        mainHandler.removeCallbacks(uploadNotifFlushRunnable)
        lastUploadNotifAtMs = nowMs
        lastUploadNotifKey = key

        try {
            val openIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                if (snapshot.primaryEntityId.isNotBlank()) {
                    putExtra(EXTRA_TARGET_ENTITY, snapshot.primaryEntityId)
                }
            }
            val openPi = PendingIntent.getActivity(
                this,
                102,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val cancelIntent = Intent(this, RelayPushService::class.java).apply {
                action = ACTION_CANCEL_BG_UPLOAD
                if (snapshot.activeCount == 1 && snapshot.primaryTaskId.isNotBlank()) {
                    putExtra(EXTRA_BG_UPLOAD_TASK_ID, snapshot.primaryTaskId)
                }
            }
            val cancelPi = PendingIntent.getService(
                this,
                103,
                cancelIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val title = when {
                snapshot.phase == "dispatching" -> "正在发送消息至 ${snapshot.primaryTargetTitle}"
                snapshot.phase == "completing" -> "正在合并校验 · ${snapshot.primaryFileName}"
                snapshot.activeCount > 1 -> "正在后台上传 ${snapshot.activeCount} 项任务（${snapshot.percent}%）"
                else -> "正在后台上传（${snapshot.percent}%）"
            }
            val transportTag = if (snapshot.totalParts <= 1) {
                if (snapshot.transport == "lan") "局域网直传" else "5G 上传"
            } else {
                if (snapshot.transport == "lan") "局域网秒传" else "5G 分片"
            }
            val speedText = if (snapshot.speedBps > 0L) " · ${formatCompactBytes(snapshot.speedBps)}/s" else ""
            val partsText = if (snapshot.totalParts > 1) " · ${snapshot.confirmedParts}/${snapshot.totalParts} 片" else ""
            val contentText = when (snapshot.phase) {
                "dispatching" -> "${snapshot.primaryFileName} 上传完毕，正在正式投递..."
                "completing" -> "${snapshot.primaryFileName}（${formatCompactBytes(snapshot.totalBytes)}）"
                else -> "${snapshot.primaryFileName} · ${formatCompactBytes(snapshot.uploadedBytes)}/${formatCompactBytes(snapshot.totalBytes)}$partsText$speedText · $transportTag"
            }
            val indeterminate = snapshot.phase == "init" || snapshot.phase == "completing" || snapshot.phase == "dispatching"
            val cancelLabel = if (snapshot.activeCount > 1) "取消全部" else "取消上传"

            if (isDestroyedFlag || (backgroundUploadManager?.activeTaskCount() ?: 0) <= 0) {
                nm.cancel(NOTIF_ID_UPLOAD)
                return
            }
            val notif = NotificationCompat.Builder(this, CHANNEL_SERVICE)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(title)
                .setContentText(contentText)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setProgress(100, snapshot.percent.coerceIn(0, 100), indeterminate)
                .setContentIntent(openPi)
                .addAction(0, cancelLabel, cancelPi)
                .build()
            nm.notify(NOTIF_ID_UPLOAD, notif)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "PushSvc", "updateBackgroundUploadNotification failed: ${t.javaClass.simpleName}")
        }
    }

    private fun handleBackgroundUploadTerminal(notice: io.github.jurybu.catlink.files.NativeBackgroundUploadManager.TerminalNotice) {
        if (isDestroyedFlag) return
        if (!isAppForeground && (notice.status == io.github.jurybu.catlink.files.NativeBackgroundUploadManager.STATUS_DELIVERED ||
                notice.status == io.github.jurybu.catlink.files.NativeBackgroundUploadManager.STATUS_FAILED)
        ) {
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                if (nm != null) {
                    val isDelivered = notice.status == io.github.jurybu.catlink.files.NativeBackgroundUploadManager.STATUS_DELIVERED
                    val openIntent = Intent(this, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                        if (notice.targetEntityId.isNotBlank()) {
                            putExtra(EXTRA_TARGET_ENTITY, notice.targetEntityId)
                        }
                    }
                    val openPi = PendingIntent.getActivity(
                        this,
                        if (isDelivered) 104 else 108,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    val fileSummary = if (notice.fileCount > 1) {
                        "${notice.primaryFileName} 等 ${notice.fileCount} 项"
                    } else {
                        notice.primaryFileName
                    }
                    val title = if (isDelivered) "后台上传已完成" else "后台上传已暂停"
                    val body = if (isDelivered) {
                        "$fileSummary 已送达「${notice.targetTitle}」"
                    } else {
                        "$fileSummary 暂未发出，打开猫猫连线可断点续传"
                    }
                    val doneNotif = NotificationCompat.Builder(this, CHANNEL_SERVICE)
                        .setSmallIcon(R.drawable.ic_notif_catlink)
                        .setContentTitle(title)
                        .setContentText(body)
                        .setAutoCancel(true)
                        .setOnlyAlertOnce(true)
                        .setSilent(true)
                        .setContentIntent(openPi)
                        .build()
                    nm.notify(if (isDelivered) NOTIF_ID_UPLOAD_DONE else NOTIF_ID_UPLOAD_FAIL, doneNotif)
                }
            } catch (_: Throwable) {
            }
        }
        if (notice.remainingActiveCount <= 0) {
            maybeCompleteDeferredShutdown()
        }
    }

    private fun updateBackgroundDownloadNotification(
        @Suppress("UNUSED_PARAMETER") snapshot: io.github.jurybu.catlink.files.CatLinkAttachmentManager.DownloadNotificationSnapshot,
    ) {
        synchronized(transferNotifLock) {
            updateBackgroundDownloadNotificationLocked()
        }
    }

    /**
     * Always reads the latest authoritative eligible-download snapshot under [transferNotifLock]
     * (strict lock order: transferNotifLock -> activeDownloadsLock) so cross-thread out-of-order
     * progress callbacks, completion gaps, and delayed trailing flushes can never resurrect a
     * cancelled foreground notification, regress progress, or cancel a newly started task.
     */
    private fun updateBackgroundDownloadNotificationLocked() {
        if (isDestroyedFlag) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val snapshot = io.github.jurybu.catlink.files.CatLinkAttachmentManager.buildCurrentDownloadNotificationSnapshot()
        if (snapshot.activeCount <= 0) {
            lastDownloadNotifKey = ""
            lastDownloadNotifAtMs = 0L
            lastDownloadNotifIndeterminate = null
            downloadNotifFlushScheduled = false
            downloadNotifFlushDueAtMs = 0L
            mainHandler.removeCallbacks(downloadNotifFlushRunnable)
            try {
                nm.cancel(NOTIF_ID_DOWNLOAD)
            } catch (_: Throwable) {
            }
            return
        }

        val formatted = io.github.jurybu.catlink.files.AttachmentFileHelpers.formatBackgroundDownloadNotification(
            activeCount = snapshot.activeCount,
            primaryFileName = snapshot.primaryFileName,
            percent = snapshot.percent,
            downloadedBytes = snapshot.downloadedBytes,
            totalBytes = snapshot.totalBytes,
            speedBps = snapshot.speedBps,
            message = snapshot.message,
        )
        val nowMs = System.currentTimeMillis()
        val key = io.github.jurybu.catlink.files.AttachmentFileHelpers.computeDownloadNotificationKey(
            activeCount = snapshot.activeCount,
            primaryBucketId = snapshot.primaryBucketId,
            primaryFileName = snapshot.primaryFileName,
            progressPercent = formatted.progressPercent,
            indeterminate = formatted.indeterminate,
            message = snapshot.message,
        )
        val taskChanged = !lastDownloadNotifKey.startsWith("${snapshot.activeCount}|${snapshot.primaryBucketId}|${snapshot.primaryFileName}|")
        val indeterminateChanged = lastDownloadNotifIndeterminate != null && lastDownloadNotifIndeterminate != formatted.indeterminate
        val elapsedMs = nowMs - lastDownloadNotifAtMs
        val throttleMs = when {
            taskChanged || indeterminateChanged || (formatted.progressPercent >= 99 && key != lastDownloadNotifKey) -> 0L
            key == lastDownloadNotifKey -> 1_000L
            else -> 350L
        }
        if (throttleMs > 0L && elapsedMs in 0L until throttleMs) {
            val delayMs = (throttleMs - elapsedMs).coerceAtLeast(50L)
            val desiredDueAt = nowMs + delayMs
            if (!downloadNotifFlushScheduled || desiredDueAt + 20L < downloadNotifFlushDueAtMs) {
                mainHandler.removeCallbacks(downloadNotifFlushRunnable)
                downloadNotifFlushScheduled = true
                downloadNotifFlushDueAtMs = desiredDueAt
                mainHandler.postDelayed(downloadNotifFlushRunnable, delayMs)
            }
            return
        }
        downloadNotifFlushScheduled = false
        downloadNotifFlushDueAtMs = 0L
        mainHandler.removeCallbacks(downloadNotifFlushRunnable)
        lastDownloadNotifAtMs = nowMs
        lastDownloadNotifKey = key
        lastDownloadNotifIndeterminate = formatted.indeterminate

        try {
            val openIntent = io.github.jurybu.catlink.files.AttachmentViewerActivity.createLaunchIntent(
                context = this,
                rawUrl = snapshot.primaryRawUrl,
                fileName = snapshot.primaryFileName,
                mimeType = snapshot.primaryMimeType,
                expectedBytes = snapshot.primaryExpectedBytes,
            ).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val openPi = PendingIntent.getActivity(
                this,
                105,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val cancelIntent = Intent(this, RelayPushService::class.java).apply {
                action = ACTION_CANCEL_BG_DOWNLOAD
                if (snapshot.activeCount == 1 && snapshot.primaryBucketId.isNotBlank()) {
                    putExtra(EXTRA_BG_DOWNLOAD_BUCKET_ID, snapshot.primaryBucketId)
                }
            }
            val cancelPi = PendingIntent.getService(
                this,
                106,
                cancelIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val cancelLabel = if (snapshot.activeCount > 1) "取消全部" else "取消下载"

            if (isDestroyedFlag || io.github.jurybu.catlink.files.CatLinkAttachmentManager.buildCurrentDownloadNotificationSnapshot().activeCount <= 0) {
                nm.cancel(NOTIF_ID_DOWNLOAD)
                return
            }
            val notif = NotificationCompat.Builder(this, CHANNEL_SERVICE)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(formatted.title)
                .setContentText(formatted.contentText)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setProgress(100, formatted.progressPercent, formatted.indeterminate)
                .setContentIntent(openPi)
                .addAction(0, cancelLabel, cancelPi)
                .build()
            nm.notify(NOTIF_ID_DOWNLOAD, notif)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "PushSvc", "updateBackgroundDownloadNotification failed: ${t.javaClass.simpleName}")
        }
    }

    private fun handleBackgroundDownloadTerminal(
        notice: io.github.jurybu.catlink.files.CatLinkAttachmentManager.DownloadTerminalNotice,
    ) {
        if (isDestroyedFlag) return
        val anyUiForeground = isAppForeground || io.github.jurybu.catlink.files.CatLinkAttachmentManager.hasForegroundViewer()
        if (!notice.cancelled && (notice.backgrounded || !anyUiForeground)) {
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                if (nm != null) {
                    val openIntent = io.github.jurybu.catlink.files.AttachmentViewerActivity.createLaunchIntent(
                        context = this,
                        rawUrl = notice.rawUrl,
                        fileName = notice.fileName,
                        mimeType = notice.mimeType,
                        expectedBytes = notice.totalBytes,
                    ).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                    }
                    val openPi = PendingIntent.getActivity(
                        this,
                        107,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    val title = if (notice.success) "文件已下载完成" else "后台下载失败"
                    val body = if (notice.success) {
                        "${notice.fileName}（${formatCompactBytes(notice.totalBytes)}）已就绪，点击查看"
                    } else {
                        "${notice.fileName}：${notice.errorMessage ?: "请点击重试"}"
                    }
                    val doneNotif = NotificationCompat.Builder(this, CHANNEL_SERVICE)
                        .setSmallIcon(R.drawable.ic_notif_catlink)
                        .setContentTitle(title)
                        .setContentText(body)
                        .setAutoCancel(true)
                        .setOnlyAlertOnce(true)
                        .setSilent(true)
                        .setContentIntent(openPi)
                        .build()
                    nm.notify(NOTIF_ID_DOWNLOAD_DONE, doneNotif)
                }
            } catch (_: Throwable) {
            }
        }
        if (notice.remainingActiveCount <= 0) {
            maybeCompleteDeferredShutdown()
        }
    }

    private fun updateServiceStatus(statusText: String) {
        if (!CatLinkNativeHelpers.shouldPostServiceStatusUpdate(lastPostedServiceStatusText, statusText)) {
            return
        }
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID_SERVICE, buildServiceNotification(statusText))
            lastPostedServiceStatusText = statusText.trim()
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "PushSvc", "updateServiceStatus failed: ${t.javaClass.simpleName}: ${t.message}")
        }
    }

    private fun syncStatusSnapshot(fallbackOfflineText: String? = null) {
        if (!fallbackOfflineText.isNullOrBlank()) {
            lastOfflineReason = fallbackOfflineText
        }
        val lanOk = lanWsConnected
        val c5gOk = cloud5gConnected
        val socOk = socialConnected
        val hasOwnerTransport = if (::store.isInitialized) {
            val cfg = store.loadConnectionConfig()
            cfg.endpoints.isNotEmpty() && cfg.authToken.isNotBlank()
        } else {
            false
        }
        snapshotLanConnected = lanOk
        snapshotCloud5gConnected = c5gOk
        snapshotSocialConnected = socOk
        when {
            lanOk -> {
                snapshotConnected = true
                snapshotMode = "lan"
                snapshotLabel = lastLanLabel.ifBlank { "局域网直连" }
            }
            c5gOk -> {
                snapshotConnected = true
                snapshotMode = "cloud_5g"
                snapshotLabel = lastCloud5gLabel.ifBlank { "云阵列 5G 加密直连" }
            }
            socOk && !hasOwnerTransport -> {
                snapshotConnected = true
                snapshotMode = "social"
                snapshotLabel = lastSocialLabel.ifBlank { "社交加密直连" }
            }
            socOk && hasOwnerTransport -> {
                snapshotConnected = false
                snapshotMode = "social_only"
                val cleanHint = lastOfflineReason.trim()
                val showCloudSwitchHint = cleanHint.isNotEmpty() &&
                    (cleanHint.contains("云节点") || cleanHint.contains("切换") || cleanHint.contains("探测"))
                snapshotLabel = if (showCloudSwitchHint) {
                    cleanHint
                } else {
                    "${lastSocialLabel.ifBlank { "社交加密直连" }} · 电脑重连中"
                }
            }
            else -> {
                snapshotConnected = false
                snapshotMode = "offline"
                snapshotLabel = lastOfflineReason.ifBlank { "正在重连..." }
            }
        }
    }

    private fun handleSocialConnectionChanged(@Suppress("UNUSED_PARAMETER") ignoredConnectedNodeIds: List<String>) {
        if (isDestroyedFlag) return
        mainHandler.post {
            if (isDestroyedFlag) return@post
            val connectedNodeIds = io.github.jurybu.catlink.social.SocialManager.connectedNodeIds()
            val prevConnected = snapshotConnected
            val prevMode = snapshotMode
            val prevLabel = snapshotLabel
            val prevSocialConnected = socialConnected
            val prevSocialLabel = lastSocialLabel
            val isOk = connectedNodeIds.isNotEmpty()
            socialConnected = isOk
            if (isOk) {
                lastSocialLabel = if (connectedNodeIds.size > 1) {
                    "社交加密直连（${connectedNodeIds.size}节点）"
                } else {
                    "社交加密直连"
                }
            }
            val cfg = store.loadConnectionConfig()
            val hasOwnerTransport = cfg.endpoints.isNotEmpty() && cfg.authToken.isNotBlank()
            val netOffline = CatLinkNativeHelpers.isNetworkCompletelyOffline(
                hasWifiTransport,
                hasCellularTransport,
                activeNetworkHandle,
            )
            val offlineFallback = when {
                isOk || hasOwnerTransport -> null
                netOffline -> "当前无网络连接，恢复后自动重连"
                else -> "社交云节点重连中..."
            }
            syncStatusSnapshot(offlineFallback)
            if (!lanWsConnected && !cloud5gConnected) {
                if (!hasOwnerTransport) {
                    updateServiceStatus(if (isOk) "已连线 · $lastSocialLabel" else (offlineFallback ?: "社交云节点重连中..."))
                } else if (isOk) {
                    updateServiceStatus("已连线 · $lastSocialLabel（电脑重连中）")
                }
            }
            val statusChanged = prevConnected != snapshotConnected ||
                prevMode != snapshotMode ||
                prevLabel != snapshotLabel ||
                prevSocialConnected != socialConnected ||
                prevSocialLabel != lastSocialLabel
            if (statusChanged) {
                dispatchEventToUi(buildNativeStatusEventJson())
            }
        }
    }

    private fun closeActiveWs() {
        lanWsConnected = false
        lastLanMachineId = null
        try {
            activeWs?.close(1000, "reloading")
        } catch (_: Exception) {
        }
        activeWs = null
    }

    private fun reconnectSoon(delayMs: Long) {
        if (isDestroyedFlag) return
        mainHandler.removeCallbacks(connectRunnable)
        mainHandler.postDelayed(connectRunnable, delayMs)
    }

    private val connectRunnable = Runnable { connectWebSocket() }

    private val pauseCloud5gRunnable = Runnable {
        if (isDestroyedFlag) return@Runnable
        if (CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport, lanWsConnected) && cloud5gTransport != null) {
            CatLinkDiagLogger.log("INFO", "PushSvc", "LAN WS stable on Wi-Fi; pausing redundant 5G tunnel to save battery")
            stopCloud5g()
            syncStatusSnapshot()
            dispatchEventToUi(buildNativeStatusEventJson())
        }
    }

    private fun hasCloud5gConfigured(cfg: ConnectionConfig): Boolean {
        val cloudNodes = cfg.cloudRpcEndpoints()
        return cloudNodes.isNotEmpty() &&
            (cfg.clusterSecret.isNotBlank() || io.github.jurybu.catlink.social.LogicalArrayManager.hasTenantV35gCredentials(this, cfg))
    }

    private fun wakeCloud5gForFailover() {
        if (isDestroyedFlag) return
        val cfg = store.loadConnectionConfig()
        if (!hasCloud5gConfigured(cfg)) return
        mainHandler.removeCallbacks(pauseCloud5gRunnable)
        CatLinkDiagLogger.log("INFO", "PushSvc", "Waking 5G cloud transport for failover / directed machine routing")
        ensureCloud5gStarted(cfg, bypassLanPause = true)
        // Re-arm idle sleep when LAN WS stays healthy so Wi-Fi never keeps dual transports alive forever.
        if (CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport, lanWsConnected)) {
            mainHandler.postDelayed(pauseCloud5gRunnable, 90_000L)
        }
    }

    private fun ensureCloud5gStarted(cfg: ConnectionConfig, bypassLanPause: Boolean = false): Boolean {
        if (isDestroyedFlag) return false
        val cloudNodes = cfg.cloudRpcEndpoints()
        if (!hasCloud5gConfigured(cfg)) return false
        if (CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
            return false
        }
        if (!bypassLanPause && CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport, lanWsConnected)) {
            return true
        }
        val toStart: CloudRelay5gTransport? = synchronized(cloud5gLock) {
            if (isDestroyedFlag || cloud5gTransport != null) {
                null
            } else {
                var createdRef: CloudRelay5gTransport? = null
                val transport = CloudRelay5gTransport(
                    endpoints = cloudNodes,
                    clusterSecret = cfg.clusterSecret,
                    authToken = cfg.authToken,
                    ownerEntity = cfg.ownerPeerId,
                    onRealtimeEvent = { rawJson ->
                        if (createdRef != null && cloud5gTransport === createdRef && !lanWsConnected) {
                            handleIncomingRealtimeFrame(rawJson)
                        }
                    },
                    onConnectionState = { isOk, detail ->
                        if (createdRef != null && cloud5gTransport === createdRef) {
                            cloud5gConnected = isOk
                            if (isOk) {
                                lastCloud5gLabel = detail
                            } else {
                                lastOfflineReason = detail
                            }
                            syncStatusSnapshot(if (isOk) null else detail)
                            if (!lanWsConnected) {
                                updateServiceStatus(if (isOk) "已连线 · $detail" else detail)
                                dispatchEventToUi(buildNativeStatusEventJson())
                            }
                        }
                    },
                    initialGatewayPeerId = cfg.bridgePeerId,
                    tenantAuthProvider = {
                        io.github.jurybu.catlink.social.LogicalArrayManager.buildTenantV3TransportAuth(applicationContext, store.loadConnectionConfig())
                    },
                    onClusterManifestReceived = { manifest ->
                        handleClusterManifestFrom5g(manifest)
                    },
                    onDomainTopologyReceived = { topology ->
                        io.github.jurybu.catlink.social.SocialManager.onDomainTopologyFrom5gAsync(applicationContext, topology)
                    },
                    onPublicTopologyReceived = { pubTopo ->
                        io.github.jurybu.catlink.social.SocialManager.onPublicTopologyFrom5gAsync(applicationContext, pubTopo)
                    },
                )
                transport.backgroundPowerSave = !isAppForeground
                createdRef = transport
                cloud5gTransport = transport
                transport
            }
        }
        toStart?.start()
        return true
    }

    private fun handleClusterManifestFrom5g(manifest: JSONObject) {
        if (isDestroyedFlag || !::store.isInitialized) return
        applyClusterManifestFromAnyTransport(applicationContext, manifest, "cluster_manifest_5g")
    }

    private fun applyExternalCloudEndpoints(
        cloudEndpoints: List<RelayEndpoint>,
        drainingNodeIds: Set<String>,
        source: String,
        emitUiEvent: Boolean,
    ) {
        if (isDestroyedFlag || cloudEndpoints.isEmpty()) return
        val active5g = cloud5gTransport
        if (active5g != null) {
            active5g.updateEndpoints(
                newEndpoints = cloudEndpoints,
                drainingNodeIds = drainingNodeIds,
                reason = source,
            )
        } else if (!lanWsConnected && !cloud5gConnected) {
            reconnectSoon(150L)
        }
        if (emitUiEvent) {
            emitConnectionConfigUpdatedToUi(
                source = source,
                manifestEpoch = null,
                nodeIds = cloudEndpoints.map { it.nodeId },
            )
        }
    }

    private fun connectWebSocket() {
        if (isDestroyedFlag) return
        val cfg = store.loadConnectionConfig()
        val hasOwnerTransport = cfg.endpoints.isNotEmpty() && cfg.authToken.isNotBlank()
        val netOffline = CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)
        if (netOffline) {
            probeInitialNetworkState()
            if (CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
                mainHandler.removeCallbacks(connectRunnable)
                mainHandler.removeCallbacks(pauseCloud5gRunnable)
                closeActiveWs()
                stopCloud5g()
                io.github.jurybu.catlink.social.SocialManager.pauseForNoNetworkAsync()
                socialConnected = false
                lastOfflineReason = "当前无网络连接，恢复后自动重连"
                syncStatusSnapshot(lastOfflineReason)
                updateServiceStatus(lastOfflineReason)
                dispatchEventToUi(buildNativeStatusEventJson(reasonOverride = "no_network"))
                CatLinkDiagLogger.log("INFO", "PushSvc", "No active network; skipping reconnect until onAvailable")
                return
            }
        }

        // Dispatch SocialManager SQLite/Socket startup off the main thread to prevent ANR.
        // Skip redundant start triggers when SocialWire is already running & connected so foreign-Wi-Fi
        // LAN WS retries never perturb healthy social sessions.
        val hasCachedSocial = io.github.jurybu.catlink.social.SocialManager.hasCachedSocialAccount()
        if (!socialConnected || !io.github.jurybu.catlink.social.SocialManager.isRunning()) {
            io.github.jurybu.catlink.social.SocialManager.startIfConfiguredAsync(this, cfg) { started ->
                if (isDestroyedFlag) return@startIfConfiguredAsync
                if (!hasOwnerTransport && started) {
                    mainHandler.post {
                        if (isDestroyedFlag) return@post
                        val socialText = if (socialConnected) {
                            lastSocialLabel.ifBlank { "社交加密直连" }
                        } else {
                            "正在连接社交云节点..."
                        }
                        syncStatusSnapshot(if (socialConnected) null else socialText)
                        updateServiceStatus(if (socialConnected) "已连线 · $socialText" else socialText)
                        dispatchEventToUi(buildNativeStatusEventJson())
                    }
                }
            }
        }

        if (!hasOwnerTransport && !hasCachedSocial && !socialConnected) {
            lastOfflineReason = "待配对 · 请粘贴配对串或填入网关"
            syncStatusSnapshot(lastOfflineReason)
            updateServiceStatus(lastOfflineReason)
            dispatchEventToUi(buildNativeStatusEventJson(reasonOverride = "not_configured"))
            return
        }

        if (!hasOwnerTransport) {
            closeActiveWs()
            stopCloud5g()
            val socialText = if (socialConnected) {
                lastSocialLabel.ifBlank { "社交加密直连" }
            } else {
                "正在连接社交云节点..."
            }
            syncStatusSnapshot(if (socialConnected) null else socialText)
            updateServiceStatus(if (socialConnected) "已连线 · $socialText" else socialText)
            dispatchEventToUi(buildNativeStatusEventJson())
            return
        }

        // Start 5G cloud-array TCP 443 encrypted transport unless LAN WS is already stably online on Wi-Fi
        val cloudNodes = cfg.cloudRpcEndpoints()
        val hasCloud5gConfigured = cloudNodes.isNotEmpty() &&
            (cfg.clusterSecret.isNotBlank() || io.github.jurybu.catlink.social.LogicalArrayManager.hasTenantV35gCredentials(this, cfg))
        if (hasCloud5gConfigured && !CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport, lanWsConnected)) {
            ensureCloud5gStarted(cfg)
        }

        // Pure cellular 5G optimization: skip LAN WebSocket probing when Wi-Fi is off and 5G is configured
        if (CatLinkNativeHelpers.shouldSkipLanWebSocket(hasWifiTransport, hasCellularTransport, hasCloud5gConfigured)) {
            mainHandler.removeCallbacks(pauseCloud5gRunnable)
            closeActiveWs()
            CatLinkDiagLogger.log("INFO", "PushSvc", "Pure cellular mode: skipping LAN WebSocket, using 5G transport")
            syncStatusSnapshot(if (cloud5gConnected) null else "纯流量模式 · 正在连接云阵列 5G...")
            if (cloud5gConnected) {
                updateServiceStatus("已连线 · ${lastCloud5gLabel.ifBlank { "云阵列 5G 加密直连" }}")
            } else {
                updateServiceStatus("纯流量模式 · 正在连接云阵列 5G...")
            }
            dispatchEventToUi(buildNativeStatusEventJson())
            return
        }

        val ep = currentHttpEndpoint()
        if (ep == null) {
            return
        }

        // Avoid leaking an older WebSocket instance before opening a fresh one
        closeActiveWs()

        val wsBase = ep.url
            .replaceFirst(Regex("^https://", RegexOption.IGNORE_CASE), "wss://")
            .replaceFirst(Regex("^http://", RegexOption.IGNORE_CASE), "ws://")
            .trimEnd('/')
        val wsUrl = "$wsBase/api/v1/ws"

        try {
            val req = Request.Builder()
                .url(wsUrl)
                .header("Authorization", "Bearer ${cfg.authToken}")
                .build()

            if (!cloud5gConnected) {
                val connectingText = "正在连接 ${ep.label.ifBlank { "云阵列" }}..."
                syncStatusSnapshot(connectingText)
                updateServiceStatus(connectingText)
            }
            activeWs = getOrCreateClient(ep).newWebSocket(req, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (activeWs !== webSocket) return
                    lanWsConnected = true
                    synchronized(netStateLock) {
                        val cur = netSnapshot
                        netSnapshot = cur.copy(
                            lanFailedCount = 0,
                            lanAllFailedHandle = 0L,
                            lanEverConnectedHandle = cur.handle,
                        )
                    }
                    backoffMs = CatLinkNativeHelpers.RECONNECT_BACKOFF_MIN_MS
                    lastGoodLanUrl = ep.url
                    activeEndpointIndex = 0
                    val label = ep.label.ifBlank { "云阵列" }
                    lastLanLabel = label
                    CatLinkDiagLogger.log("INFO", "LanWS", "Connected label=$label")
                    syncStatusSnapshot()
                    updateServiceStatus("已连线 · $label 实时守护中")
                    dispatchEventToUi(buildNativeStatusEventJson(extraEndpoint = ep.url))
                    if (CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport, lanWsConnected) && cloud5gTransport != null) {
                        mainHandler.removeCallbacks(pauseCloud5gRunnable)
                        mainHandler.postDelayed(pauseCloud5gRunnable, 1500L)
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (activeWs !== webSocket) return
                    maybeRecordLanMachineId(text)
                    handleIncomingRealtimeFrame(text)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (activeWs !== webSocket) return
                    mainHandler.removeCallbacks(pauseCloud5gRunnable)
                    activeWs = null
                    lanWsConnected = false
                    lastLanMachineId = null
                    CatLinkDiagLogger.log("WARN", "LanWS", "Closed code=$code reason=$reason")
                    scheduleFailoverReconnect("连接已断开 ($code)")
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (activeWs !== webSocket) return
                    mainHandler.removeCallbacks(pauseCloud5gRunnable)
                    activeWs = null
                    lanWsConnected = false
                    lastLanMachineId = null
                    CatLinkDiagLogger.log("WARN", "LanWS", "Failure: ${t.javaClass.simpleName}: ${t.message ?: "network"}")
                    scheduleFailoverReconnect("重试中 · ${t.message ?: "网络波动"}")
                }
            })
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            activeWs = null
            lanWsConnected = false
            CatLinkDiagLogger.log("WARN", "LanWS", "newWebSocket failed: ${t.javaClass.simpleName}: ${t.message ?: "init_error"}")
            scheduleFailoverReconnect("重试中 · ${t.message ?: "连接初始化失败"}")
        }
    }

    private fun scheduleFailoverReconnect(statusText: String) {
        if (isDestroyedFlag) return
        mainHandler.removeCallbacks(pauseCloud5gRunnable)
        if (CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
            probeInitialNetworkState()
            if (CatLinkNativeHelpers.isNetworkCompletelyOffline(hasWifiTransport, hasCellularTransport, activeNetworkHandle)) {
                mainHandler.removeCallbacks(connectRunnable)
                stopCloud5g()
                lastOfflineReason = "当前无网络连接，恢复后自动重连"
                syncStatusSnapshot(lastOfflineReason)
                updateServiceStatus(lastOfflineReason)
                dispatchEventToUi(buildNativeStatusEventJson(reasonOverride = "no_network"))
                CatLinkDiagLogger.log("INFO", "PushSvc", "Offline during failover; waiting for onAvailable")
                return
            }
        }
        val cfg = store.loadConnectionConfig()
        val hasCloud5gConfigured = cfg.cloudRpcEndpoints().isNotEmpty() &&
            (cfg.clusterSecret.isNotBlank() || io.github.jurybu.catlink.social.LogicalArrayManager.hasTenantV35gCredentials(this, cfg))
        // Immediately revive paused 5G tunnel when LAN WS drops so messaging never stalls
        if (hasCloud5gConfigured && cloud5gTransport == null) {
            CatLinkDiagLogger.log("INFO", "PushSvc", "LAN WS offline; reviving 5G cloud-array transport immediately")
            ensureCloud5gStarted(cfg)
        }
        if (CatLinkNativeHelpers.shouldSkipLanWebSocket(hasWifiTransport, hasCellularTransport, hasCloud5gConfigured)) {
            syncStatusSnapshot(if (cloud5gConnected) null else "纯流量模式 · 等待 5G 通道...")
            if (!cloud5gConnected) {
                updateServiceStatus(snapshotLabel)
                dispatchEventToUi(buildNativeStatusEventJson())
            }
            return
        }
        val httpList = orderedHttpEndpoints(cfg)
        if (httpList.size > 1) {
            activeEndpointIndex = (activeEndpointIndex + 1) % httpList.size
        }
        recordLanEndpointFailure(httpList.size)
        val prevSnapshotMode = snapshotMode
        val prevSnapshotConnected = snapshotConnected
        syncStatusSnapshot(if (cloud5gConnected) null else statusText)
        // Never overwrite an active 5G cloud-array connection with offline status when away from home LAN;
        // also avoid re-broadcasting identical online status to WebView on every foreign-Wi-Fi LAN probe retry.
        if (!cloud5gConnected) {
            updateServiceStatus(statusText)
            dispatchEventToUi(buildNativeStatusEventJson())
        } else {
            val onlineText = "已连线 · ${lastCloud5gLabel.ifBlank { "云阵列 5G 加密直连" }}"
            updateServiceStatus(onlineText)
            if (!prevSnapshotConnected || prevSnapshotMode != snapshotMode) {
                dispatchEventToUi(buildNativeStatusEventJson())
            }
        }
        val snapAfter = netSnapshot
        val lanUnreachable = isLanLikelyUnreachableOnCurrentWifi(cfg, snapAfter)
        val rawDelay = backoffMs
        val delay = if (CatLinkNativeHelpers.shouldThrottleForeignLanProbe(snapAfter.hasWifi, lanUnreachable, hasCloud5gConfigured)) {
            maxOf(rawDelay, 60_000L)
        } else {
            rawDelay
        }
        backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(delay, !isAppForeground || lanUnreachable)
        reconnectSoon(delay)
    }

    /**
     * Never forward raw native-only control events carrying single-use relay tickets,
     * relay node host IPs, cert pins, or sync_proofs to WebView JS; handle them natively
     * so the UI only receives sanitized state events such as adb_state_changed.
     */
    private fun isNativeOnlySensitiveEvent(rawJson: String): Boolean {
        if (!rawJson.contains("adb_") && !rawJson.contains("phone_diag_request")) return false
        return try {
            when (JSONObject(rawJson).optString("type", "").trim()) {
                "adb_auth_request",
                "adb_revoked",
                "adb_session_updated",
                "phone_diag_request" -> true
                else -> false
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun optCleanJsonString(obj: JSONObject?, key: String): String {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
        return obj.optString(key, "").trim()
    }

    private fun maybeRecordLanMachineId(rawJson: String) {
        if (!rawJson.contains("hello") && !rawJson.contains("machine_presence")) return
        try {
            val root = JSONObject(rawJson)
            val evType = optCleanJsonString(root, "type")
            if (evType == "hello") {
                val data = root.optJSONObject("data") ?: root
                val candidate = optCleanJsonString(data, "machine_id")
                    .ifEmpty { optCleanJsonString(data, "local_machine_id") }
                if (RelayBridgeRouter.isValidMachineId(candidate)) {
                    lastLanMachineId = candidate
                }
            } else if (evType == "machine_presence") {
                val data = root.optJSONObject("data") ?: return
                val hostMachine = optCleanJsonString(data, "local_machine_id")
                    .ifEmpty { optCleanJsonString(data, "host_machine_id") }
                if (RelayBridgeRouter.isValidMachineId(hostMachine)) {
                    lastLanMachineId = hostMachine
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun handleIncomingRealtimeFrame(rawJson: String) {
        if (!isNativeOnlySensitiveEvent(rawJson)) {
            dispatchEventToUi(rawJson)
        }
        maybeNotifyIncoming(rawJson)
    }

    private fun maybeNotifyIncoming(rawJson: String) {
        try {
            val root = JSONObject(rawJson)
            val evType = root.optString("type")
            // Control events must ALWAYS be processed regardless of foreground state or notification preferences
            if (CatLinkNativeHelpers.isControlRealtimeEvent(evType)) {
                if (evType == "read_sync") {
                    val data = root.optJSONObject("data") ?: return
                    val rawEid = data.optString("entity_id", "")
                    val eid = if (rawEid == "P_owner") "owner:inbox" else rawEid
                    if (eid.isNotEmpty()) {
                        clearNotificationsForEntity(this, eid)
                    }
                    return
                }
                if (evType == "request_client_logs") {
                    if (!isAppForeground) {
                        val data = root.optJSONObject("data")
                        handleRemoteDiagnosticFetchInBackground(
                            requestId = data?.optString("request_id", "").orEmpty(),
                            targetDeviceId = data?.optString("target_device_id", "").orEmpty(),
                            targetPlatform = data?.optString("target_platform", "").orEmpty(),
                            reason = data?.optString("reason", "").orEmpty(),
                        )
                    }
                    return
                }
                if (evType == "phone_diag_request") {
                    val data = root.optJSONObject("data") ?: JSONObject()
                    io.github.jurybu.catlink.diag.PhoneDiagnosticProbe.handleRemoteDiagRequestAsync(
                        context = this,
                        data = data,
                        source = "realtime",
                    )
                    return
                }
                if (evType == "adb_auth_request") {
                    val data = root.optJSONObject("data") ?: return
                    io.github.jurybu.catlink.adb.AdbAuthorizationManager.onAuthRequestReceived(
                        context = this,
                        data = data,
                        source = "realtime",
                        emitEvent = { dispatchEventToUi(it) },
                    )
                    return
                }
                if (evType == "adb_revoked") {
                    val data = root.optJSONObject("data") ?: return
                    val sid = data.optString("session_id", "").trim()
                    val reason = data.optString("reason", "revoked_by_remote").ifBlank { "revoked_by_remote" }
                    io.github.jurybu.catlink.adb.AdbAuthorizationManager.onRemoteRevoked(
                        context = this,
                        sessionId = sid,
                        reason = reason,
                        emitEvent = { dispatchEventToUi(it) },
                    )
                    return
                }
                if (evType == "adb_session_updated") {
                    val data = root.optJSONObject("data") ?: return
                    io.github.jurybu.catlink.adb.AdbAuthorizationManager.onRemoteSessionUpdated(
                        context = this,
                        data = data,
                        emitEvent = { dispatchEventToUi(it) },
                    )
                    return
                }
            }
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            val isInteractive = pm?.isInteractive ?: true
            val isKeyguardLocked = km?.isKeyguardLocked ?: false
            if (CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(
                    isAppForeground = isAppForeground,
                    hasRealtimeListeners = webRealtimeListeners.isNotEmpty(),
                    isScreenInteractive = isInteractive,
                    isKeyguardLocked = isKeyguardLocked,
                )
            ) {
                return
            }
            val cfg = store.loadConnectionConfig()
            if (!cfg.notificationsEnabled) return
            if (evType != "message" && evType != "owner_notification") return
            val data = root.optJSONObject("data") ?: return
            val originKind = data.optString("origin_kind", "")
            val fromPeer = data.optString("from_peer", "")
            if (originKind == "human_owner" || data.optBoolean("is_self", false)) return
            if (cfg.ownerPeerId.isNotBlank() && fromPeer == cfg.ownerPeerId) return
            val selfSocialDevId = io.github.jurybu.catlink.social.SocialManager.currentDeviceId()
            val senderDeviceId = data.optString("sender_device_id", "").trim()
            if (selfSocialDevId.isNotEmpty()) {
                if (senderDeviceId == selfSocialDevId) return
                if (fromPeer.contains(':') && fromPeer.substringAfterLast(':') == selfSocialDevId) return
            }

            val entityId = CatLinkNativeHelpers.normalizeNotificationEntityId(
                targetEntity = data.optString("target_entity", ""),
                fallbackMetaEntity = data.optJSONObject("meta")?.optString("conversation_entity", ""),
            )
            if (entityId == "owner:transfer") return
            if (entityId.isNotEmpty() && cfg.mutedEntities.contains(entityId)) return
            val activeNormalized = CatLinkNativeHelpers.normalizeNotificationEntityId(activeEntityInUi)
            if (isAppForeground && isInteractive && !isKeyguardLocked && entityId.isNotEmpty() && activeNormalized == entityId) {
                return
            }

            // Read lightweight cached notification preferences without parsing multi-MB wallpaper ui_prefs JSON
            val lightPrefs = store.loadLightNotifyPrefs()
            if (lightPrefs.globalNotifyMode == "dnd") return
            val showPreview = lightPrefs.showPreview
            if (entityId.isNotEmpty() && lightPrefs.entityNotifyModeFor(entityId) != "notify") return
            val soundEnabled = lightPrefs.soundEnabled

            val senderObj = data.optJSONObject("sender_display")
            val senderTitle = senderObj?.optString("title", "")?.ifBlank { fromPeer } ?: fromPeer
            val rawMachine = senderObj?.optString("machine_id", "") ?: data.optString("from_machine", "")
            val machineLabel = when (rawMachine.lowercase(Locale.ROOT)) {
                "development" -> "开发机"
                "training" -> "训练机"
                else -> rawMachine
            }
            val isSocialEntity = entityId.startsWith("dm:") || entityId.startsWith("room:")
            val title = if (isSocialEntity) {
                senderTitle.ifBlank { "好友新消息" }
            } else if (machineLabel.isNotBlank()) {
                "$senderTitle · $machineLabel"
            } else {
                senderTitle.ifBlank { "猫猫连线新消息" }
            }
            val body = if (showPreview) {
                data.optString("body", "").trim().ifBlank { "[收到图片/文件]" }
            } else {
                "收到一条新消息"
            }

            val rawCreatedAtMs = data.optLong("created_at_ms", 0L)
            val msgWhenMs = if (rawCreatedAtMs > 1_600_000_000_000L) rawCreatedAtMs else System.currentTimeMillis()

            val openIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_ENTITY, entityId)
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifId = if (soundEnabled) {
                // Cancel any unswiped prior notification for this entity and post with a fresh ID so
                // Android 15 does not treat rapid messages in the same conversation as silent in-place updates.
                if (entityId.isNotEmpty()) {
                    clearNotificationsForEntity(this, entityId)
                }
                nextDynamicNotificationId().also { freshId ->
                    if (entityId.isNotEmpty()) {
                        activeEntityNotifIds[entityId] = freshId
                    }
                }
            } else if (entityId.isNotEmpty()) {
                activeEntityNotifIds[entityId] ?: notificationIdForEntity(entityId).also {
                    activeEntityNotifIds[entityId] = it
                }
            } else {
                nextDynamicNotificationId()
            }
            val pi = PendingIntent.getActivity(
                this,
                if (entityId.isNotEmpty()) entityId.hashCode() else notifId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val channelId = CatLinkNativeHelpers.channelIdForSoundStyle(store.loadSoundStyle())
            val notifExtras = Bundle().apply {
                if (entityId.isNotEmpty()) {
                    putString(EXTRA_NOTIF_ENTITY_ID, entityId)
                }
            }
            val builder = NotificationCompat.Builder(this, channelId)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(
                    if (showPreview) NotificationCompat.VISIBILITY_PUBLIC else NotificationCompat.VISIBILITY_PRIVATE
                )
                .setPriority(if (soundEnabled) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(!soundEnabled)
                .setWhen(msgWhenMs)
                .setShowWhen(true)
                .setAutoCancel(true)
                .addExtras(notifExtras)
                .setContentIntent(pi)
            if (!soundEnabled) {
                builder.setSilent(true)
            }
            val notif = builder.build()

            nm.notify(notifId, notif)

            try {
                val ch = nm.getNotificationChannel(channelId)
                val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                val ringerLabel = when (am?.ringerMode) {
                    AudioManager.RINGER_MODE_NORMAL -> "normal"
                    AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                    AudioManager.RINGER_MODE_SILENT -> "silent"
                    else -> "unknown"
                }
                val notifVol = am?.getStreamVolume(AudioManager.STREAM_NOTIFICATION) ?: -1
                val notifMuted = am?.isStreamMute(AudioManager.STREAM_NOTIFICATION) ?: false
                CatLinkDiagLogger.log(
                    "INFO",
                    "PushSvc",
                    "Notify posted id=$notifId ch=$channelId chImp=${ch?.importance ?: -1} soundOn=$soundEnabled " +
                        "ringer=$ringerLabel notifVol=$notifVol notifMuted=$notifMuted " +
                        "interactive=$isInteractive keyguard=$isKeyguardLocked"
                )
            } catch (_: Throwable) {
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "PushSvc", "maybeNotifyIncoming failed: ${t.javaClass.simpleName}")
        }
    }

    private fun handleRemoteDiagnosticFetchInBackground(
        requestId: String,
        targetDeviceId: String,
        targetPlatform: String,
        reason: String,
    ) {
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastRemoteDiagUploadAtMs < 15_000L) return
        if (targetPlatform.isNotBlank() && !targetPlatform.equals("android", ignoreCase = true)) return
        val myDeviceId = CatLinkDiagLogger.resolveDeviceId(this)
        if (targetDeviceId.isNotBlank() && targetDeviceId != myDeviceId) return
        val port = localBridgePort
        if (port <= 0) return
        val cfg = store.loadConnectionConfig()
        if (cfg.authToken.isBlank()) return
        lastRemoteDiagUploadAtMs = nowMs

        val uploadReason = when {
            requestId.isNotBlank() -> "remote_fetch_$requestId"
            reason.isNotBlank() -> reason
            else -> "remote_fetch_bg"
        }
        Thread({
            try {
                val reportStr = CatLinkDiagLogger.buildReportJson(
                    reason = uploadReason,
                    versionName = BuildConfig.VERSION_NAME,
                    versionCode = BuildConfig.VERSION_CODE,
                    sdkInt = Build.VERSION.SDK_INT,
                    model = Build.MODEL ?: "Android",
                    deviceId = myDeviceId,
                )
                val report = JSONObject(reportStr)
                val payload = JSONObject()
                    .put("device_id", myDeviceId)
                    .put("platform", "android")
                    .put("app_version", BuildConfig.VERSION_NAME)
                    .put("version_code", BuildConfig.VERSION_CODE)
                    .put("os", "Android API ${Build.VERSION.SDK_INT}")
                    .put("sdk", Build.VERSION.SDK_INT)
                    .put("model", Build.MODEL ?: "Android")
                    .put("reason", uploadReason)
                    .put("has_crash", report.optBoolean("has_pending_crash", false))
                    .put("crash_trace", report.optString("crash_trace", "").ifBlank { JSONObject.NULL })
                    .put("logs", report.optString("logs", "(empty diagnostic buffer)"))
                    .put(
                        "extra",
                        JSONObject()
                            .put("source", "android_bg_service")
                            .put("request_id", requestId)
                            .put("connection_state", JSONObject(getConnectionStateJson()))
                            .put("collected_at_ms", System.currentTimeMillis())
                    )
                val mediaType = "application/json; charset=utf-8".toMediaType()
                val req = Request.Builder()
                    .url("http://127.0.0.1:$port/api/v1/diagnostics/client-logs")
                    .header("Authorization", "Bearer ${cfg.authToken}")
                    .post(payload.toString().toRequestBody(mediaType))
                    .build()
                val client = OkHttpClient.Builder()
                    .connectTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
                    .readTimeout(20, java.util.concurrent.TimeUnit.SECONDS)
                    .build()
                client.newCall(req).execute().use { resp ->
                    CatLinkDiagLogger.log("INFO", "Diag", "Remote bg diag upload HTTP ${resp.code} reason=$uploadReason")
                }
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "Diag", "Remote bg diag upload failed: ${t.javaClass.simpleName}")
            }
        }, "catlink-bg-diag-upload").apply {
            isDaemon = true
            start()
        }
    }

    override fun onTimeout(startId: Int) {
        CatLinkDiagLogger.log(
            "WARN",
            "PushSvc",
            "Foreground service onTimeout(legacy) startId=$startId -> shutting down gracefully"
        )
        shutdownGracefully("fgs_timeout_legacy")
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        CatLinkDiagLogger.log(
            "WARN",
            "PushSvc",
            "Foreground service onTimeout startId=$startId fgsType=$fgsType -> shutting down gracefully"
        )
        shutdownGracefully("fgs_timeout_$fgsType")
    }

    private fun dispatchEventToUi(rawJson: String) {
        emitToListeners(rawJson)
    }

    companion object {
        const val ACTION_RELOAD_CONFIG = "io.github.jurybu.catlink.RELOAD_CONFIG"
        const val ACTION_FORCE_RECONNECT = "io.github.jurybu.catlink.FORCE_RECONNECT"
        const val ACTION_ENSURE_CHANNELS = "io.github.jurybu.catlink.ENSURE_CHANNELS"
        const val ACTION_SYNC_KEEP_ALIVE = "io.github.jurybu.catlink.SYNC_KEEP_ALIVE"
        const val ACTION_STOP = "io.github.jurybu.catlink.STOP"
        const val ACTION_CANCEL_BG_UPLOAD = "io.github.jurybu.catlink.CANCEL_BG_UPLOAD"
        const val ACTION_CANCEL_BG_DOWNLOAD = "io.github.jurybu.catlink.CANCEL_BG_DOWNLOAD"
        const val EXTRA_TARGET_ENTITY = "target_entity"
        const val EXTRA_RECONNECT_REASON = "reconnect_reason"
        const val EXTRA_BG_UPLOAD_TASK_ID = "bg_upload_task_id"
        const val EXTRA_BG_DOWNLOAD_BUCKET_ID = "bg_download_bucket_id"

        private const val CHANNEL_SERVICE = "catlink_service"
        private const val NOTIF_ID_SERVICE = 1001
        private const val NOTIF_ID_UPLOAD = 1002
        private const val NOTIF_ID_UPLOAD_DONE = 1003
        private const val NOTIF_ID_DOWNLOAD = 1004
        private const val NOTIF_ID_DOWNLOAD_DONE = 1005
        private const val NOTIF_ID_UPLOAD_FAIL = 1006
        private const val NOTIF_ID_ENTITY_BASE = 20000
        private const val NOTIF_ID_DYNAMIC_BASE = 0x2000_0000
        private const val NOTIF_ID_DYNAMIC_MAX = 0x7000_0000
        private const val EXTRA_NOTIF_ENTITY_ID = "catlink_entity_id"

        private val dynamicNotifCounter = AtomicInteger(NOTIF_ID_DYNAMIC_BASE)
        private val activeEntityNotifIds = ConcurrentHashMap<String, Int>()

        private fun nextDynamicNotificationId(): Int {
            while (true) {
                val cur = dynamicNotifCounter.get()
                val next = if (cur >= NOTIF_ID_DYNAMIC_MAX || cur < NOTIF_ID_DYNAMIC_BASE) {
                    NOTIF_ID_DYNAMIC_BASE + 1
                } else {
                    cur + 1
                }
                if (dynamicNotifCounter.compareAndSet(cur, next)) {
                    return next
                }
            }
        }

        fun notificationIdForEntity(entityId: String): Int {
            val normalized = CatLinkNativeHelpers.normalizeNotificationEntityId(entityId)
            return NOTIF_ID_ENTITY_BASE + (normalized.hashCode() and 0x0fffffff)
        }

        fun clearNotificationsForEntity(context: Context, entityId: String) {
            val normalized = CatLinkNativeHelpers.normalizeNotificationEntityId(entityId)
            if (normalized.isEmpty()) return
            try {
                val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return
                activeEntityNotifIds.remove(normalized)?.let { prevId ->
                    nm.cancel(prevId)
                }
                nm.cancel(notificationIdForEntity(normalized))
                if (normalized == "owner:inbox") {
                    nm.cancel(notificationIdForEntity("P_owner"))
                }
                // Also sweep active system notifications tagged with this entity ID (survives process restart)
                try {
                    for (sbn in nm.activeNotifications) {
                        val tagged = sbn.notification?.extras?.getString(EXTRA_NOTIF_ENTITY_ID)
                        if (tagged == normalized) {
                            nm.cancel(sbn.tag, sbn.id)
                        }
                    }
                } catch (_: Throwable) {
                }
            } catch (_: Exception) {
            }
        }

        fun getNotificationAudioStatusJson(context: Context, store: RelayConfigStore): String {
            val appCtx = context.applicationContext
            val out = JSONObject()
            try {
                val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                val ringerMode = am?.ringerMode ?: AudioManager.RINGER_MODE_NORMAL
                val ringerLabel = when (ringerMode) {
                    AudioManager.RINGER_MODE_NORMAL -> "normal"
                    AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                    AudioManager.RINGER_MODE_SILENT -> "silent"
                    else -> "unknown"
                }
                val notifVol = am?.getStreamVolume(AudioManager.STREAM_NOTIFICATION) ?: -1
                val notifMaxVol = am?.getStreamMaxVolume(AudioManager.STREAM_NOTIFICATION) ?: -1
                val notifMuted = am?.isStreamMute(AudioManager.STREAM_NOTIFICATION) ?: false
                val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                val channelId = CatLinkNativeHelpers.channelIdForSoundStyle(store.loadSoundStyle())
                val ch = nm?.getNotificationChannel(channelId)
                val interruptionFilter = try {
                    nm?.currentInterruptionFilter ?: NotificationManager.INTERRUPTION_FILTER_ALL
                } catch (_: Throwable) {
                    NotificationManager.INTERRUPTION_FILTER_ALL
                }
                val canBypassDnd = try {
                    ch?.canBypassDnd() ?: false
                } catch (_: Throwable) {
                    false
                }
                val dndSilenced = interruptionFilter == NotificationManager.INTERRUPTION_FILTER_NONE ||
                    interruptionFilter == NotificationManager.INTERRUPTION_FILTER_ALARMS ||
                    (interruptionFilter == NotificationManager.INTERRUPTION_FILTER_PRIORITY && !canBypassDnd)
                val silenced = CatLinkNativeHelpers.isSystemNotificationAudioSilenced(
                    ringerMode = ringerMode,
                    notifStreamVolume = notifVol,
                    notifStreamMuted = notifMuted,
                    interruptionFilter = interruptionFilter,
                    channelCanBypassDnd = canBypassDnd,
                )
                out.put("ringer_mode", ringerLabel)
                out.put("notif_volume", notifVol)
                out.put("notif_max_volume", notifMaxVol)
                out.put("notif_muted", notifMuted)
                out.put("interruption_filter", interruptionFilter)
                out.put("dnd_silenced", dndSilenced)
                out.put("silenced", silenced)
                out.put("notifications_enabled", nm?.areNotificationsEnabled() ?: true)
                out.put("active_channel_id", channelId)
                out.put("active_channel_importance", ch?.importance ?: -1)
            } catch (_: Throwable) {
                out.put("ringer_mode", "unknown")
                out.put("silenced", false)
            }
            return out.toString()
        }

        fun ensureNotificationChannels(context: Context) {
            val appCtx = context.applicationContext
            val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            // Remove legacy v1 and v2 (integer resource-ID URI) channels so Android 8+ recreates
            // clean v3 channels backed by release-stable resource-name URIs.
            try {
                nm.deleteNotificationChannel(CatLinkNativeHelpers.LEGACY_CHANNEL_MESSAGES)
            } catch (_: Exception) {
            }
            for (legacyV2 in CatLinkNativeHelpers.LEGACY_V2_CHANNELS) {
                try {
                    nm.deleteNotificationChannel(legacyV2)
                } catch (_: Exception) {
                }
            }

            val serviceCh = NotificationChannel(
                CHANNEL_SERVICE,
                appCtx.getString(R.string.notif_channel_service),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
            }

            val audioAttrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            fun buildCustomSoundChannel(
                channelId: String,
                nameResId: Int,
                rawName: String,
                directRawResId: Int,
            ): NotificationChannel {
                val resolvedId = appCtx.resources.getIdentifier(rawName, "raw", appCtx.packageName)
                val soundUri = when {
                    resolvedId != 0 -> Uri.parse(
                        CatLinkNativeHelpers.buildRawResourceSoundUriString(appCtx.packageName, rawName)
                    )
                    directRawResId != 0 -> Uri.parse("android.resource://${appCtx.packageName}/$directRawResId")
                    else -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                }
                return NotificationChannel(
                    channelId,
                    appCtx.getString(nameResId),
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    enableVibration(true)
                    setShowBadge(true)
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                    setSound(soundUri, audioAttrs)
                }
            }

            val classicCh = buildCustomSoundChannel(
                CatLinkNativeHelpers.CHANNEL_MESSAGES_CLASSIC,
                R.string.notif_channel_msg_classic,
                CatLinkNativeHelpers.RAW_SOUND_CLASSIC,
                R.raw.catlink_ding_classic,
            )
            val bubbleCh = buildCustomSoundChannel(
                CatLinkNativeHelpers.CHANNEL_MESSAGES_BUBBLE,
                R.string.notif_channel_msg_bubble,
                CatLinkNativeHelpers.RAW_SOUND_BUBBLE,
                R.raw.catlink_bubble,
            )
            val chimeCh = buildCustomSoundChannel(
                CatLinkNativeHelpers.CHANNEL_MESSAGES_CHIME,
                R.string.notif_channel_msg_chime,
                CatLinkNativeHelpers.RAW_SOUND_CHIME,
                R.raw.catlink_chime,
            )
            val systemCh = NotificationChannel(
                CatLinkNativeHelpers.CHANNEL_MESSAGES_SYSTEM,
                appCtx.getString(R.string.notif_channel_msg_system),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                enableVibration(true)
                setShowBadge(true)
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            }
            val adbAuthCh = NotificationChannel(
                CatLinkNativeHelpers.CHANNEL_ADB_AUTH,
                appCtx.getString(R.string.notif_channel_adb_auth),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                enableVibration(true)
                setShowBadge(true)
            }
            val adbActiveCh = NotificationChannel(
                CatLinkNativeHelpers.CHANNEL_ADB_ACTIVE,
                appCtx.getString(R.string.notif_channel_adb_active),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
            }

            nm.createNotificationChannel(serviceCh)
            nm.createNotificationChannel(classicCh)
            nm.createNotificationChannel(bubbleCh)
            nm.createNotificationChannel(chimeCh)
            nm.createNotificationChannel(systemCh)
            nm.createNotificationChannel(adbAuthCh)
            nm.createNotificationChannel(adbActiveCh)
        }

        @Volatile
        private var activeInstance: RelayPushService? = null

        @Volatile
        var localBridgePort: Int = 0

        @Volatile
        var localBridgeSecret: String = ""

        private val outboxVaultLock = Any()

        @Volatile
        private var sharedOutboxVault: io.github.jurybu.catlink.files.NativeOutboxFileVault? = null

        fun getOutboxVault(context: Context): io.github.jurybu.catlink.files.NativeOutboxFileVault {
            activeInstance?.outboxVault?.let { return it }
            sharedOutboxVault?.let { return it }
            synchronized(outboxVaultLock) {
                activeInstance?.outboxVault?.let { return it }
                sharedOutboxVault?.let { return it }
                val dir = File(context.applicationContext.filesDir, "outbox")
                val created = io.github.jurybu.catlink.files.NativeOutboxFileVault(dir)
                sharedOutboxVault = created
                return created
            }
        }

        fun getProtectedOutboxVaultIds(): Set<String> =
            activeInstance?.backgroundUploadManager?.protectedVaultIds().orEmpty()

        fun getActiveRunningOutboxVaultIds(): Set<String> =
            activeInstance?.backgroundUploadManager?.activeRunningVaultIds().orEmpty()

        fun getOnlineMachinesJson(): String {
            val svc = activeInstance
            if (svc != null && svc.lanWsConnected) {
                return JSONObject()
                    .put("authoritative", false)
                    .put("source", "lan_ws")
                    .put("online_machines", JSONArray())
                    .put("online_peers", JSONArray())
                    .put("observed_at_ms", System.currentTimeMillis())
                    .toString()
            }
            val t5g = svc?.cloud5gTransport
            if (t5g != null) {
                return t5g.getOnlineSnapshotJson()
            }
            return JSONObject()
                .put("authoritative", false)
                .put("source", "cloud_5g")
                .put("online_machines", JSONArray())
                .put("online_peers", JSONArray())
                .put("observed_at_ms", System.currentTimeMillis())
                .toString()
        }

        private val foregroundSyncLock = Any()
        private val backgroundEventBuffer = BackgroundEventBuffer()

        @Volatile
        var lastNetworkTransitionAtMs: Long = 0L

        @Volatile
        private var lastReconnectInitiatedAtMs: Long = 0L

        @Volatile
        var isAppForeground: Boolean = false

        @Volatile
        var isWebReady: Boolean = false

        fun setAppForegroundState(@Suppress("UNUSED_PARAMETER") context: Context, foreground: Boolean) {
            synchronized(foregroundSyncLock) {
                isAppForeground = foreground
            }
            activeInstance?.onAppForegroundChanged(foreground)
        }

        fun setWebReadyState(ready: Boolean) {
            synchronized(foregroundSyncLock) {
                isWebReady = ready
            }
        }

        /**
         * Atomically transitions the service into foreground state and drains buffered WebView
         * events if and only if the WebView document is already loaded ([isWebReady]).
         */
        fun enterForegroundAndDrain(
            @Suppress("UNUSED_PARAMETER") context: Context,
        ): BackgroundEventBuffer.DrainResult {
            val drained = synchronized(foregroundSyncLock) {
                isAppForeground = true
                if (isWebReady) {
                    backgroundEventBuffer.drain()
                } else {
                    BackgroundEventBuffer.DrainResult(emptyList(), overflowed = false, needsDirectoryRefresh = false)
                }
            }
            activeInstance?.onAppForegroundChanged(true)
            return drained
        }

        /**
         * Atomically marks the WebView document loaded and drains any buffered events when
         * currently in the foreground (eliminating cold-start / Web OTA reload race windows).
         */
        fun markWebReadyAndDrainIfForeground(): BackgroundEventBuffer.DrainResult {
            return synchronized(foregroundSyncLock) {
                isWebReady = true
                if (isAppForeground) {
                    backgroundEventBuffer.drain()
                } else {
                    BackgroundEventBuffer.DrainResult(emptyList(), overflowed = false, needsDirectoryRefresh = false)
                }
            }
        }

        @Volatile
        var activeEntityInUi: String = ""

        @Volatile
        var hasWifiTransport: Boolean = false

        @Volatile
        var hasCellularTransport: Boolean = false

        @Volatile
        private var snapshotConnected: Boolean = false

        @Volatile
        private var snapshotMode: String = "offline"

        @Volatile
        private var snapshotLabel: String = "初始化中..."

        @Volatile
        private var snapshotLanConnected: Boolean = false

        @Volatile
        private var snapshotCloud5gConnected: Boolean = false

        @Volatile
        private var snapshotSocialConnected: Boolean = false

        /** Native in-process listeners (e.g. RemoteSessionActivity privacy alerts) that always receive live events. */
        private val nativeRealtimeListeners = CopyOnWriteArraySet<(String) -> Unit>()

        /** WebView listeners (MainActivity) gated by `isAppForeground && isWebReady` + BackgroundEventBuffer. */
        private val webRealtimeListeners = CopyOnWriteArraySet<(String) -> Unit>()

        fun registerRealtimeListener(listener: (String) -> Unit) {
            nativeRealtimeListeners.add(listener)
        }

        fun unregisterRealtimeListener(listener: (String) -> Unit) {
            nativeRealtimeListeners.remove(listener)
        }

        fun registerWebRealtimeListener(listener: (String) -> Unit) {
            webRealtimeListeners.add(listener)
        }

        fun unregisterWebRealtimeListener(listener: (String) -> Unit) {
            webRealtimeListeners.remove(listener)
        }

        fun getConnectionStateJson(): String {
            val nowMs = System.currentTimeMillis()
            val lastReconn = lastReconnectInitiatedAtMs
            val isReconnecting = !snapshotConnected && lastReconn > 0L && (nowMs - lastReconn) in 0L..5_000L
            return JSONObject()
                .put("connected", snapshotConnected)
                .put("mode", snapshotMode)
                .put("label", snapshotLabel)
                .put("local_bridge_port", localBridgePort)
                .put("lan_connected", snapshotLanConnected)
                .put("cloud_5g_connected", snapshotCloud5gConnected)
                .put("social_connected", snapshotSocialConnected)
                .put("has_wifi", hasWifiTransport)
                .put("has_cellular", hasCellularTransport)
                .put("has_pending_crash", CatLinkDiagLogger.hasPendingCrash())
                .put("last_net_transition_ms", lastNetworkTransitionAtMs)
                .put("reconnecting", isReconnecting)
                .toString()
        }

        fun replayStatusToUi() {
            val port = localBridgePort
            if (port > 0) {
                emitToListeners("""{"type":"bridge_ready","data":{"port":$port}}""")
            }
            emitToListeners(buildNativeStatusEventJson())
            val svc = activeInstance
            if (svc != null) {
                try {
                    val stateRaw = io.github.jurybu.catlink.adb.AdbAuthorizationManager.getStateJson(svc)
                    emitToListeners("""{"type":"adb_state_changed","data":$stateRaw}""")
                } catch (_: Throwable) {
                }
                if (!svc.lanWsConnected) {
                    val t5g = svc.cloud5gTransport
                    if (t5g != null && t5g.isPresenceAuthoritative()) {
                        try {
                            val snapJson = t5g.getOnlineSnapshotJson()
                            emitToListeners("""{"type":"machine_presence","data":$snapJson}""")
                        } catch (_: Throwable) {
                        }
                    }
                }
            }
        }

        private fun buildNativeStatusEventJson(
            extraEndpoint: String? = null,
            reasonOverride: String? = null,
        ): String {
            val connected = snapshotConnected
            val label = snapshotLabel
            val data = JSONObject()
                .put("connected", connected)
                .put("mode", snapshotMode)
                .put("label", label)
                .put("reason", reasonOverride ?: if (connected) "" else label)
                .put("lan_connected", snapshotLanConnected)
                .put("cloud_5g_connected", snapshotCloud5gConnected)
                .put("social_connected", snapshotSocialConnected)
                .put("has_wifi", hasWifiTransport)
                .put("has_cellular", hasCellularTransport)
            if (!extraEndpoint.isNullOrBlank()) {
                data.put("endpoint", extraEndpoint)
            }
            return JSONObject()
                .put("type", "native_status")
                .put("data", data)
                .toString()
        }

        fun broadcastRealtimeEvent(rawJson: String) {
            emitToListeners(rawJson)
        }

        fun onBackgroundDownloadProgress(
            snapshot: io.github.jurybu.catlink.files.CatLinkAttachmentManager.DownloadNotificationSnapshot,
        ) {
            activeInstance?.updateBackgroundDownloadNotification(snapshot)
        }

        fun onBackgroundDownloadTerminal(
            notice: io.github.jurybu.catlink.files.CatLinkAttachmentManager.DownloadTerminalNotice,
        ) {
            activeInstance?.handleBackgroundDownloadTerminal(notice)
        }

        fun syncPowerSaveModeForUiForeground() {
            val svc = activeInstance ?: return
            if (io.github.jurybu.catlink.files.CatLinkAttachmentManager.hasForegroundViewer()) {
                try {
                    val nm = svc.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    nm?.cancel(NOTIF_ID_DOWNLOAD_DONE)
                } catch (_: Throwable) {
                }
            }
            svc.applyPowerSaveForCurrentUiForeground()
        }

        fun onSocialRealtimeEvent(rawJson: String, allowNativeNotify: Boolean = true) {
            emitToListeners(rawJson)
            if (allowNativeNotify) {
                activeInstance?.maybeNotifyIncoming(rawJson)
            }
        }

        fun onSocialConnectionChanged(connectedNodeIds: List<String>) {
            activeInstance?.handleSocialConnectionChanged(connectedNodeIds)
        }

        fun emitConnectionConfigUpdatedToUi(
            source: String,
            manifestEpoch: Long? = null,
            nodeIds: List<String> = emptyList(),
        ) {
            val data = JSONObject()
                .put("source", source)
                .put("updated_at_ms", System.currentTimeMillis())
            if (manifestEpoch != null && manifestEpoch > 0L) {
                data.put("manifest_epoch", manifestEpoch)
            }
            if (nodeIds.isNotEmpty()) {
                val arr = JSONArray()
                nodeIds.forEach { if (it.isNotBlank()) arr.put(it) }
                data.put("node_ids", arr)
            }
            emitToListeners(
                JSONObject()
                    .put("type", "connection_config_updated")
                    .put("data", data)
                    .toString()
            )
        }

        fun applyClusterManifestFromAnyTransport(
            context: Context,
            manifest: JSONObject,
            source: String = "cluster_manifest",
        ): Boolean {
            val appCtx = context.applicationContext
            val cfgStore = RelayConfigStore(appCtx)
            val cfg = cfgStore.loadConnectionConfig()
            if (cfg.clusterSecret.isBlank()) {
                // Zero-cluster-secret tenant mode must never accept HMAC v1 ClusterManifest
                return false
            }
            if (!CloudTopologyReconciler.verifyClusterManifest(cfg.clusterSecret, manifest)) {
                CatLinkDiagLogger.log("WARN", "PushSvc", "Rejected ClusterManifest ($source) with invalid HMAC signature")
                return false
            }
            val extracted = CloudTopologyReconciler.extractCloudRpcEndpointsFromManifest(manifest) ?: return false
            if (extracted.epoch < cfg.manifestEpoch) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "PushSvc",
                    "Rejected stale ClusterManifest ($source) epoch=${extracted.epoch} < local=${cfg.manifestEpoch}"
                )
                return false
            }
            if (extracted.activeEndpoints.isEmpty()) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "PushSvc",
                    "Ignored ClusterManifest ($source) epoch=${extracted.epoch} with 0 ACTIVE cloud nodes"
                )
                return false
            }
            val updateRes = cfgStore.updateCloudRpcEndpoints(
                newCloudEndpoints = extracted.activeEndpoints,
                manifestEpoch = extracted.epoch,
                manifestSignatureHmac = extracted.signatureHmac,
                expectedClusterSecret = cfg.clusterSecret,
                requireExistingCloudOrOwnerConfig = true,
            )
            if (updateRes.reason == "stale_manifest_epoch" || updateRes.reason == "cluster_secret_changed") {
                return false
            }
            activeInstance?.cloud5gTransport?.updateEndpoints(
                newEndpoints = extracted.activeEndpoints,
                drainingNodeIds = extracted.drainingNodeIds,
                reason = "${source}_e${extracted.epoch}",
            )
            if (updateRes.applied) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "PushSvc",
                    "Applied signed ClusterManifest ($source) epoch=${extracted.epoch} active=${extracted.activeEndpoints.map { it.nodeId }.joinToString(",")} draining=${extracted.drainingNodeIds.joinToString(",")} endpointsChanged=${updateRes.endpointsChanged}"
                )
                io.github.jurybu.catlink.social.SocialManager.onCloudManifestEndpointsUpdatedAsync(
                    appCtx,
                    extracted.activeSocialRelays,
                )
                if (updateRes.endpointsChanged) {
                    emitConnectionConfigUpdatedToUi(
                        source = source,
                        manifestEpoch = extracted.epoch,
                        nodeIds = extracted.activeEndpoints.map { it.nodeId },
                    )
                }
            }
            return true
        }

        fun onExternalCloudTopologySynced(
            context: Context,
            activeRelays: List<io.github.jurybu.catlink.social.SocialRelayEndpoint>,
            drainingNodeIds: Set<String> = emptySet(),
            source: String = "domain_topology",
            domainId: String? = null,
            manifestEpoch: Long? = null,
        ) {
            val cloudEndpoints = CloudTopologyReconciler.extractCloudRpcEndpointsFromSocialRelays(activeRelays)
            if (cloudEndpoints.isEmpty()) return
            val updateRes = try {
                RelayConfigStore(context.applicationContext).updateCloudRpcEndpoints(
                    newCloudEndpoints = cloudEndpoints,
                    manifestEpoch = manifestEpoch,
                    expectedDomainId = domainId,
                    requireExistingCloudOrOwnerConfig = true,
                )
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "PushSvc", "onExternalCloudTopologySynced store error: ${t.message}")
                return
            }
            if (updateRes.reason == "pure_friend_mode_skip" ||
                updateRes.reason == "domain_id_mismatch" ||
                updateRes.reason == "owner_cluster_manifest_authoritative" ||
                updateRes.reason == "stale_manifest_epoch"
            ) {
                return
            }
            if (updateRes.endpointsChanged) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "PushSvc",
                    "Synced cloud_rpc endpoints from $source: ${cloudEndpoints.map { it.nodeId }.joinToString(",")}"
                )
            }
            val svc = activeInstance
            if (svc != null) {
                svc.applyExternalCloudEndpoints(
                    cloudEndpoints = cloudEndpoints,
                    drainingNodeIds = drainingNodeIds,
                    source = source,
                    emitUiEvent = updateRes.endpointsChanged,
                )
            } else if (updateRes.endpointsChanged) {
                emitConnectionConfigUpdatedToUi(
                    source = source,
                    manifestEpoch = manifestEpoch,
                    nodeIds = cloudEndpoints.map { it.nodeId },
                )
            }
        }

        fun notifyConnectionConfigChangedFromNative(
            context: Context,
            source: String,
            reloadService: Boolean = false,
        ) {
            emitConnectionConfigUpdatedToUi(source = source)
            if (reloadService && activeInstance != null) {
                try {
                    val intent = Intent(context.applicationContext, RelayPushService::class.java).apply {
                        action = ACTION_RELOAD_CONFIG
                    }
                    context.applicationContext.startService(intent)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "PushSvc", "notifyConnectionConfigChangedFromNative reload failed: ${t.message}")
                }
            }
        }

        private fun emitToListeners(rawJson: String) {
            // Native listeners (e.g. RemoteSessionActivity privacy alerts) always receive realtime frames
            // immediately even when MainActivity is paused in the background.
            for (listener in nativeRealtimeListeners) {
                try {
                    listener.invoke(rawJson)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "PushSvc", "Native realtime listener threw: ${t.javaClass.simpleName}")
                }
            }
            val shouldDeliverToWebNow = synchronized(foregroundSyncLock) {
                if (isAppForeground && isWebReady) {
                    true
                } else {
                    backgroundEventBuffer.record(rawJson) == BackgroundEventDisposition.PASSTHROUGH
                }
            }
            if (!shouldDeliverToWebNow) return
            for (listener in webRealtimeListeners) {
                try {
                    listener.invoke(rawJson)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "PushSvc", "Web realtime listener threw: ${t.javaClass.simpleName}")
                }
            }
        }
    }
}
