package io.github.jurybu.catlink.adb

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.RelayPushService
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.util.ArrayDeque
import java.util.Collections
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Bounded, one-shot Wireless ADB port discovery for Android (`_adb-tls-connect._tcp.`,
 * `_adb-tls-pairing._tcp.`, and loopback TCP 5555 fallback).
 *
 * Strictly filters discovered mDNS services to local device addresses to avoid accidentally
 * matching another phone on the same Wi-Fi LAN, and tears down all NSD listeners deterministically
 * after each short scan window with zero background polling.
 */
object WirelessAdbDiscovery {

    const val SERVICE_TYPE_ADB_CONNECT = "_adb-tls-connect._tcp."
    const val SERVICE_TYPE_ADB_PAIRING = "_adb-tls-pairing._tcp."
    const val DEFAULT_TCPIP_PORT = 5555

    private const val MIN_SCAN_TIMEOUT_MS = 300L
    private const val MAX_SCAN_TIMEOUT_MS = 4_000L
    private const val MAX_PENDING_LEGACY_RESOLVES = 12

    /**
     * Long-lived daemon executor for Android 14/15+ NsdManager.ServiceInfoCallback.
     * Android's ConnectivityThread asynchronously posts onServiceInfoCallbackUnregistered()
     * AFTER unregisterServiceInfoCallback() returns; shutting down a per-scan executor caused
     * uncaught RejectedExecutionException on ConnectivityThread. Keeping a single never-shutdown
     * daemon executor wrapped in a non-throwing Executor completely eliminates that crash.
     */
    private val sharedNsdExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-adb-nsd").apply { isDaemon = true }
    }

    private val safeNsdCallbackExecutor = Executor { runnable ->
        try {
            sharedNsdExecutorService.execute {
                try {
                    runnable.run()
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    data class AdbDiscoverySnapshot(
        val connectPorts: List<Int>,
        val pairPorts: List<Int>,
        val tcpip5555Open: Boolean,
        val bestConnectPort: Int?,
        val bestPairPort: Int?,
        val scannedAtMs: Long,
        val hasWifi: Boolean,
        val error: String?,
        val adbAuthTimeoutMs: Long? = null,
    ) {
        fun toJson(): JSONObject {
            val connectArr = JSONArray()
            for (port in connectPorts) connectArr.put(port)
            val pairArr = JSONArray()
            for (port in pairPorts) pairArr.put(port)
            return JSONObject()
                .put("connect_ports", connectArr)
                .put("pair_ports", pairArr)
                .put("tcpip_5555_open", tcpip5555Open)
                .put("best_connect_port", bestConnectPort ?: JSONObject.NULL)
                .put("best_pair_port", bestPairPort ?: JSONObject.NULL)
                .put("scanned_at_ms", scannedAtMs)
                .put("has_wifi", hasWifi)
                .put("error", error ?: JSONObject.NULL)
                .put("adb_auth_timeout_ms", adbAuthTimeoutMs ?: JSONObject.NULL)
        }
    }

    private val watcherScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "catlink-adb-watch-tmr").apply { isDaemon = true }
    }

    private val PAIR_CODE_RE = Regex("^\\d{6}$")

    /**
     * Normalizes a user-entered 6-digit Android Wireless Debugging pairing code.
     * Strips spaces and dashes and returns the strict 6-digit string or null if invalid.
     */
    fun normalizePairCode(raw: String?): String? {
        val cleaned = raw?.trim().orEmpty().replace(Regex("[\\s-]+"), "")
        return if (PAIR_CODE_RE.matches(cleaned)) cleaned else null
    }

    /**
     * Read-only lookup of Android's global `adb_allowed_connection_time` setting (milliseconds).
     * Returns 0 when "Disable adb authorization timeout" is enabled (never auto-revokes),
     * positive milliseconds (typically 604800000 = 7 days) when auto-revocation is enabled,
     * or null if unavailable on the device.
     */
    fun readAdbAllowedConnectionTimeMs(context: Context): Long? {
        return try {
            val v = Settings.Global.getLong(context.contentResolver, "adb_allowed_connection_time", -1L)
            if (v >= 0L) v else null
        } catch (_: Throwable) {
            null
        }
    }

    fun isAdbAuthTimeoutEnabled(timeoutMs: Long?): Boolean = timeoutMs != null && timeoutMs > 0L

    fun formatAdbAuthTimeoutDays(timeoutMs: Long?): Int? {
        if (timeoutMs == null || timeoutMs <= 0L) return null
        val days = ((timeoutMs + 43_200_000L) / 86_400_000L).toInt()
        return days.coerceAtLeast(1)
    }

    private val scanLock = Any()

    @Volatile
    private var latestSnapshot: AdbDiscoverySnapshot? = null

    fun isValidAdbPort(port: Int): Boolean = port in 1024..65535

    fun pickBestAdbConnectPort(
        discoveredConnectPorts: List<Int>,
        tcpip5555Open: Boolean,
        preferredPort: Int = 0,
    ): Int? {
        if (isValidAdbPort(preferredPort)) return preferredPort
        val discovered = discoveredConnectPorts.firstOrNull { isValidAdbPort(it) }
        if (discovered != null) return discovered
        return if (tcpip5555Open) DEFAULT_TCPIP_PORT else null
    }

    fun pickBestAdbPairPort(
        discoveredPairPorts: List<Int>,
        preferredPort: Int = 0,
    ): Int? {
        if (isValidAdbPort(preferredPort)) return preferredPort
        return discoveredPairPorts.firstOrNull { isValidAdbPort(it) }
    }

    fun isLocalDeviceAddress(candidateHost: String?, localIps: Set<String>): Boolean {
        val normalized = normalizeIpLiteral(candidateHost)
        if (normalized.isEmpty()) return false
        if (normalized == "127.0.0.1" ||
            normalized == "::1" ||
            normalized == "0:0:0:0:0:0:0:1" ||
            normalized == "localhost"
        ) {
            return true
        }
        if (localIps.isEmpty()) return false
        for (rawLocal in localIps) {
            if (normalizeIpLiteral(rawLocal) == normalized) {
                return true
            }
        }
        return false
    }

    private fun normalizeIpLiteral(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        val unwrapped = trimmed.removePrefix("[").removeSuffix("]")
        val withoutZone = unwrapped.substringBefore('%').trim()
        return withoutZone.lowercase(Locale.ROOT)
    }

    fun collectLocalInterfaceIps(): Set<String> {
        val out = LinkedHashSet<String>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return out
            for (iface in Collections.list(interfaces)) {
                val up = try {
                    iface.isUp
                } catch (_: Throwable) {
                    true
                }
                if (!up) continue
                val addrs = try {
                    iface.inetAddresses
                } catch (_: Throwable) {
                    continue
                }
                for (addr in Collections.list(addrs)) {
                    val normalized = normalizeIpLiteral(addr.hostAddress)
                    if (normalized.isNotEmpty()) {
                        out.add(normalized)
                    }
                }
            }
        } catch (_: Throwable) {
        }
        return out
    }

    fun probeLoopbackPortOpen(port: Int, timeoutMs: Int = 350): Boolean {
        if (!isValidAdbPort(port)) return false
        val safeTimeout = timeoutMs.coerceIn(50, 5_000)
        return try {
            Socket().use { sock ->
                sock.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), safeTimeout)
                true
            }
        } catch (_: Throwable) {
            false
        }
    }

    fun discoverOnceSync(context: Context, timeoutMs: Long = 1400L): AdbDiscoverySnapshot {
        val appCtx = context.applicationContext
        val boundedTimeoutMs = timeoutMs.coerceIn(MIN_SCAN_TIMEOUT_MS, MAX_SCAN_TIMEOUT_MS)
        synchronized(scanLock) {
            val hasWifi = isWifiActive(appCtx)
            val localIps = collectLocalInterfaceIps()
            val connectPorts = LinkedHashSet<Int>()
            val pairPorts = LinkedHashSet<Int>()
            val portsLock = Any()
            val tcpip5555OpenRef = AtomicBoolean(false)
            val firstErrorRef = AtomicReference<String?>(null)

            val probeThread = Thread({
                tcpip5555OpenRef.set(probeLoopbackPortOpen(DEFAULT_TCPIP_PORT, 350))
            }, "catlink-adb-5555-probe").apply {
                isDaemon = true
                start()
            }

            val nsdManager = try {
                appCtx.getSystemService(Context.NSD_SERVICE) as? NsdManager
            } catch (_: Throwable) {
                null
            }

            val activeDiscoveryListeners = CopyOnWriteArrayList<NsdManager.DiscoveryListener>()
            val api34UnregisterActions = ArrayList<() -> Unit>()
            val api34LifecycleLock = Any()
            val legacyResolveQueue = ArrayDeque<Pair<NsdServiceInfo, Boolean>>()
            val legacyResolveLock = Any()
            var legacyResolveInFlight = false
            val scanFinished = AtomicBoolean(false)

            fun recordResolvedPort(isPair: Boolean, hosts: List<String>, port: Int) {
                if (!isValidAdbPort(port)) return
                val isLocal = hosts.any { isLocalDeviceAddress(it, localIps) }
                if (!isLocal) return
                synchronized(portsLock) {
                    if (isPair) pairPorts.add(port) else connectPorts.add(port)
                }
            }

            fun drainLegacyResolveQueue(mgr: NsdManager) {
                val next: Pair<NsdServiceInfo, Boolean>
                synchronized(legacyResolveLock) {
                    if (scanFinished.get() || legacyResolveInFlight || legacyResolveQueue.isEmpty()) return
                    next = legacyResolveQueue.removeFirst()
                    legacyResolveInFlight = true
                }
                val (serviceInfo, isPair) = next
                try {
                    @Suppress("DEPRECATION")
                    mgr.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                            synchronized(legacyResolveLock) { legacyResolveInFlight = false }
                            drainLegacyResolveQueue(mgr)
                        }

                        override fun onServiceResolved(info: NsdServiceInfo) {
                            try {
                                val hosts = extractHostsCompat(info)
                                recordResolvedPort(isPair, hosts, info.port)
                            } finally {
                                synchronized(legacyResolveLock) { legacyResolveInFlight = false }
                                drainLegacyResolveQueue(mgr)
                            }
                        }
                    })
                } catch (_: Throwable) {
                    synchronized(legacyResolveLock) { legacyResolveInFlight = false }
                    drainLegacyResolveQueue(mgr)
                }
            }

            fun resolveDiscoveredService(mgr: NsdManager, serviceInfo: NsdServiceInfo, isPair: Boolean) {
                if (scanFinished.get()) return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val registered = synchronized(api34LifecycleLock) {
                        if (scanFinished.get()) return
                        tryRegisterApi34ServiceInfoCallback(
                            nsdManager = mgr,
                            serviceInfo = serviceInfo,
                            executor = safeNsdCallbackExecutor,
                            onResolved = { hosts, port ->
                                if (!scanFinished.get()) {
                                    recordResolvedPort(isPair, hosts, port)
                                }
                            },
                        )?.also { api34UnregisterActions.add(it) }
                    }
                    if (registered != null) {
                        return
                    }
                }
                synchronized(legacyResolveLock) {
                    if (legacyResolveQueue.size < MAX_PENDING_LEGACY_RESOLVES) {
                        legacyResolveQueue.addLast(serviceInfo to isPair)
                    }
                }
                drainLegacyResolveQueue(mgr)
            }

            fun startDiscoveryForType(mgr: NsdManager, serviceType: String, isPair: Boolean) {
                val listener = object : NsdManager.DiscoveryListener {
                    override fun onStartDiscoveryFailed(type: String, errorCode: Int) {
                        firstErrorRef.compareAndSet(null, "nsd_start_failed_$errorCode")
                    }

                    override fun onStopDiscoveryFailed(type: String, errorCode: Int) {
                    }

                    override fun onDiscoveryStarted(regType: String) {
                    }

                    override fun onDiscoveryStopped(type: String) {
                    }

                    override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                        if (scanFinished.get()) return
                        resolveDiscoveredService(mgr, serviceInfo, isPair)
                    }

                    override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                    }
                }
                try {
                    mgr.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener)
                    activeDiscoveryListeners.add(listener)
                } catch (t: Throwable) {
                    firstErrorRef.compareAndSet(null, "nsd_discover_${t.javaClass.simpleName}")
                }
            }

            try {
                if (nsdManager != null) {
                    startDiscoveryForType(nsdManager, SERVICE_TYPE_ADB_CONNECT, isPair = false)
                    startDiscoveryForType(nsdManager, SERVICE_TYPE_ADB_PAIRING, isPair = true)
                    try {
                        Thread.sleep(boundedTimeoutMs)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                    }
                }
                try {
                    probeThread.join(500L)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            } finally {
                val pendingUnregisters: List<() -> Unit>
                synchronized(api34LifecycleLock) {
                    scanFinished.set(true)
                    pendingUnregisters = api34UnregisterActions.toList()
                    api34UnregisterActions.clear()
                }
                if (nsdManager != null) {
                    for (listener in activeDiscoveryListeners) {
                        try {
                            nsdManager.stopServiceDiscovery(listener)
                        } catch (_: Throwable) {
                        }
                    }
                }
                activeDiscoveryListeners.clear()
                for (unregister in pendingUnregisters) {
                    try {
                        unregister.invoke()
                    } catch (_: Throwable) {
                    }
                }
                synchronized(legacyResolveLock) {
                    legacyResolveQueue.clear()
                }
            }

            val connectList: List<Int>
            val pairList: List<Int>
            synchronized(portsLock) {
                connectList = connectPorts.toList()
                pairList = pairPorts.toList()
            }
            val tcpip5555Open = tcpip5555OpenRef.get()
            val bestConnect = pickBestAdbConnectPort(connectList, tcpip5555Open)
            val bestPair = pickBestAdbPairPort(pairList)
            val authTimeoutMs = readAdbAllowedConnectionTimeMs(appCtx)
            val snapshot = AdbDiscoverySnapshot(
                connectPorts = connectList,
                pairPorts = pairList,
                tcpip5555Open = tcpip5555Open,
                bestConnectPort = bestConnect,
                bestPairPort = bestPair,
                scannedAtMs = System.currentTimeMillis(),
                hasWifi = hasWifi,
                error = firstErrorRef.get(),
                adbAuthTimeoutMs = authTimeoutMs,
            )
            latestSnapshot = snapshot
            CatLinkDiagLogger.log(
                "INFO",
                "AdbDisc",
                "Scan complete connect=$connectList pair=$pairList tcp5555=$tcpip5555Open bestConnect=$bestConnect bestPair=$bestPair authTimeoutMs=$authTimeoutMs"
            )
            return snapshot
        }
    }

    /**
     * Bounded, low-power live NSD watcher for Shizuku-style zero-task-switch pairing.
     * Watches both `_adb-tls-pairing._tcp.` and `_adb-tls-connect._tcp.` on the local device so
     * that as soon as the owner opens "Pair device with pairing code" in Android Settings, the
     * newest pairing port is detected immediately without leaving the system dialog.
     * Always auto-stops after [maxDurationMs] or upon [Closeable.close].
     */
    fun startPairingPortWatcher(
        context: Context,
        maxDurationMs: Long = 180_000L,
        onPortsUpdated: (AdbDiscoverySnapshot, Int?) -> Unit,
    ): Closeable {
        val appCtx = context.applicationContext
        val boundedDurationMs = maxDurationMs.coerceIn(5_000L, 300_000L)
        val closed = AtomicBoolean(false)
        val portsLock = Any()
        val connectByService = LinkedHashMap<String, Int>()
        val pairByService = LinkedHashMap<String, Int>()
        val tcpip5555OpenRef = AtomicBoolean(false)
        val activeListeners = CopyOnWriteArrayList<NsdManager.DiscoveryListener>()
        val api34Unregisters = ConcurrentHashMap<String, () -> Unit>()
        val legacyQueue = ArrayDeque<Pair<NsdServiceInfo, Boolean>>()
        val legacyLock = Any()
        var legacyInFlight = false
        val timeoutFutureRef = AtomicReference<ScheduledFuture<*>?>(null)

        val nsdManager = try {
            appCtx.getSystemService(Context.NSD_SERVICE) as? NsdManager
        } catch (_: Throwable) {
            null
        }

        fun publishSnapshot(newlyFoundPairPort: Int?) {
            if (closed.get()) return
            val connectList: List<Int>
            val pairList: List<Int>
            synchronized(portsLock) {
                // Most recently discovered port first so reopened pairing dialogs always win
                connectList = connectByService.values.toList().asReversed().distinct()
                pairList = pairByService.values.toList().asReversed().distinct()
            }
            val tcp5555 = tcpip5555OpenRef.get()
            val bestConnect = pickBestAdbConnectPort(connectList, tcp5555)
            val bestPair = pickBestAdbPairPort(pairList)
            val snap = AdbDiscoverySnapshot(
                connectPorts = connectList,
                pairPorts = pairList,
                tcpip5555Open = tcp5555,
                bestConnectPort = bestConnect,
                bestPairPort = bestPair,
                scannedAtMs = System.currentTimeMillis(),
                hasWifi = isWifiActive(appCtx),
                error = null,
                adbAuthTimeoutMs = readAdbAllowedConnectionTimeMs(appCtx),
            )
            latestSnapshot = snap
            try {
                onPortsUpdated(snap, newlyFoundPairPort)
            } catch (_: Throwable) {
            }
        }

        fun recordResolved(serviceName: String, isPair: Boolean, hosts: List<String>, port: Int) {
            if (closed.get() || !isValidAdbPort(port)) return
            val localIps = collectLocalInterfaceIps()
            if (!hosts.any { isLocalDeviceAddress(it, localIps) }) return
            val key = serviceName.ifBlank { "${if (isPair) "pair" else "conn"}:$port" }
            var changed = false
            var newPairPort: Int? = null
            synchronized(portsLock) {
                val targetMap = if (isPair) pairByService else connectByService
                val prev = targetMap.remove(key)
                targetMap[key] = port
                if (prev != port) {
                    changed = true
                    if (isPair) newPairPort = port
                }
            }
            if (changed) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "AdbWatch",
                    "Detected local ${if (isPair) "pair" else "connect"} port=$port"
                )
                publishSnapshot(newPairPort)
            }
        }

        fun removeService(serviceName: String, isPair: Boolean) {
            if (closed.get() || serviceName.isBlank()) return
            val removed = synchronized(portsLock) {
                val targetMap = if (isPair) pairByService else connectByService
                targetMap.remove(serviceName) != null
            }
            api34Unregisters.remove("${if (isPair) "p" else "c"}:$serviceName")?.let {
                try {
                    it.invoke()
                } catch (_: Throwable) {
                }
            }
            if (removed) {
                publishSnapshot(null)
            }
        }

        fun drainLegacyQueue(mgr: NsdManager) {
            val next: Pair<NsdServiceInfo, Boolean>
            synchronized(legacyLock) {
                if (closed.get() || legacyInFlight || legacyQueue.isEmpty()) return
                next = legacyQueue.removeFirst()
                legacyInFlight = true
            }
            val (info, isPair) = next
            try {
                @Suppress("DEPRECATION")
                mgr.resolveService(info, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(failedInfo: NsdServiceInfo, errorCode: Int) {
                        synchronized(legacyLock) { legacyInFlight = false }
                        drainLegacyQueue(mgr)
                    }

                    override fun onServiceResolved(resolvedInfo: NsdServiceInfo) {
                        try {
                            recordResolved(
                                serviceName = resolvedInfo.serviceName.orEmpty(),
                                isPair = isPair,
                                hosts = extractHostsCompat(resolvedInfo),
                                port = resolvedInfo.port,
                            )
                        } finally {
                            synchronized(legacyLock) { legacyInFlight = false }
                            drainLegacyQueue(mgr)
                        }
                    }
                })
            } catch (_: Throwable) {
                synchronized(legacyLock) { legacyInFlight = false }
                drainLegacyQueue(mgr)
            }
        }

        fun resolveFound(mgr: NsdManager, info: NsdServiceInfo, isPair: Boolean) {
            if (closed.get()) return
            val svcName = info.serviceName.orEmpty()
            val regKey = "${if (isPair) "p" else "c"}:$svcName"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val cleanup = tryRegisterApi34ServiceInfoCallback(
                    nsdManager = mgr,
                    serviceInfo = info,
                    executor = safeNsdCallbackExecutor,
                    onResolved = { hosts, port ->
                        if (!closed.get()) {
                            recordResolved(svcName, isPair, hosts, port)
                        }
                    },
                )
                if (cleanup != null) {
                    val prev = api34Unregisters.put(regKey, cleanup)
                    if (prev != null) {
                        try {
                            prev.invoke()
                        } catch (_: Throwable) {
                        }
                    }
                    if (closed.get()) {
                        api34Unregisters.remove(regKey)?.invoke()
                    }
                    return
                }
            }
            synchronized(legacyLock) {
                if (legacyQueue.size < MAX_PENDING_LEGACY_RESOLVES) {
                    legacyQueue.addLast(info to isPair)
                }
            }
            drainLegacyQueue(mgr)
        }

        fun startListener(mgr: NsdManager, serviceType: String, isPair: Boolean) {
            val listener = object : NsdManager.DiscoveryListener {
                override fun onStartDiscoveryFailed(type: String, errorCode: Int) {
                }

                override fun onStopDiscoveryFailed(type: String, errorCode: Int) {
                }

                override fun onDiscoveryStarted(regType: String) {
                }

                override fun onDiscoveryStopped(type: String) {
                }

                override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                    if (closed.get()) return
                    resolveFound(mgr, serviceInfo, isPair)
                }

                override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                    if (closed.get()) return
                    removeService(serviceInfo.serviceName.orEmpty(), isPair)
                }
            }
            try {
                mgr.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener)
                activeListeners.add(listener)
            } catch (_: Throwable) {
            }
        }

        val closeable = Closeable {
            if (!closed.compareAndSet(false, true)) return@Closeable
            try {
                timeoutFutureRef.getAndSet(null)?.cancel(false)
            } catch (_: Throwable) {
            }
            if (nsdManager != null) {
                for (l in activeListeners) {
                    try {
                        nsdManager.stopServiceDiscovery(l)
                    } catch (_: Throwable) {
                    }
                }
            }
            activeListeners.clear()
            for (k in api34Unregisters.keys.toList()) {
                api34Unregisters.remove(k)?.let {
                    try {
                        it.invoke()
                    } catch (_: Throwable) {
                    }
                }
            }
            synchronized(legacyLock) {
                legacyQueue.clear()
            }
            CatLinkDiagLogger.log("INFO", "AdbWatch", "Stopped live wireless ADB pairing watcher")
        }

        // Seed tcpip 5555 probe asynchronously and start bounded NSD watchers
        Thread({
            if (!closed.get()) {
                val open = probeLoopbackPortOpen(DEFAULT_TCPIP_PORT, 350)
                tcpip5555OpenRef.set(open)
                if (open) publishSnapshot(null)
            }
        }, "catlink-adb-watch-5555").apply {
            isDaemon = true
            start()
        }

        if (nsdManager != null) {
            startListener(nsdManager, SERVICE_TYPE_ADB_PAIRING, isPair = true)
            startListener(nsdManager, SERVICE_TYPE_ADB_CONNECT, isPair = false)
        }

        val scheduledTimeout = try {
            watcherScheduler.schedule({ closeable.close() }, boundedDurationMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            null
        }
        timeoutFutureRef.set(scheduledTimeout)
        if (closed.get()) {
            timeoutFutureRef.getAndSet(null)?.cancel(false)
        }

        CatLinkDiagLogger.log("INFO", "AdbWatch", "Started live wireless ADB pairing watcher (${boundedDurationMs}ms max)")
        return closeable
    }

    fun cachedSnapshot(context: Context): AdbDiscoverySnapshot {
        val existing = latestSnapshot
        if (existing != null) return existing
        return AdbDiscoverySnapshot(
            connectPorts = emptyList(),
            pairPorts = emptyList(),
            tcpip5555Open = false,
            bestConnectPort = null,
            bestPairPort = null,
            scannedAtMs = 0L,
            hasWifi = isWifiActive(context.applicationContext),
            error = null,
            adbAuthTimeoutMs = readAdbAllowedConnectionTimeMs(context.applicationContext),
        )
    }

    fun cachedSnapshotJson(context: Context): JSONObject = cachedSnapshot(context).toJson()

    fun openWirelessDebuggingSettings(context: Context): Boolean {
        val intents = listOf(
            Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS),
            Intent(Settings.ACTION_SETTINGS),
        )
        for (intent in intents) {
            try {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
                return true
            } catch (_: Throwable) {
            }
        }
        return false
    }

    private fun isWifiActive(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val active = cm?.activeNetwork
            val caps = if (cm != null && active != null) cm.getNetworkCapabilities(active) else null
            caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ?: RelayPushService.hasWifiTransport
        } catch (_: Throwable) {
            RelayPushService.hasWifiTransport
        }
    }

    @Suppress("DEPRECATION")
    private fun extractHostsCompat(info: NsdServiceInfo): List<String> {
        val out = ArrayList<String>(2)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                for (addr in info.hostAddresses) {
                    val h = addr.hostAddress?.trim().orEmpty()
                    if (h.isNotEmpty()) out.add(h)
                }
            } catch (_: Throwable) {
            }
        }
        if (out.isEmpty()) {
            try {
                val hostAddr = info.host?.hostAddress?.trim().orEmpty()
                if (hostAddr.isNotEmpty()) out.add(hostAddr)
            } catch (_: Throwable) {
            }
        }
        return out
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun tryRegisterApi34ServiceInfoCallback(
        nsdManager: NsdManager,
        serviceInfo: NsdServiceInfo,
        executor: java.util.concurrent.Executor,
        onResolved: (List<String>, Int) -> Unit,
    ): (() -> Unit)? {
        val unregistered = AtomicBoolean(false)
        val callback = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
            }

            override fun onServiceUpdated(updatedInfo: NsdServiceInfo) {
                val hosts = extractHostsCompat(updatedInfo)
                onResolved(hosts, updatedInfo.port)
            }

            override fun onServiceLost() {
            }

            override fun onServiceInfoCallbackUnregistered() {
                unregistered.set(true)
            }
        }
        return try {
            nsdManager.registerServiceInfoCallback(serviceInfo, executor, callback)
            val cleanup: () -> Unit = {
                if (unregistered.compareAndSet(false, true)) {
                    try {
                        nsdManager.unregisterServiceInfoCallback(callback)
                    } catch (_: Throwable) {
                    }
                }
            }
            cleanup
        } catch (_: Throwable) {
            null
        }
    }
}
