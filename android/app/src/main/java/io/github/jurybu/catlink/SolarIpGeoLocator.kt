package io.github.jurybu.catlink

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.util.Locale
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.floor

/**
 * Permission-free coarse IP geolocation probe with domestic-direct priority.
 *
 * Designed solely to feed local astronomical sunrise/sunset theme calculation.
 * Public IP addresses are never stored, returned, or logged.
 */
object SolarIpGeoLocator {

    private const val USER_AGENT = "CatLink/0.4.4"
    private const val MAX_RESPONSE_BYTES = 64 * 1024
    private const val MAX_PLACE_TEXT_CHARS = 64
    internal const val MAX_REQUEST_ID_LEN = 128
    internal const val MAX_PENDING_CALLBACKS = 16
    internal const val TOTAL_BUDGET_MS = 8500L
    internal const val MIN_TIER_REMAINING_MS = 400L
    private const val CONNECT_TIMEOUT_MS = 2000L
    private const val READ_TIMEOUT_MS = 2500L
    private const val SINGLE_CALL_TIMEOUT_MS = 2500L

    private const val URL_BILIBILI = "https://api.live.bilibili.com/xlive/web-room/v1/index/getIpInfo"
    private const val URL_IP9 = "https://ip9.com.cn/get"
    private const val URL_TENCENT = "https://r.inews.qq.com/api/ip2city"
    private const val URL_PCONLINE = "https://whois.pconline.com.cn/ipJson.jsp?json=true"
    private const val URL_IPWHO = "https://ipwho.is/"
    private const val URL_GEOJS = "https://get.geojs.io/v1/ip/geo.json"

    private const val SOURCE_BILIBILI = "bilibili"
    private const val SOURCE_IP9 = "ip9"
    private const val SOURCE_TENCENT = "tencent"
    private const val SOURCE_PCONLINE = "pconline"
    private const val SOURCE_IPWHO = "ipwho"
    private const val SOURCE_GEOJS = "geojs"

    private const val ERROR_ALL_FAILED = "所有位置探测源均不可用，请检查网络连接"
    private const val ERROR_BUDGET_TIMEOUT = "位置探测超时，请检查网络连接"
    private const val ERROR_UNEXPECTED = "位置探测发生异常，请稍后重试"

    private val PLACEHOLDER_VALUES = setOf(
        "null",
        "none",
        "unknown",
        "n/a",
        "na",
        "-",
        "--",
        "0",
        "未知",
        "保留地址",
        "局域网",
        "内网ip",
        "本机地址",
    )

    data class SolarGeoResult(
        val ok: Boolean,
        val latitude: Double?,
        val longitude: Double?,
        val city: String,
        val region: String,
        val country: String,
        val source: String,
        val fetchedAtMs: Long,
        val error: String?,
    ) {
        fun hasCoordinates(): Boolean = latitude != null && longitude != null

        fun toJson(): JSONObject {
            return JSONObject()
                .put("ok", ok)
                .put("latitude", latitude ?: JSONObject.NULL)
                .put("longitude", longitude ?: JSONObject.NULL)
                .put("city", city)
                .put("region", region)
                .put("country", country)
                .put("source", source)
                .put("fetched_at_ms", fetchedAtMs)
                .put("error", error ?: JSONObject.NULL)
        }

        companion object {
            fun success(
                latitude: Double?,
                longitude: Double?,
                city: String,
                region: String,
                country: String,
                source: String,
                fetchedAtMs: Long = System.currentTimeMillis(),
            ): SolarGeoResult = SolarGeoResult(
                ok = true,
                latitude = latitude,
                longitude = longitude,
                city = city,
                region = region,
                country = country,
                source = source,
                fetchedAtMs = fetchedAtMs,
                error = null,
            )

            fun failure(
                error: String = ERROR_ALL_FAILED,
                fetchedAtMs: Long = System.currentTimeMillis(),
            ): SolarGeoResult = SolarGeoResult(
                ok = false,
                latitude = null,
                longitude = null,
                city = "",
                region = "",
                country = "",
                source = "",
                fetchedAtMs = fetchedAtMs,
                error = error,
            )
        }
    }

    private sealed class CoordValue {
        data class Present(val value: Double) : CoordValue()
        object Missing : CoordValue()
        object Invalid : CoordValue()
    }

    private sealed class CoordPair {
        data class Valid(val latitude: Double, val longitude: Double) : CoordPair()
        object Absent : CoordPair()
        object Invalid : CoordPair()
    }

    private data class PendingRequest(
        val requestId: String,
        val onResult: (String, SolarGeoResult) -> Unit,
    )

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .callTimeout(SINGLE_CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    private val geoExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-solar-geo").apply {
            isDaemon = true
        }
    }

    private val pendingLock = Any()
    private val pendingQueue = ArrayList<PendingRequest>()
    private var inFlight = false

    /**
     * Validates and trims an incoming JS bridge requestId against a strict allowlist:
     * non-empty, length <= 128, characters strictly in [a-zA-Z0-9_.:-].
     */
    fun normalizeValidRequestId(requestId: String?): String? {
        val clean = requestId?.trim().orEmpty()
        if (clean.isEmpty() || clean.length > MAX_REQUEST_ID_LEN) return null
        for (ch in clean) {
            val allowed = (ch in 'a'..'z') ||
                (ch in 'A'..'Z') ||
                (ch in '0'..'9') ||
                ch == '_' ||
                ch == '.' ||
                ch == ':' ||
                ch == '-'
            if (!allowed) return null
        }
        return clean
    }

    /**
     * Runs a probe on a dedicated daemon worker thread and coalesces concurrent requests.
     *
     * Return contract:
     * - Returns `true` iff this caller is guaranteed exactly one asynchronous `onResult` callback.
     * - Returns `false` when rejected (queue overflow or executor rejection) and never invokes
     *   the current caller's `onResult`.
     */
    fun fetchLocationAsync(
        requestId: String,
        onResult: (String, SolarGeoResult) -> Unit,
    ): Boolean = fetchLocationAsyncWith(
        requestId = requestId,
        fetcher = { fetchLocation() },
        onResult = onResult,
    )

    internal fun fetchLocationAsyncWith(
        requestId: String,
        fetcher: () -> SolarGeoResult,
        executor: Executor = geoExecutor,
        onResult: (String, SolarGeoResult) -> Unit,
    ): Boolean {
        val currentRequest = PendingRequest(requestId, onResult)
        val shouldStartWorker: Boolean
        var overflow = false
        synchronized(pendingLock) {
            if (pendingQueue.size >= MAX_PENDING_CALLBACKS) {
                overflow = true
                shouldStartWorker = false
            } else {
                pendingQueue.add(currentRequest)
                if (inFlight) {
                    shouldStartWorker = false
                } else {
                    inFlight = true
                    shouldStartWorker = true
                }
            }
        }

        if (overflow) {
            return false
        }

        if (!shouldStartWorker) {
            return true
        }

        try {
            executor.execute {
                var result: SolarGeoResult = SolarGeoResult.failure(ERROR_UNEXPECTED)
                var oom: OutOfMemoryError? = null
                try {
                    result = fetcher()
                } catch (t: Throwable) {
                    result = SolarGeoResult.failure(ERROR_UNEXPECTED)
                    if (t is OutOfMemoryError) {
                        oom = t
                    }
                } finally {
                    deliverAndDrain(result)
                }
                if (oom != null) {
                    throw oom
                }
            }
            return true
        } catch (t: Throwable) {
            val otherBatch: List<PendingRequest> = synchronized(pendingLock) {
                try {
                    pendingQueue.filter { it !== currentRequest }
                } finally {
                    pendingQueue.clear()
                    inFlight = false
                }
            }
            if (otherBatch.isNotEmpty()) {
                deliverBatch(otherBatch, SolarGeoResult.failure(ERROR_UNEXPECTED))
            }
            if (t is OutOfMemoryError) {
                throw t
            }
            return false
        }
    }

    private fun deliverAndDrain(result: SolarGeoResult) {
        val batch: List<PendingRequest> = synchronized(pendingLock) {
            try {
                ArrayList(pendingQueue)
            } finally {
                pendingQueue.clear()
                inFlight = false
            }
        }
        deliverBatch(batch, result)
    }

    private fun deliverBatch(batch: List<PendingRequest>, result: SolarGeoResult) {
        for (req in batch) {
            try {
                req.onResult(req.requestId, result)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
            }
        }
    }

    /**
     * Executes the multi-tier domestic-first geolocation probe chain synchronously
     * within a strict total deadline budget (default 8.5s).
     *
     * Priority:
     * 1. bilibili -> 2. ip9 (return immediately on valid coordinates; retain domestic city fallback)
     * 3. tencent -> 4. pconline (domestic city/region fallback, avoiding overseas proxy drift)
     * 5. ipwho -> 6. geojs (overseas fallback requiring valid coordinates)
     */
    fun fetchLocation(totalBudgetMs: Long = TOTAL_BUDGET_MS): SolarGeoResult {
        return fetchLocationWithBudget(
            totalBudgetMs = totalBudgetMs,
            nowMsProvider = { System.nanoTime() / 1_000_000L },
        ) { url, charset, remainingMs ->
            val callTimeoutMs = minOf(SINGLE_CALL_TIMEOUT_MS, remainingMs)
            fetchBoundedText(
                url = url,
                defaultCharset = charset,
                callTimeoutMs = callTimeoutMs,
                respectUtf8Header = (url == URL_PCONLINE),
            )
        }
    }

    internal fun fetchLocationWith(
        totalBudgetMs: Long = TOTAL_BUDGET_MS,
        nowMsProvider: () -> Long = { System.nanoTime() / 1_000_000L },
        httpGet: (url: String, charset: Charset) -> String?,
    ): SolarGeoResult {
        return fetchLocationWithBudget(
            totalBudgetMs = totalBudgetMs,
            nowMsProvider = nowMsProvider,
        ) { url, charset, _ ->
            httpGet(url, charset)
        }
    }

    internal fun fetchLocationWithBudget(
        totalBudgetMs: Long = TOTAL_BUDGET_MS,
        nowMsProvider: () -> Long = { System.nanoTime() / 1_000_000L },
        httpGet: (url: String, charset: Charset, remainingMs: Long) -> String?,
    ): SolarGeoResult {
        val safeBudgetMs = totalBudgetMs.coerceAtLeast(0L)
        val deadlineMs = nowMsProvider() + safeBudgetMs
        var domesticCityFallback: SolarGeoResult? = null

        fun remainingOrNull(): Long? {
            val remaining = deadlineMs - nowMsProvider()
            return if (remaining < MIN_TIER_REMAINING_MS) null else remaining
        }

        fun finishOnBudgetExhausted(): SolarGeoResult {
            return domesticCityFallback ?: SolarGeoResult.failure(ERROR_BUDGET_TIMEOUT)
        }

        // Tier 1: bilibili (domestic direct, typically provides coordinates + province/city)
        val rem1 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_BILIBILI, Charsets.UTF_8, rem1)?.let { body ->
            parseBilibili(body)?.let { parsed ->
                if (parsed.hasCoordinates()) {
                    return parsed
                }
                domesticCityFallback = parsed
            }
        }

        // Tier 2: ip9 (domestic direct, provides coordinates + province/city)
        val rem2 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_IP9, Charsets.UTF_8, rem2)?.let { body ->
            parseIp9(body)?.let { parsed ->
                if (parsed.hasCoordinates()) {
                    return parsed
                }
                if (domesticCityFallback == null) {
                    domesticCityFallback = parsed
                }
            }
        }

        // If tier 1 or 2 already yielded a valid domestic Chinese city/region, return it now
        // rather than falling back to overseas endpoints that may drift behind a proxy.
        domesticCityFallback?.let { return it }

        // Tier 3: tencent (domestic city/province only)
        val rem3 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_TENCENT, Charsets.UTF_8, rem3)?.let { body ->
            parseTencent(body)?.let { return it }
        }

        // Tier 4: pconline (domestic city/province only, GB18030 default or explicit UTF-8 header)
        val rem4 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_PCONLINE, gb18030Charset(), rem4)?.let { body ->
            parsePconline(body)?.let { return it }
        }

        // Tier 5: ipwho (overseas fallback, requires valid coordinates)
        val rem5 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_IPWHO, Charsets.UTF_8, rem5)?.let { body ->
            parseIpwho(body)?.let { return it }
        }

        // Tier 6: geojs (overseas fallback, requires valid coordinates)
        val rem6 = remainingOrNull() ?: return finishOnBudgetExhausted()
        httpGet(URL_GEOJS, Charsets.UTF_8, rem6)?.let { body ->
            parseGeojs(body)?.let { return it }
        }

        return SolarGeoResult.failure(ERROR_ALL_FAILED)
    }

    private fun fetchBoundedText(
        url: String,
        defaultCharset: Charset,
        callTimeoutMs: Long = SINGLE_CALL_TIMEOUT_MS,
        respectUtf8Header: Boolean = false,
    ): String? {
        val effectiveTimeoutMs = callTimeoutMs.coerceIn(1L, SINGLE_CALL_TIMEOUT_MS)
        return try {
            val callClient = if (effectiveTimeoutMs < SINGLE_CALL_TIMEOUT_MS) {
                client.newBuilder()
                    .callTimeout(effectiveTimeoutMs, TimeUnit.MILLISECONDS)
                    .build()
            } else {
                client
            }
            val request = Request.Builder()
                .url(url)
                .get()
                .header("User-Agent", USER_AGENT)
                .header("Accept", "application/json, text/plain, */*")
                .build()
            callClient.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val body = resp.body ?: return null
                val declaredLength = body.contentLength()
                if (declaredLength > MAX_RESPONSE_BYTES.toLong()) return null

                val out = ByteArrayOutputStream(minOf(4096, MAX_RESPONSE_BYTES))
                val buf = ByteArray(4096)
                var total = 0
                body.byteStream().use { input ->
                    while (true) {
                        val read = input.read(buf)
                        if (read < 0) break
                        if (read > 0) {
                            total += read
                            if (total > MAX_RESPONSE_BYTES) return null
                            out.write(buf, 0, read)
                        }
                    }
                }
                if (total <= 0) return null
                val resolvedCharset = if (respectUtf8Header) {
                    resolvePconlineCharset(body.contentType()?.charset())
                } else {
                    defaultCharset
                }
                String(out.toByteArray(), resolvedCharset)
            }
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            null
        }
    }

    internal fun resolvePconlineCharset(declaredCharset: Charset?): Charset {
        return if (declaredCharset != null && declaredCharset.name().equals("UTF-8", ignoreCase = true)) {
            Charsets.UTF_8
        } else {
            gb18030Charset()
        }
    }

    internal fun decodePconlineBytes(bytes: ByteArray, declaredCharset: Charset? = null): String {
        return String(bytes, resolvePconlineCharset(declaredCharset))
    }

    internal fun decodeGb18030(bytes: ByteArray): String = String(bytes, gb18030Charset())

    private fun gb18030Charset(): Charset {
        return try {
            Charset.forName("GB18030")
        } catch (_: Throwable) {
            try {
                Charset.forName("GBK")
            } catch (_: Throwable) {
                Charsets.UTF_8
            }
        }
    }

    internal fun parseBilibili(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null
        if (!matchesIntCode(root, "code", 0)) return null
        val data = root.optJSONObject("data") ?: return null

        val coords = parseCoordPair(data.opt("latitude"), data.opt("longitude"))
        if (coords is CoordPair.Invalid) return null

        val country = optCleanPlace(data, "country")
        val region = optCleanPlace(data, "province")
        val city = optCleanPlace(data, "city")

        return when (coords) {
            is CoordPair.Valid -> SolarGeoResult.success(
                latitude = coords.latitude,
                longitude = coords.longitude,
                city = city,
                region = region,
                country = country,
                source = SOURCE_BILIBILI,
                fetchedAtMs = fetchedAtMs,
            )
            CoordPair.Absent -> {
                if (isDomesticCountry(country) && (containsCjk(city) || containsCjk(region))) {
                    SolarGeoResult.success(
                        latitude = null,
                        longitude = null,
                        city = city,
                        region = region,
                        country = country,
                        source = SOURCE_BILIBILI,
                        fetchedAtMs = fetchedAtMs,
                    )
                } else {
                    null
                }
            }
            CoordPair.Invalid -> null
        }
    }

    internal fun parseIp9(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null
        if (!matchesIntCode(root, "ret", 200)) return null
        val data = root.optJSONObject("data") ?: return null

        val latRaw = firstNonNullValue(data, "lat", "latitude")
        val lonRaw = firstNonNullValue(data, "lng", "lon", "longitude")
        val coords = parseCoordPair(latRaw, lonRaw)
        if (coords is CoordPair.Invalid) return null

        val country = optCleanPlace(data, "country")
        val region = optCleanPlace(data, "prov", "province")
        val city = optCleanPlace(data, "city")

        return when (coords) {
            is CoordPair.Valid -> SolarGeoResult.success(
                latitude = coords.latitude,
                longitude = coords.longitude,
                city = city,
                region = region,
                country = country,
                source = SOURCE_IP9,
                fetchedAtMs = fetchedAtMs,
            )
            CoordPair.Absent -> {
                if (isDomesticCountry(country) && (containsCjk(city) || containsCjk(region))) {
                    SolarGeoResult.success(
                        latitude = null,
                        longitude = null,
                        city = city,
                        region = region,
                        country = country,
                        source = SOURCE_IP9,
                        fetchedAtMs = fetchedAtMs,
                    )
                } else {
                    null
                }
            }
            CoordPair.Invalid -> null
        }
    }

    internal fun parseTencent(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null
        if (!matchesIntCode(root, "ret", 0)) return null

        val country = optCleanPlace(root, "country")
        val region = optCleanPlace(root, "province")
        val city = optCleanPlace(root, "city")

        if (!isDomesticCountry(country)) return null
        if (!containsCjk(city) && !containsCjk(region)) return null

        return SolarGeoResult.success(
            latitude = null,
            longitude = null,
            city = city,
            region = region,
            country = country,
            source = SOURCE_TENCENT,
            fetchedAtMs = fetchedAtMs,
        )
    }

    internal fun parsePconline(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null
        val region = optCleanPlace(root, "pro")
        val city = optCleanPlace(root, "city")
        if (!containsCjk(city) && !containsCjk(region)) return null

        return SolarGeoResult.success(
            latitude = null,
            longitude = null,
            city = city,
            region = region,
            country = "",
            source = SOURCE_PCONLINE,
            fetchedAtMs = fetchedAtMs,
        )
    }

    internal fun parseIpwho(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null
        if (root.opt("success") != true) return null

        val coords = parseCoordPair(root.opt("latitude"), root.opt("longitude"))
        if (coords !is CoordPair.Valid) return null

        val country = optCleanPlace(root, "country")
        val region = optCleanPlace(root, "region")
        val city = optCleanPlace(root, "city")

        return SolarGeoResult.success(
            latitude = coords.latitude,
            longitude = coords.longitude,
            city = city,
            region = region,
            country = country,
            source = SOURCE_IPWHO,
            fetchedAtMs = fetchedAtMs,
        )
    }

    internal fun parseGeojs(
        raw: String,
        fetchedAtMs: Long = System.currentTimeMillis(),
    ): SolarGeoResult? {
        val root = parseJsonObject(raw) ?: return null

        val coords = parseCoordPair(root.opt("latitude"), root.opt("longitude"))
        if (coords !is CoordPair.Valid) return null

        val country = optCleanPlace(root, "country")
        val region = optCleanPlace(root, "region")
        val city = optCleanPlace(root, "city")

        return SolarGeoResult.success(
            latitude = coords.latitude,
            longitude = coords.longitude,
            city = city,
            region = region,
            country = country,
            source = SOURCE_GEOJS,
            fetchedAtMs = fetchedAtMs,
        )
    }

    private fun parseJsonObject(raw: String): JSONObject? {
        val trimmed = raw.trim().removePrefix("\uFEFF").trim()
        if (!trimmed.startsWith("{")) return null
        return try {
            JSONObject(trimmed)
        } catch (_: Throwable) {
            null
        }
    }

    private fun matchesIntCode(obj: JSONObject, key: String, expected: Int): Boolean {
        val raw = obj.opt(key) ?: return false
        return when (raw) {
            is Number -> {
                val asDouble = raw.toDouble()
                asDouble.isFinite() && asDouble == expected.toDouble()
            }
            is String -> raw.trim().toIntOrNull() == expected
            else -> false
        }
    }

    private fun firstNonNullValue(obj: JSONObject, vararg keys: String): Any? {
        for (key in keys) {
            val raw = obj.opt(key)
            if (raw != null && raw !== JSONObject.NULL) {
                return raw
            }
        }
        return null
    }

    private fun parseCoordValue(raw: Any?): CoordValue {
        if (raw == null || raw === JSONObject.NULL) return CoordValue.Missing
        return when (raw) {
            is Number -> {
                val value = raw.toDouble()
                if (value.isFinite()) CoordValue.Present(value) else CoordValue.Invalid
            }
            is String -> {
                val trimmed = raw.trim()
                if (trimmed.isEmpty() ||
                    trimmed.equals("null", ignoreCase = true) ||
                    trimmed.equals("none", ignoreCase = true) ||
                    trimmed == "-"
                ) {
                    CoordValue.Missing
                } else {
                    val parsed = trimmed.toDoubleOrNull()
                    if (parsed != null && parsed.isFinite()) {
                        CoordValue.Present(parsed)
                    } else {
                        CoordValue.Invalid
                    }
                }
            }
            else -> CoordValue.Invalid
        }
    }

    private fun roundCoord2dp(value: Double): Double {
        val magnitude = floor(abs(value) * 100.0 + 0.5) / 100.0
        if (magnitude == 0.0) return 0.0
        return if (value < 0.0) -magnitude else magnitude
    }

    private fun parseCoordPair(latRaw: Any?, lonRaw: Any?): CoordPair {
        val lat = parseCoordValue(latRaw)
        val lon = parseCoordValue(lonRaw)
        return when {
            lat is CoordValue.Missing && lon is CoordValue.Missing -> CoordPair.Absent
            lat is CoordValue.Present && lon is CoordValue.Present -> {
                if (lat.value < -90.0 || lat.value > 90.0 || lon.value < -180.0 || lon.value > 180.0) {
                    return CoordPair.Invalid
                }
                if (abs(lat.value) < 1e-6 && abs(lon.value) < 1e-6) {
                    return CoordPair.Absent
                }
                val roundedLat = roundCoord2dp(lat.value)
                val roundedLon = roundCoord2dp(lon.value)
                if (roundedLat == 0.0 && roundedLon == 0.0) {
                    return CoordPair.Absent
                }
                CoordPair.Valid(roundedLat, roundedLon)
            }
            else -> CoordPair.Invalid
        }
    }

    private fun optCleanPlace(obj: JSONObject, vararg keys: String): String {
        for (key in keys) {
            val raw = obj.opt(key)
            if (raw == null || raw === JSONObject.NULL) continue
            if (raw is String) {
                val cleaned = cleanPlaceText(raw)
                if (cleaned.isNotEmpty()) return cleaned
            }
        }
        return ""
    }

    internal fun cleanPlaceText(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val sb = StringBuilder(minOf(raw.length, MAX_PLACE_TEXT_CHARS))
        for (ch in raw.trim()) {
            if (ch.isISOControl()) continue
            sb.append(ch)
            if (sb.length >= MAX_PLACE_TEXT_CHARS) break
        }
        val cleaned = sb.toString().trim()
        if (cleaned.isEmpty()) return ""
        if (cleaned.lowercase(Locale.ROOT) in PLACEHOLDER_VALUES) return ""
        if (looksLikeOrContainsIp(cleaned)) return ""
        return cleaned
    }

    internal fun containsCjk(text: String): Boolean {
        for (ch in text) {
            if (ch in '\u4E00'..'\u9FFF' || ch in '\u3400'..'\u4DBF') {
                return true
            }
        }
        return false
    }

    private fun isDomesticCountry(country: String): Boolean {
        if (country.isEmpty()) return false
        val lower = country.lowercase(Locale.ROOT)
        return country.contains("中国") ||
            country.contains("香港") ||
            country.contains("澳门") ||
            country.contains("台湾") ||
            lower == "cn" ||
            lower == "china" ||
            lower == "prc" ||
            lower == "hong kong" ||
            lower == "macau" ||
            lower == "macao" ||
            lower == "taiwan"
    }

    internal fun looksLikeOrContainsIp(text: String): Boolean {
        val ipv4Buf = StringBuilder()
        for (i in 0..text.length) {
            val ch = if (i < text.length) text[i] else ' '
            if (ch in '0'..'9' || ch == '.') {
                ipv4Buf.append(ch)
            } else if (ipv4Buf.isNotEmpty()) {
                val candidate = ipv4Buf.toString().trim('.')
                if (candidate.isNotEmpty() && isStrictIpv4(candidate)) return true
                ipv4Buf.setLength(0)
            }
        }
        val ipv6Buf = StringBuilder()
        for (i in 0..text.length) {
            val ch = if (i < text.length) text[i] else ' '
            val isIpv6Char = (ch in '0'..'9') ||
                (ch in 'a'..'f') ||
                (ch in 'A'..'F') ||
                ch == ':' ||
                ch == '.' ||
                ch == '%'
            if (isIpv6Char) {
                ipv6Buf.append(ch)
            } else if (ipv6Buf.isNotEmpty()) {
                val candidate = ipv6Buf.toString()
                if (candidate.contains(':') && isStrictIpv6(candidate)) return true
                ipv6Buf.setLength(0)
            }
        }
        return false
    }

    private fun isStrictIpv4(token: String): Boolean {
        val parts = token.split('.')
        if (parts.size != 4) return false
        for (p in parts) {
            if (p.isEmpty() || p.length > 3) return false
            val num = p.toIntOrNull() ?: return false
            if (num !in 0..255) return false
        }
        return true
    }

    private fun isStrictIpv6(token: String): Boolean {
        val clean = token.substringBefore('%')
        if (clean.length < 2 || clean.length > 45) return false
        val colonCount = clean.count { it == ':' }
        if (colonCount < 2) return false
        return clean.all { ch ->
            ch in '0'..'9' || ch in 'a'..'f' || ch in 'A'..'F' || ch == ':' || ch == '.'
        }
    }
}
