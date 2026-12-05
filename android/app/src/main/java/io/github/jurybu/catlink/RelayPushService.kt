package io.github.jurybu.catlink

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

class RelayPushService : Service() {

    private lateinit var store: RelayConfigStore
    private val mainHandler = Handler(Looper.getMainLooper())
    private val clientCache = ConcurrentHashMap<String, OkHttpClient>()
    private var localBridge: LocalHttpProxyBridge? = null
    @Volatile private var activeWs: WebSocket? = null
    @Volatile private var cloud5gTransport: CloudRelay5gTransport? = null
    @Volatile private var lanWsConnected = false
    @Volatile private var cloud5gConnected = false
    private var activeEndpointIndex = 0
    private var backoffMs = 2000L
    private var isDestroyedFlag = false
    private val notifCounter = AtomicInteger(2000)

    override fun onCreate() {
        super.onCreate()
        val startupCutoffMs = System.currentTimeMillis()
        cleanupOrphanedTempFilesAsync(startupCutoffMs)
        store = RelayConfigStore(this)
        ensureChannels()

        localBridge = LocalHttpProxyBridge(
            endpointProvider = { resolveBridgeEndpoint() },
            tokenProvider = { store.loadConnectionConfig().authToken },
            clientProvider = { ep -> getOrCreateClient(ep) },
            rpcFallbackProvider = { cloud5gTransport },
            tempDirProvider = { applicationContext.cacheDir },
        ).also {
            localBridgePort = it.start()
            dispatchEventToUi("""{"type":"bridge_ready","data":{"port":$localBridgePort}}""")
        }

        startAsForeground("已启动 · 等待连线")
        reconnectSoon(200L)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_RELOAD_CONFIG -> {
                clearClientCache()
                activeEndpointIndex = 0
                backoffMs = 2000L
                closeActiveWs()
                stopCloud5g()
                reconnectSoon(150L)
            }
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        isDestroyedFlag = true
        mainHandler.removeCallbacksAndMessages(null)
        closeActiveWs()
        stopCloud5g()
        clearClientCache()
        localBridge?.stop()
        localBridgePort = 0
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun resolveBridgeEndpoint(): RelayEndpoint? {
        if (!lanWsConnected && cloud5gConnected) {
            val cloudEp = store.loadConnectionConfig().cloudRpcEndpoints().firstOrNull()
            if (cloudEp != null) return cloudEp
        }
        return currentHttpEndpoint() ?: currentEndpoint()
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

    private fun currentHttpEndpoint(): RelayEndpoint? {
        val list = store.loadConnectionConfig().httpEndpoints()
        if (list.isEmpty()) return null
        return list[activeEndpointIndex % list.size]
    }

    private fun stopCloud5g() {
        val old = cloud5gTransport
        cloud5gTransport = null
        cloud5gConnected = false
        try {
            old?.stop()
        } catch (_: Exception) {
        }
    }

    private fun clearClientCache() {
        for (client in clientCache.values) {
            try {
                client.dispatcher.cancelAll()
                client.connectionPool.evictAll()
                client.dispatcher.executorService.shutdown()
            } catch (_: Exception) {
            }
        }
        clientCache.clear()
    }

    private fun getOrCreateClient(ep: RelayEndpoint): OkHttpClient {
        val key = "${ep.url}|${ep.sni}|${ep.certSha256}"
        return clientCache.computeIfAbsent(key) { PinnedTlsClientFactory.buildClient(ep) }
    }

    private fun ensureChannels() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val serviceCh = NotificationChannel(
            CHANNEL_SERVICE,
            getString(R.string.notif_channel_service),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            setShowBadge(false)
        }
        val msgCh = NotificationChannel(
            CHANNEL_MESSAGES,
            getString(R.string.notif_channel_messages),
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            enableVibration(true)
            setShowBadge(true)
        }
        nm.createNotificationChannel(serviceCh)
        nm.createNotificationChannel(msgCh)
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
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_notif_catlink)
            .setContentTitle("猫猫连线 CatLink")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(pi)
            .build()
    }

    private fun startAsForeground(statusText: String) {
        val notif = buildServiceNotification(statusText)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID_SERVICE, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID_SERVICE, notif)
        }
    }

    private fun updateServiceStatus(statusText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID_SERVICE, buildServiceNotification(statusText))
    }

    private fun closeActiveWs() {
        lanWsConnected = false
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

    private fun connectWebSocket() {
        if (isDestroyedFlag) return
        val cfg = store.loadConnectionConfig()
        if (cfg.endpoints.isEmpty() || cfg.authToken.isBlank()) {
            updateServiceStatus("待配对 · 请粘贴配对串或填入网关")
            dispatchEventToUi("""{"type":"native_status","data":{"connected":false,"reason":"not_configured"}}""")
            return
        }

        // Start 5G dual-cloud TCP 443 encrypted transport with full node list for automatic failover
        val cloudNodes = cfg.cloudRpcEndpoints()
        if (cloudNodes.isNotEmpty() && cfg.clusterSecret.isNotBlank() && cloud5gTransport == null) {
            var createdRef: CloudRelay5gTransport? = null
            val transport = CloudRelay5gTransport(
                endpoints = cloudNodes,
                clusterSecret = cfg.clusterSecret,
                authToken = cfg.authToken,
                ownerEntity = cfg.ownerPeerId,
                onRealtimeEvent = { rawJson ->
                    if (createdRef != null && cloud5gTransport === createdRef) {
                        dispatchEventToUi(rawJson)
                        maybeNotifyIncoming(rawJson)
                    }
                },
                onConnectionState = { isOk, detail ->
                    if (createdRef != null && cloud5gTransport === createdRef) {
                        cloud5gConnected = isOk
                        if (!lanWsConnected) {
                            updateServiceStatus(if (isOk) "已连线 · $detail" else detail)
                            dispatchEventToUi("""{"type":"native_status","data":{"connected":$isOk,"label":${JSONObject.quote(detail)}}}""")
                        }
                    }
                }
            )
            createdRef = transport
            cloud5gTransport = transport
            transport.start()
        }

        val ep = currentHttpEndpoint()
        if (ep == null) {
            return
        }

        val wsBase = ep.url
            .replaceFirst(Regex("^https://", RegexOption.IGNORE_CASE), "wss://")
            .replaceFirst(Regex("^http://", RegexOption.IGNORE_CASE), "ws://")
            .trimEnd('/')
        val wsUrl = "$wsBase/api/v1/ws"

        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer ${cfg.authToken}")
            .build()

        if (!cloud5gConnected) {
            updateServiceStatus("正在连接 ${ep.label.ifBlank { "云阵列" }}...")
        }
        activeWs = getOrCreateClient(ep).newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (activeWs !== webSocket) return
                lanWsConnected = true
                backoffMs = 2000L
                val label = ep.label.ifBlank { "双云阵列" }
                updateServiceStatus("已连线 · $label 实时守护中")
                dispatchEventToUi("""{"type":"native_status","data":{"connected":true,"endpoint":${JSONObject.quote(ep.url)},"label":${JSONObject.quote(label)}}}""")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (activeWs !== webSocket) return
                dispatchEventToUi(text)
                maybeNotifyIncoming(text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (activeWs !== webSocket) return
                activeWs = null
                lanWsConnected = false
                scheduleFailoverReconnect("连接已断开 ($code)")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (activeWs !== webSocket) return
                activeWs = null
                lanWsConnected = false
                scheduleFailoverReconnect("重试中 · ${t.message ?: "网络波动"}")
            }
        })
    }

    private fun scheduleFailoverReconnect(statusText: String) {
        if (isDestroyedFlag) return
        val httpList = store.loadConnectionConfig().httpEndpoints()
        if (httpList.size > 1) {
            activeEndpointIndex = (activeEndpointIndex + 1) % httpList.size
        }
        // Never overwrite an active 5G dual-cloud connection with offline status when away from home LAN
        if (!cloud5gConnected) {
            updateServiceStatus(statusText)
            dispatchEventToUi("""{"type":"native_status","data":{"connected":false,"reason":${JSONObject.quote(statusText)}}}""")
        }
        val delay = backoffMs
        backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
        reconnectSoon(delay)
    }

    private fun maybeNotifyIncoming(rawJson: String) {
        val cfg = store.loadConnectionConfig()
        if (!cfg.notificationsEnabled) return
        try {
            val root = JSONObject(rawJson)
            val evType = root.optString("type")
            if (evType != "message" && evType != "owner_notification") return
            val data = root.optJSONObject("data") ?: return
            val originKind = data.optString("origin_kind", "")
            val fromPeer = data.optString("from_peer", "")
            if (originKind == "human_owner" || fromPeer == cfg.ownerPeerId) return

            val entityId = data.optString("target_entity", "")
            if (entityId == "owner:transfer") return
            if (entityId.isNotEmpty() && cfg.mutedEntities.contains(entityId)) return
            if (isAppForeground && activeEntityInUi == entityId) return

            // Respect owner's global DND, per-conversation 4-tier notify mode, and lock-screen preview privacy
            var showPreview = true
            try {
                val uiPrefsRaw = store.loadUiPrefs()
                if (uiPrefsRaw.isNotBlank()) {
                    val uiPrefs = JSONObject(uiPrefsRaw)
                    if (uiPrefs.optString("global_notify_mode", "normal") == "dnd") return
                    showPreview = uiPrefs.optBoolean("show_notif_preview", true)
                    val modesObj = uiPrefs.optJSONObject("entity_notify_modes")
                    if (modesObj != null && entityId.isNotEmpty()) {
                        val mode = modesObj.optString(entityId, "notify")
                        if (mode != "notify") return
                    }
                }
            } catch (_: Exception) {
            }

            val senderObj = data.optJSONObject("sender_display")
            val senderTitle = senderObj?.optString("title", "")?.ifBlank { fromPeer } ?: fromPeer
            val rawMachine = senderObj?.optString("machine_id", "") ?: data.optString("from_machine", "")
            val machineLabel = when (rawMachine.lowercase(Locale.ROOT)) {
                "development" -> "开发机"
                "training" -> "训练机"
                else -> rawMachine
            }
            val title = if (machineLabel.isNotBlank()) "$senderTitle · $machineLabel" else senderTitle.ifBlank { "猫猫连线新消息" }
            val body = if (showPreview) {
                data.optString("body", "").trim().ifBlank { "[收到图片/文件]" }
            } else {
                "收到一条新消息"
            }

            val openIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_ENTITY, entityId)
            }
            val pi = PendingIntent.getActivity(
                this,
                entityId.hashCode(),
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notif = NotificationCompat.Builder(this, CHANNEL_MESSAGES)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build()

            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(notifCounter.incrementAndGet(), notif)
        } catch (_: Exception) {
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        updateServiceStatus("后台保活已达系统配额，下次唤醒自动重连")
        stopSelf(startId)
    }

    private fun dispatchEventToUi(rawJson: String) {
        onRealtimeEvent?.invoke(rawJson)
    }

    companion object {
        const val ACTION_RELOAD_CONFIG = "io.github.jurybu.catlink.RELOAD_CONFIG"
        const val ACTION_STOP = "io.github.jurybu.catlink.STOP"
        const val EXTRA_TARGET_ENTITY = "target_entity"

        private const val CHANNEL_SERVICE = "catlink_service"
        private const val CHANNEL_MESSAGES = "catlink_messages"
        private const val NOTIF_ID_SERVICE = 1001

        @Volatile
        var localBridgePort: Int = 0

        @Volatile
        var isAppForeground: Boolean = false

        @Volatile
        var activeEntityInUi: String = ""

        @Volatile
        var onRealtimeEvent: ((String) -> Unit)? = null
    }
}
