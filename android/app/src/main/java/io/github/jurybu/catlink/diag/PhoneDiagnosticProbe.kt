package io.github.jurybu.catlink.diag

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.PowerManager
import io.github.jurybu.catlink.BuildConfig
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import io.github.jurybu.catlink.CatLinkRelayCrypto
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayEndpoint
import io.github.jurybu.catlink.RelayPushService
import io.github.jurybu.catlink.adb.AdbAuthorizationManager
import io.github.jurybu.catlink.adb.WirelessAdbDiscovery
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Read-only, bounded-timeout phone network & cloud-array diagnostic probe.
 *
 * Strictly aligns proof verification with `mcps/cloud-relay/src/gateway/diagnostics-store.mjs`
 * and dynamically derives all cloud relay probe targets from [RelayConfigStore.loadConnectionConfig].
 */
object PhoneDiagnosticProbe {

    const val OP_PHONE_DIAG_REQUEST = "catlink_phone_diag_request"
    val DEFAULT_DNS_HOSTS: List<String> = listOf("dns.alidns.com", "github.com")

    private const val MAX_DNS_HOSTS = 16
    private const val MAX_HOST_LEN = 253
    private const val TOTAL_PROBE_BUDGET_MS = 4_200L
    private const val PER_DNS_TIMEOUT_MS = 1_200L
    private const val PER_NODE_TCP_TIMEOUT_MS = 1_200
    private const val MAX_HANDLED_REQUEST_IDS = 64
    private const val ANONYMOUS_COOLDOWN_MS = 2_500L
    private const val MAX_PROBE_LOGS_TAIL_BYTES = 64 * 1024

    private val DNS_HOST_REGEX = Regex("^[a-z0-9._-]+$")
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    data class PhoneDiagRequest(
        val requestId: String,
        val fromMachine: String,
        val dnsHosts: List<String>,
        val requestedAtMs: Long,
    )

    private val dedupeLock = Any()
    private val handledRequestIds = LinkedHashSet<String>()
    private var lastRemoteRunAtMs: Long = 0L
    private val remoteProbeRunning = AtomicBoolean(false)
    private val probeExecutor = Executors.newFixedThreadPool(8) { r ->
        Thread(r, "catlink-diag-probe").apply { isDaemon = true }
    }

    private fun optNonNullString(obj: JSONObject, key: String): String {
        val raw = obj.opt(key)
        return if (raw is String) raw.trim() else ""
    }

    private val uploadClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()
    }

    /**
     * Normalizes DNS probe hostnames: lowercase, allow only `^[a-z0-9._-]+$`, max 253 chars,
     * deduplicated, capped at 16 entries. Preserves an empty input list so signature callers
     * never silently inject defaults prior to verification.
     */
    fun sanitizeDnsHosts(raw: List<String>): List<String> {
        val out = ArrayList<String>(minOf(raw.size, MAX_DNS_HOSTS))
        val seen = HashSet<String>()
        for (entry in raw) {
            if (out.size >= MAX_DNS_HOSTS) break
            val clean = entry.trim().lowercase(Locale.ROOT)
            if (clean.isEmpty() || clean.length > MAX_HOST_LEN || !DNS_HOST_REGEX.matches(clean)) {
                continue
            }
            if (seen.add(clean)) {
                out.add(clean)
            }
        }
        return out
    }

    fun parseDiagRequest(meta: JSONObject): PhoneDiagRequest? {
        val requestId = meta.optString("request_id", "").trim()
        if (requestId.isEmpty()) return null
        val fromMachine = meta.optString("from_machine", "").trim()
        val rawRequestedAt = meta.opt("requested_at_ms") as? Number ?: return null
        val requestedAtMs = rawRequestedAt.toLong()
        val rawArr = meta.optJSONArray("dns_hosts")
        if (rawArr != null && rawArr.length() > 32) return null
        val dnsHosts = ArrayList<String>()
        if (rawArr != null) {
            for (i in 0 until rawArr.length()) {
                val item = rawArr.opt(i)
                if (item is String) {
                    dnsHosts.add(item)
                } else if (item != null && item != JSONObject.NULL) {
                    dnsHosts.add(item.toString())
                }
            }
        }
        return PhoneDiagRequest(
            requestId = requestId,
            fromMachine = fromMachine,
            dnsHosts = dnsHosts,
            requestedAtMs = requestedAtMs,
        )
    }

    fun verifyDiagRequestProof(authToken: String, meta: JSONObject): Boolean {
        if (authToken.isBlank()) return false
        val req = parseDiagRequest(meta) ?: return false
        val provided = optNonNullString(meta, "sync_proof_v2")
            .ifBlank { optNonNullString(meta, "sync_proof") }
        if (provided.isEmpty()) return false

        val expected = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = OP_PHONE_DIAG_REQUEST,
            entityId = "phone_diag",
            versionToken = req.requestId,
            payloadFields = mapOf(
                "from_machine" to req.fromMachine,
                "dns_hosts" to req.dnsHosts,
                "requested_at_ms" to req.requestedAtMs,
            ),
        )
        return CatLinkRelayCrypto.constantTimeHexEquals(provided, expected)
    }

    fun buildProbeUploadBodyJson(
        deviceId: String,
        appVersion: String,
        versionCode: Int,
        sdkInt: Int,
        model: String,
        requestId: String,
        probe: JSONObject,
        recentLogsTail: String,
    ): String {
        val cleanReqId = requestId.trim()
        val reason = if (cleanReqId.isNotEmpty()) "phone_diag_$cleanReqId" else "phone_diag_self"
        val redactedLogs = CatLinkNativeHelpers.redactSensitiveText(recentLogsTail, preserveNewlines = true)
        val boundedLogs = String(
            CatLinkNativeHelpers.truncateUtf8Tail(
                bytes = redactedLogs.toByteArray(Charsets.UTF_8),
                maxBytes = MAX_PROBE_LOGS_TAIL_BYTES,
                keepTailBytes = MAX_PROBE_LOGS_TAIL_BYTES,
            ),
            Charsets.UTF_8,
        ).trim().ifBlank { "(phone diagnostic probe)" }

        return JSONObject()
            .put("request_id", cleanReqId)
            .put("device_id", deviceId.trim().ifBlank { "unknown-device" })
            .put("platform", "android")
            .put("app_version", appVersion.trim().ifBlank { "unknown" })
            .put("version_code", versionCode)
            .put("sdk", sdkInt)
            .put("model", model.trim().ifBlank { "Android" })
            .put("reason", reason)
            .put("probe", probe)
            .put("logs", boundedLogs)
            .toString()
    }

    fun collectProbeSnapshotJson(
        context: Context,
        dnsHosts: List<String> = DEFAULT_DNS_HOSTS,
        fromMachine: String = "self",
        requestId: String = "",
    ): String {
        val appCtx = context.applicationContext
        val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TOTAL_PROBE_BUDGET_MS)
        val effectiveHosts = sanitizeDnsHosts(dnsHosts).ifEmpty { DEFAULT_DNS_HOSTS }
        val store = RelayConfigStore(appCtx)
        val connConfig = store.loadConnectionConfig()
        val cloudEndpoints = connConfig.cloudRpcEndpoints()

        val networkObj = collectNetworkSection(appCtx)
        val powerObj = collectPowerSection(appCtx, store)

        val cachedAdb = WirelessAdbDiscovery.cachedSnapshot(appCtx)
        val needAdbScan = cachedAdb.scannedAtMs == 0L ||
            (System.currentTimeMillis() - cachedAdb.scannedAtMs) > 30_000L

        val dnsResults = JSONArray()
        val nodeResults = JSONArray()
        val adbFuture: Future<Unit>? = if (needAdbScan) {
            probeExecutor.submit(Callable {
                try {
                    WirelessAdbDiscovery.discoverOnceSync(appCtx, 1_000L)
                } catch (_: Throwable) {
                }
                Unit
            })
        } else {
            null
        }
        val dnsFutures = ArrayList<Pair<String, Future<JSONObject>>>(effectiveHosts.size)
        for (host in effectiveHosts) {
            val fut = probeExecutor.submit(Callable { runSingleDnsProbe(host) })
            dnsFutures.add(host to fut)
        }

        val nodeFutures = ArrayList<Pair<ParsedNodeTarget, Future<JSONObject>>>(cloudEndpoints.size)
        for (ep in cloudEndpoints) {
            val target = parseEndpointTarget(ep)
            val fut = probeExecutor.submit(Callable { runSingleNodeTcpProbe(target) })
            nodeFutures.add(target to fut)
        }

        for ((host, fut) in dnsFutures) {
            val remainingMs = remainingBudgetMs(deadlineNs)
            val waitMs = minOf(PER_DNS_TIMEOUT_MS, remainingMs)
            val item = try {
                if (waitMs <= 0L) {
                    fut.cancel(true)
                    JSONObject()
                        .put("host", host)
                        .put("ok", false)
                        .put("ips", JSONArray())
                        .put("latency_ms", PER_DNS_TIMEOUT_MS)
                        .put("error", "budget_exceeded")
                } else {
                    fut.get(waitMs, TimeUnit.MILLISECONDS)
                }
            } catch (_: Throwable) {
                fut.cancel(true)
                JSONObject()
                    .put("host", host)
                    .put("ok", false)
                    .put("ips", JSONArray())
                    .put("latency_ms", waitMs.coerceAtLeast(0L))
                    .put("error", "timeout")
            }
            dnsResults.put(item)
        }

        for ((target, fut) in nodeFutures) {
            val remainingMs = remainingBudgetMs(deadlineNs)
            val waitMs = minOf(PER_NODE_TCP_TIMEOUT_MS.toLong(), remainingMs)
            val item = try {
                if (waitMs <= 0L) {
                    fut.cancel(true)
                    buildNodeProbeJson(
                        target = target,
                        reachable = false,
                        rttMs = PER_NODE_TCP_TIMEOUT_MS.toLong(),
                        error = "budget_exceeded",
                    )
                } else {
                    fut.get(waitMs, TimeUnit.MILLISECONDS)
                }
            } catch (_: Throwable) {
                fut.cancel(true)
                buildNodeProbeJson(
                    target = target,
                    reachable = false,
                    rttMs = waitMs.coerceAtLeast(0L),
                    error = "timeout",
                )
            }
            nodeResults.put(item)
        }

        if (adbFuture != null) {
            val remainingMs = remainingBudgetMs(deadlineNs)
            val waitMs = minOf(1_200L, remainingMs)
            if (waitMs > 0L) {
                try {
                    adbFuture.get(waitMs, TimeUnit.MILLISECONDS)
                } catch (_: Throwable) {
                    adbFuture.cancel(true)
                }
            } else {
                adbFuture.cancel(true)
            }
        }

        val adbObj = collectAdbSection(appCtx)

        val connState = try {
            JSONObject(RelayPushService.getConnectionStateJson())
        } catch (_: Throwable) {
            JSONObject()
        }
        val cloudArrayObj = JSONObject()
            .put("active_mode", connState.optString("mode", "offline"))
            .put("lan_connected", connState.optBoolean("lan_connected", false))
            .put("cloud_5g_connected", connState.optBoolean("cloud_5g_connected", false))
            .put("endpoints_count", cloudEndpoints.size)
            .put("total_nodes", cloudEndpoints.size)
            .put("node_probes", nodeResults)
            .put("nodes", JSONArray(nodeResults.toString()))

        return JSONObject()
            .put("network", networkObj)
            .put("dns_probes", dnsResults)
            .put("cloud_array", cloudArrayObj)
            .put("power", powerObj)
            .put("adb", adbObj)
            .put("collected_at_ms", System.currentTimeMillis())
            .put("request_id", requestId.trim())
            .put("from_machine", fromMachine.trim().ifBlank { "self" })
            .toString()
    }

    fun handleRemoteDiagRequestAsync(
        context: Context,
        data: JSONObject,
        source: String,
    ) {
        val appCtx = context.applicationContext
        val requestId = data.optString("request_id", "").trim()
        val fromMachine = data.optString("from_machine", "").trim().ifBlank {
            source.trim().ifBlank { "remote" }
        }
        val rawHosts = ArrayList<String>()
        val hostsArr = data.optJSONArray("dns_hosts")
        if (hostsArr != null) {
            val cappedLen = minOf(hostsArr.length(), MAX_DNS_HOSTS * 2)
            for (i in 0 until cappedLen) {
                val host = hostsArr.optString(i, "").trim()
                if (host.isNotEmpty()) rawHosts.add(host)
            }
        }

        val nowMs = System.currentTimeMillis()
        val requestedAtMs = data.optLong("requested_at_ms", 0L)
        if (requestedAtMs > 0L && (nowMs - requestedAtMs) > 120_000L) {
            CatLinkDiagLogger.log("INFO", "PhoneDiag", "Ignored stale remote diag request id=$requestId ageMs=${nowMs - requestedAtMs}")
            return
        }
        val accepted = synchronized(dedupeLock) {
            if (requestId.isNotEmpty()) {
                if (handledRequestIds.contains(requestId) || (nowMs - lastRemoteRunAtMs) < 1_500L) {
                    false
                } else {
                    while (handledRequestIds.size >= MAX_HANDLED_REQUEST_IDS) {
                        val oldest = handledRequestIds.iterator().next()
                        handledRequestIds.remove(oldest)
                    }
                    handledRequestIds.add(requestId)
                    lastRemoteRunAtMs = nowMs
                    true
                }
            } else {
                if (nowMs - lastRemoteRunAtMs < ANONYMOUS_COOLDOWN_MS) {
                    false
                } else {
                    lastRemoteRunAtMs = nowMs
                    true
                }
            }
        }
        if (!accepted) return
        if (!remoteProbeRunning.compareAndSet(false, true)) {
            CatLinkDiagLogger.log("INFO", "PhoneDiag", "Skipped concurrent remote diag request id=$requestId")
            return
        }

        Thread({
            try {
                val port = RelayPushService.localBridgePort
                if (port <= 0) {
                    CatLinkDiagLogger.log("WARN", "PhoneDiag", "Skipped remote diag upload: localBridgePort=$port")
                    return@Thread
                }
                val cfg = RelayConfigStore(appCtx).loadConnectionConfig()
                if (cfg.authToken.isBlank()) return@Thread

                val probeRaw = collectProbeSnapshotJson(
                    context = appCtx,
                    dnsHosts = sanitizeDnsHosts(rawHosts),
                    fromMachine = fromMachine,
                    requestId = requestId,
                )
                val probeObj = JSONObject(probeRaw)
                val deviceId = CatLinkDiagLogger.resolveDeviceId(appCtx)
                val reportReason = if (requestId.isNotEmpty()) "phone_diag_$requestId" else "phone_diag_remote"
                val recentLogsTail = try {
                    val reportJson = CatLinkDiagLogger.buildReportJson(
                        reason = reportReason,
                        versionName = BuildConfig.VERSION_NAME,
                        versionCode = BuildConfig.VERSION_CODE,
                        sdkInt = Build.VERSION.SDK_INT,
                        model = Build.MODEL ?: "Android",
                        deviceId = deviceId,
                    )
                    JSONObject(reportJson).optString("logs", "")
                } catch (_: Throwable) {
                    ""
                }

                val uploadBody = buildProbeUploadBodyJson(
                    deviceId = deviceId,
                    appVersion = BuildConfig.VERSION_NAME,
                    versionCode = BuildConfig.VERSION_CODE,
                    sdkInt = Build.VERSION.SDK_INT,
                    model = Build.MODEL ?: "Android",
                    requestId = requestId,
                    probe = probeObj,
                    recentLogsTail = recentLogsTail,
                )
                val req = Request.Builder()
                    .url("http://127.0.0.1:$port/api/v1/diagnostics/client-logs")
                    .header("Authorization", "Bearer ${cfg.authToken}")
                    .post(uploadBody.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
                uploadClient.newCall(req).execute().use { resp ->
                    CatLinkDiagLogger.log(
                        "INFO",
                        "PhoneDiag",
                        "Uploaded phone diag probe HTTP ${resp.code} requestId=${requestId.ifBlank { "none" }} source=$source"
                    )
                }
            } catch (t: Throwable) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "PhoneDiag",
                    "Remote phone diag failed: ${t.javaClass.simpleName}: ${t.message ?: "err"}"
                )
            } finally {
                remoteProbeRunning.set(false)
            }
        }, "catlink-phone-diag-upload").apply {
            isDaemon = true
            start()
        }
    }

    private fun remainingBudgetMs(deadlineNs: Long): Long {
        val remainNs = deadlineNs - System.nanoTime()
        return if (remainNs <= 0L) 0L else TimeUnit.NANOSECONDS.toMillis(remainNs)
    }

    private fun collectNetworkSection(context: Context): JSONObject {
        var hasWifi = RelayPushService.hasWifiTransport
        var hasCellular = RelayPushService.hasCellularTransport
        var hasVpn = false
        var validated = false
        var metered = false
        val activeTransports = JSONArray()
        val dnsServers = JSONArray()
        var proxyHost: String? = null
        var proxyPort: Int = -1

        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val active = cm?.activeNetwork
            val caps = if (cm != null && active != null) cm.getNetworkCapabilities(active) else null
            val linkProps = if (cm != null && active != null) cm.getLinkProperties(active) else null

            if (caps != null) {
                hasWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                hasCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                hasVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                metered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)

                if (hasWifi) activeTransports.put("wifi")
                if (hasCellular) activeTransports.put("cellular")
                if (hasVpn) activeTransports.put("vpn")
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) activeTransports.put("ethernet")
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)) activeTransports.put("bluetooth")
            } else if (cm != null) {
                metered = cm.isActiveNetworkMetered
            }

            if (linkProps != null) {
                for (dns in linkProps.dnsServers) {
                    val addr = dns.hostAddress?.substringBefore('%')?.trim().orEmpty()
                    if (addr.isNotEmpty()) dnsServers.put(addr)
                }
                val hp = linkProps.httpProxy
                val hpHost = hp?.host?.trim().orEmpty()
                if (hp != null && hpHost.isNotEmpty()) {
                    proxyHost = hpHost
                    proxyPort = hp.port
                }
            }
        } catch (_: Throwable) {
        }

        if (proxyHost.isNullOrBlank()) {
            val sysHost = try {
                System.getProperty("http.proxyHost")?.trim().orEmpty()
            } catch (_: Throwable) {
                ""
            }
            if (sysHost.isNotEmpty()) {
                proxyHost = sysHost
                proxyPort = try {
                    System.getProperty("http.proxyPort")?.trim()?.toIntOrNull() ?: -1
                } catch (_: Throwable) {
                    -1
                }
            }
        }

        return JSONObject()
            .put("has_wifi", hasWifi)
            .put("has_cellular", hasCellular)
            .put("has_vpn", hasVpn)
            .put("validated", validated)
            .put("metered", metered)
            .put("active_transports", activeTransports)
            .put("dns_servers", dnsServers)
            .put("proxy_host", proxyHost ?: JSONObject.NULL)
            .put("proxy_port", if (proxyPort > 0) proxyPort else JSONObject.NULL)
    }

    private fun collectPowerSection(context: Context, store: RelayConfigStore): JSONObject {
        val ignoringBatteryOpt = try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
        } catch (_: Throwable) {
            false
        }
        val bgKeepAlive = try {
            store.loadBackgroundKeepAlive()
        } catch (_: Throwable) {
            false
        }
        return JSONObject()
            .put("ignoring_battery_optimizations", ignoringBatteryOpt)
            .put("background_keep_alive", bgKeepAlive)
    }

    private fun collectAdbSection(context: Context): JSONObject {
        val discoveryJson = try {
            WirelessAdbDiscovery.cachedSnapshotJson(context)
        } catch (_: Throwable) {
            JSONObject()
        }
        val sessionJson = try {
            AdbAuthorizationManager.getActiveSessionSummaryJson()
        } catch (_: Throwable) {
            JSONObject()
        }
        val merged = JSONObject()
        val it = sessionJson.keys()
        while (it.hasNext()) {
            val k = it.next()
            merged.put(k, sessionJson.opt(k))
        }
        merged.put("discovery", discoveryJson)
        merged.put("connect_ports", discoveryJson.optJSONArray("connect_ports") ?: JSONArray())
        merged.put("pair_ports", discoveryJson.optJSONArray("pair_ports") ?: JSONArray())
        merged.put("best_connect_port", discoveryJson.opt("best_connect_port") ?: JSONObject.NULL)
        merged.put("best_pair_port", discoveryJson.opt("best_pair_port") ?: JSONObject.NULL)
        merged.put("tcpip_5555_open", discoveryJson.optBoolean("tcpip_5555_open", false))
        val discErr = discoveryJson.opt("error")
        if (discErr != null && discErr != JSONObject.NULL) {
            merged.put("error", discErr)
        }
        return merged
    }

    private fun runSingleDnsProbe(host: String): JSONObject {
        val startNs = System.nanoTime()
        return try {
            val addrs = InetAddress.getAllByName(host)
            val latencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs).coerceAtLeast(0L)
            val ips = JSONArray()
            val seen = LinkedHashSet<String>()
            for (addr in addrs) {
                val ip = addr.hostAddress?.substringBefore('%')?.trim().orEmpty()
                if (ip.isNotEmpty() && seen.add(ip)) {
                    ips.put(ip)
                }
            }
            JSONObject()
                .put("host", host)
                .put("ok", seen.isNotEmpty())
                .put("ips", ips)
                .put("latency_ms", latencyMs)
        } catch (t: Throwable) {
            val latencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs).coerceAtLeast(0L)
            JSONObject()
                .put("host", host)
                .put("ok", false)
                .put("ips", JSONArray())
                .put("latency_ms", latencyMs)
                .put("error", t.message?.take(120)?.ifBlank { null } ?: t.javaClass.simpleName)
        }
    }

    private data class ParsedNodeTarget(
        val nodeId: String,
        val label: String,
        val host: String,
        val port: Int,
    )

    private fun parseEndpointTarget(ep: RelayEndpoint): ParsedNodeTarget {
        var host = ""
        var port = 443
        try {
            val uri = URI(ep.url.trim())
            host = uri.host?.trim().orEmpty()
            port = if (uri.port in 1..65535) {
                uri.port
            } else if (uri.scheme.equals("http", ignoreCase = true)) {
                80
            } else {
                443
            }
        } catch (_: Throwable) {
        }
        if (host.isEmpty()) {
            val cleaned = ep.url.trim()
                .replaceFirst(Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://"), "")
                .substringBefore('/')
            if (cleaned.startsWith("[")) {
                host = cleaned.substringAfter('[').substringBefore(']')
                val after = cleaned.substringAfter("]:", "")
                after.toIntOrNull()?.takeIf { it in 1..65535 }?.let { port = it }
            } else {
                val colon = cleaned.lastIndexOf(':')
                if (colon > 0) {
                    host = cleaned.substring(0, colon)
                    cleaned.substring(colon + 1).toIntOrNull()?.takeIf { it in 1..65535 }?.let { port = it }
                } else {
                    host = cleaned
                }
            }
        }
        return ParsedNodeTarget(
            nodeId = ep.nodeId.trim(),
            label = ep.label.trim(),
            host = host.trim(),
            port = port,
        )
    }

    private fun runSingleNodeTcpProbe(target: ParsedNodeTarget): JSONObject {
        if (target.host.isEmpty() || target.port !in 1..65535) {
            return buildNodeProbeJson(target, reachable = false, rttMs = 0L, error = "invalid_endpoint")
        }
        val startNs = System.nanoTime()
        return try {
            Socket().use { sock ->
                sock.connect(InetSocketAddress(target.host, target.port), PER_NODE_TCP_TIMEOUT_MS)
            }
            val rttMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs).coerceAtLeast(0L)
            buildNodeProbeJson(target, reachable = true, rttMs = rttMs, error = null)
        } catch (t: Throwable) {
            val rttMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs).coerceAtLeast(0L)
            val err = t.message?.take(120)?.ifBlank { null } ?: t.javaClass.simpleName
            buildNodeProbeJson(target, reachable = false, rttMs = rttMs, error = err)
        }
    }

    private fun buildNodeProbeJson(
        target: ParsedNodeTarget,
        reachable: Boolean,
        rttMs: Long,
        error: String?,
    ): JSONObject {
        val obj = JSONObject()
            .put("node_id", target.nodeId)
            .put("label", target.label)
            .put("host", target.host)
            .put("port", target.port)
            .put("reachable", reachable)
            .put("rtt_ms", rttMs)
        if (!error.isNullOrBlank()) {
            obj.put("error", error)
        }
        return obj
    }
}
