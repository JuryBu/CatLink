package io.github.jurybu.catlink

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

object AppSelfUpdater {

    const val UPDATES_DIR_NAME: String = "updates"
    const val APK_FILE_NAME: String = "catlink-update.apk"
    const val APK_TEMP_FILE_NAME: String = "catlink-update.apk.tmp"
    const val APK_PART_FILE_NAME: String = "catlink-update.apk.part"
    const val WEB_OTA_TEMP_FILE_NAME: String = "web-ota.zip.tmp"
    const val WEB_OTA_PART_FILE_NAME: String = "web-ota.zip.part"
    const val MAX_APK_BYTES: Long = 64L * 1024L * 1024L
    const val MIN_APK_BYTES: Long = 64L * 1024L
    const val MAX_CANDIDATE_URLS: Int = 8
    const val DEFAULT_MAX_FETCH_TEXT_BYTES: Long = 2L * 1024L * 1024L

    const val PROBE_MAX_CONCURRENCY: Int = MAX_CANDIDATE_URLS
    const val PROBE_RANGE_BYTES: Int = 64 * 1024
    const val PROBE_CHANNEL_TIMEOUT_MS: Long = 5_500L
    const val PROBE_OVERALL_BUDGET_MS: Long = 6_000L
    const val PROBE_EARLY_STOP_MIN_ELAPSED_MS: Long = 2_200L
    const val PROBE_EARLY_STOP_FAST_BYTES_PER_SEC: Long = 256L * 1024L
    const val PROBE_EARLY_STOP_GOOD_MULTI_BYTES_PER_SEC: Long = 64L * 1024L
    const val PROBE_EARLY_STOP_MIN_REACHABLE: Int = 2

    const val LOW_SPEED_THRESHOLD_BYTES_PER_SEC: Long = 180L * 1024L
    const val LOW_SPEED_WARMUP_MS: Long = 5_000L
    const val LOW_SPEED_SUSTAIN_MS: Long = 5_000L
    const val LOW_SPEED_WINDOW_MS: Long = 3_000L
    const val FIRST_BYTE_STALL_TIMEOUT_MS: Long = 16_000L
    const val LOW_SPEED_NEAR_COMPLETE_REMAINING_BYTES: Long = 512L * 1024L

    const val PARALLEL_RANGE_MIN_BYTES: Long = 2L * 1024L * 1024L
    const val PARALLEL_RANGE_THREADS: Int = 4
    const val PARALLEL_RANGE_MAX_POOL_SIZE: Int = PARALLEL_RANGE_THREADS * 4

    private const val MAX_ALLOWED_FETCH_TEXT_BYTES: Long = 8L * 1024L * 1024L
    private const val STREAM_BUFFER_BYTES: Int = 64 * 1024
    private const val PROBE_BUFFER_BYTES: Int = 16 * 1024
    private const val TEXT_BUFFER_BYTES: Int = 8 * 1024
    private const val PROGRESS_INTERVAL_NS: Long = 200_000_000L
    private const val APK_MIME_TYPE: String = "application/vnd.android.package-archive"
    private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")
    private val CONTENT_RANGE_EXACT_REGEX = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+)$", RegexOption.IGNORE_CASE)

    private val downloadInFlight = AtomicBoolean(false)
    private val pendingApkFile = AtomicReference<File?>(null)
    private val probeThreadCounter = AtomicInteger(1)
    private val rangeThreadCounter = AtomicInteger(1)
    private val downloadAttemptSeq = AtomicLong(1L)

    @Volatile
    private var pendingVersionTag: String = ""

    private val downloadExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-self-updater").apply {
            isDaemon = true
        }
    }

    private val probeExecutor = ThreadPoolExecutor(
        PROBE_MAX_CONCURRENCY,
        PROBE_MAX_CONCURRENCY,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
        ThreadFactory { runnable ->
            Thread(runnable, "catlink-updater-probe-${probeThreadCounter.getAndIncrement()}").apply {
                isDaemon = true
            }
        },
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    private val rangeExecutor = ThreadPoolExecutor(
        PARALLEL_RANGE_MAX_POOL_SIZE,
        PARALLEL_RANGE_MAX_POOL_SIZE,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
        ThreadFactory { runnable ->
            Thread(runnable, "catlink-updater-range-${rangeThreadCounter.getAndIncrement()}").apply {
                isDaemon = true
            }
        },
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    private val cleanupExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-update-cleanup").apply {
            isDaemon = true
        }
    }

    private val metadataHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    private val probeHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(3_500, TimeUnit.MILLISECONDS)
            .readTimeout(3_500, TimeUnit.MILLISECONDS)
            .writeTimeout(3_500, TimeUnit.MILLISECONDS)
            .callTimeout(PROBE_CHANNEL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    private val fastSwitchHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(12, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    private val fallbackHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    data class ChannelProbeResult(
        val url: String,
        val originalIndex: Int,
        val reachable: Boolean,
        val bytesRead: Long,
        val ttfbMs: Long,
        val elapsedMs: Long,
        val throughputBytesPerSec: Long,
        val supportsRange: Boolean = false,
        val totalContentLength: Long = -1L,
        val transferThroughputBytesPerSec: Long = 0L,
    )

    data class NetworkCandidatePlan(
        val primaryCandidates: List<String>,
        val deferredFallbackCandidates: List<String>,
    )

    data class ByteRangeChunk(
        val index: Int,
        val start: Long,
        val endInclusive: Long,
    ) {
        val expectedLength: Long
            get() = (endInclusive - start + 1L).coerceAtLeast(0L)
    }

    data class LowSpeedEvaluation(
        val speedBytesPerSec: Long,
        val shouldBreak: Boolean,
        val lowSpeedDurationMs: Long,
    )

    private class LowSpeedChannelException(
        val speedBytesPerSec: Long,
    ) : IOException("当前通道速度过低 (${formatSpeedText(speedBytesPerSec)})")

    private class RangeParallelUnavailableException(
        message: String,
    ) : IOException(message)

    /**
     * Sliding-window throughput tracker and low-speed stall circuit breaker.
     * Never breaks on the final fallback channel (hasNextChannel == false).
     */
    class LowSpeedStallBreaker(
        private val thresholdBytesPerSec: Long = LOW_SPEED_THRESHOLD_BYTES_PER_SEC,
        private val warmupMs: Long = LOW_SPEED_WARMUP_MS,
        private val sustainMs: Long = LOW_SPEED_SUSTAIN_MS,
        private val windowMs: Long = LOW_SPEED_WINDOW_MS,
        private val firstByteTimeoutMs: Long = FIRST_BYTE_STALL_TIMEOUT_MS,
    ) {
        private var hasStartTime: Boolean = false
        private var startMs: Long = 0L
        private var receivedFirstByte: Boolean = false
        private var sawZeroByteWait: Boolean = false
        private var hasLowSpeedSince: Boolean = false
        private var lowSpeedSinceMs: Long = 0L
        private val samples = ArrayDeque<Pair<Long, Long>>()

        fun evaluate(
            nowMs: Long,
            cumulativeBytes: Long,
            hasNextChannel: Boolean,
            remainingBytes: Long = -1L,
        ): LowSpeedEvaluation {
            val safeBytes = cumulativeBytes.coerceAtLeast(0L)
            if (!hasStartTime) {
                hasStartTime = true
                startMs = nowMs
                if (safeBytes > 0L) {
                    receivedFirstByte = true
                }
                samples.addLast(nowMs to safeBytes)
                return LowSpeedEvaluation(
                    speedBytesPerSec = 0L,
                    shouldBreak = false,
                    lowSpeedDurationMs = 0L,
                )
            }

            // While waiting for the first byte (e.g. cold CDN origin pull at peak hours),
            // use a dedicated firstByteTimeoutMs window instead of falsely tripping the
            // 5s+5s low-speed transfer breaker at 0 KB/s.
            if (!receivedFirstByte) {
                if (safeBytes == 0L) {
                    val waitMs = (nowMs - startMs).coerceAtLeast(0L)
                    if (waitMs >= 2_000L) {
                        sawZeroByteWait = true
                    }
                    val shouldBreakFirstByte = hasNextChannel && waitMs >= firstByteTimeoutMs
                    return LowSpeedEvaluation(
                        speedBytesPerSec = 0L,
                        shouldBreak = shouldBreakFirstByte,
                        lowSpeedDurationMs = waitMs,
                    )
                }
                receivedFirstByte = true
                // If we observed >= 2s of zero-byte origin pull before bytes started flowing,
                // reset the transfer warmup anchor to the first-byte moment.
                if (sawZeroByteWait) {
                    startMs = nowMs
                    hasLowSpeedSince = false
                    lowSpeedSinceMs = 0L
                    samples.clear()
                    samples.addLast(nowMs to safeBytes)
                    return LowSpeedEvaluation(
                        speedBytesPerSec = 0L,
                        shouldBreak = false,
                        lowSpeedDurationMs = 0L,
                    )
                }
            }

            val lastSample = samples.lastOrNull()
            if (lastSample == null || nowMs - lastSample.first >= 100L) {
                samples.addLast(nowMs to safeBytes)
            }
            while (samples.size > 2 && nowMs - samples[1].first >= windowMs) {
                samples.removeFirst()
            }

            val anchor = samples.first()
            val dtMs = (nowMs - anchor.first).coerceAtLeast(0L)
            val deltaBytes = (safeBytes - anchor.second).coerceAtLeast(0L)
            val speedBps = if (dtMs >= 200L) {
                (deltaBytes * 1000L) / dtMs
            } else {
                0L
            }

            val elapsedMs = (nowMs - startMs).coerceAtLeast(0L)
            val nearCompletion = remainingBytes in 0L..LOW_SPEED_NEAR_COMPLETE_REMAINING_BYTES
            if (!hasNextChannel || nearCompletion || elapsedMs < warmupMs) {
                hasLowSpeedSince = false
                lowSpeedSinceMs = 0L
                return LowSpeedEvaluation(
                    speedBytesPerSec = speedBps,
                    shouldBreak = false,
                    lowSpeedDurationMs = 0L,
                )
            }

            if (speedBps < thresholdBytesPerSec) {
                if (!hasLowSpeedSince) {
                    hasLowSpeedSince = true
                    lowSpeedSinceMs = nowMs
                }
                val lowDur = (nowMs - lowSpeedSinceMs).coerceAtLeast(0L)
                val shouldBreak = shouldTriggerLowSpeedBreak(
                    elapsedMs = elapsedMs,
                    speedBytesPerSec = speedBps,
                    lowSpeedDurationMs = lowDur,
                    hasNextChannel = hasNextChannel,
                    remainingBytes = remainingBytes,
                    thresholdBytesPerSec = thresholdBytesPerSec,
                    warmupMs = warmupMs,
                    sustainMs = sustainMs,
                )
                return LowSpeedEvaluation(
                    speedBytesPerSec = speedBps,
                    shouldBreak = shouldBreak,
                    lowSpeedDurationMs = lowDur,
                )
            }

            hasLowSpeedSince = false
            lowSpeedSinceMs = 0L
            return LowSpeedEvaluation(
                speedBytesPerSec = speedBps,
                shouldBreak = false,
                lowSpeedDurationMs = 0L,
            )
        }
    }

    fun computeProbeThroughputBytesPerSec(bytesRead: Long, elapsedMs: Long): Long {
        if (bytesRead <= 0L) return 0L
        val safeElapsed = elapsedMs.coerceAtLeast(1L)
        return (bytesRead * 1000L) / safeElapsed
    }

    fun shouldFallbackToSingleStreamOnParallelError(err: Throwable): Boolean {
        if (err is SecurityException) return false
        return err is RangeParallelUnavailableException ||
            err is LowSpeedChannelException ||
            err is IOException
    }

    fun shouldTriggerLowSpeedBreak(
        elapsedMs: Long,
        speedBytesPerSec: Long,
        lowSpeedDurationMs: Long,
        hasNextChannel: Boolean,
        remainingBytes: Long = -1L,
        thresholdBytesPerSec: Long = LOW_SPEED_THRESHOLD_BYTES_PER_SEC,
        warmupMs: Long = LOW_SPEED_WARMUP_MS,
        sustainMs: Long = LOW_SPEED_SUSTAIN_MS,
    ): Boolean {
        if (!hasNextChannel) return false
        if (remainingBytes in 0L..LOW_SPEED_NEAR_COMPLETE_REMAINING_BYTES) return false
        if (elapsedMs < warmupMs) return false
        if (speedBytesPerSec >= thresholdBytesPerSec) return false
        return lowSpeedDurationMs >= sustainMs
    }

    fun parseContentRangeTotalBytes(contentRangeHeader: String?): Long {
        if (contentRangeHeader.isNullOrBlank()) return -1L
        val match = CONTENT_RANGE_EXACT_REGEX.matchEntire(contentRangeHeader.trim()) ?: return -1L
        val parsed = match.groupValues[3].toLongOrNull() ?: return -1L
        return if (parsed > 0L) parsed else -1L
    }

    fun matchesExpectedContentRange(
        header: String?,
        expectedStart: Long,
        expectedEndInclusive: Long,
        expectedTotal: Long,
    ): Boolean {
        if (expectedStart < 0L || expectedEndInclusive < expectedStart || expectedTotal <= expectedEndInclusive) {
            return false
        }
        if (header.isNullOrBlank()) return false
        val match = CONTENT_RANGE_EXACT_REGEX.matchEntire(header.trim()) ?: return false
        val actualStart = match.groupValues[1].toLongOrNull() ?: return false
        val actualEnd = match.groupValues[2].toLongOrNull() ?: return false
        val actualTotal = match.groupValues[3].toLongOrNull() ?: return false
        return actualStart == expectedStart &&
            actualEnd == expectedEndInclusive &&
            actualTotal == expectedTotal
    }

    fun shouldFallbackToSingleStreamOnRangeHttpStatus(httpCode: Int): Boolean {
        return httpCode == 200 || httpCode == 416 || httpCode == 429
    }

    fun createAttemptPartFile(
        updatesDir: File,
        prefix: String = "catlink-update",
    ): File {
        val attemptId = "${System.currentTimeMillis()}-${downloadAttemptSeq.getAndIncrement()}"
        return File(updatesDir, "$prefix.$attemptId.part")
    }

    fun buildRangeChunks(
        totalBytes: Long,
        threadCount: Int = PARALLEL_RANGE_THREADS,
    ): List<ByteRangeChunk> {
        if (totalBytes < PARALLEL_RANGE_MIN_BYTES || threadCount <= 1) {
            return emptyList()
        }
        val parts = threadCount.coerceIn(2, PARALLEL_RANGE_THREADS)
        val baseSize = totalBytes / parts.toLong()
        if (baseSize <= 0L) return emptyList()
        val chunks = ArrayList<ByteRangeChunk>(parts)
        for (i in 0 until parts) {
            val start = i.toLong() * baseSize
            val endInclusive = if (i == parts - 1) {
                totalBytes - 1L
            } else {
                (i + 1).toLong() * baseSize - 1L
            }
            chunks.add(ByteRangeChunk(index = i, start = start, endInclusive = endInclusive))
        }
        return chunks
    }

    fun isGithubDirectUrl(url: String): Boolean {
        val host = url.toHttpUrlOrNull()?.host?.lowercase(Locale.ROOT).orEmpty()
        return host == "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com")
    }

    fun isBuiltinGhProxyMirrorUrl(url: String): Boolean {
        val host = url.toHttpUrlOrNull()?.host?.lowercase(Locale.ROOT).orEmpty()
        return host == "gh-proxy.org" ||
            host.endsWith(".gh-proxy.org") ||
            host == "gh-proxy.com" ||
            host.endsWith(".gh-proxy.com")
    }

    /**
     * Checks whether this process's active default network is currently routed through a VPN tunnel.
     * Returns false when CatCloud (or another VPN) bypasses CatLink via addDisallowedApplication.
     */
    fun isProcessRoutedThroughVpn(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return false
            val active = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(active) ?: return false
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * When CatLink itself is routed through a VPN (e.g. user disabled CatCloud direct bypass or
     * enabled global VPN), prioritize direct GitHub (and any custom user mirror) ahead of built-in
     * domestic gh-proxy mirrors to avoid hair-pinning overseas VPN traffic back into domestic CDNs.
     * Built-in mirrors remain appended as deferred fallbacks in case the VPN path fails.
     */
    fun partitionCandidatesForNetwork(
        candidateUrls: List<String>,
        vpnActive: Boolean,
    ): NetworkCandidatePlan {
        if (!vpnActive || candidateUrls.size <= 1) {
            return NetworkCandidatePlan(
                primaryCandidates = candidateUrls,
                deferredFallbackCandidates = emptyList(),
            )
        }
        val directUrls = candidateUrls.filter(::isGithubDirectUrl)
        if (directUrls.isEmpty()) {
            return NetworkCandidatePlan(
                primaryCandidates = candidateUrls,
                deferredFallbackCandidates = emptyList(),
            )
        }
        val customMirrors = candidateUrls.filter { !isGithubDirectUrl(it) && !isBuiltinGhProxyMirrorUrl(it) }
        val builtinMirrors = candidateUrls.filter(::isBuiltinGhProxyMirrorUrl)
        return NetworkCandidatePlan(
            primaryCandidates = directUrls + customMirrors,
            deferredFallbackCandidates = builtinMirrors,
        )
    }

    fun resolveKnownTotalBytes(probes: List<ChannelProbeResult>): Long {
        return probes.firstOrNull {
            it.reachable && it.supportsRange && it.totalContentLength > 0L
        }?.totalContentLength ?: -1L
    }

    /**
     * Resolves the authoritative total byte length for attempting 4-way parallel Range download:
     * - If this channel already proved HTTP 206 during initial probing, use its own totalContentLength.
     * - If this channel timed out / was unprobed (so Range capability is unknown, NOT explicitly
     *   rejected with HTTP 200), reuse a verified knownTotalBytes from another channel so fallback
     *   channels immediately recover 4-way parallel speed (and auto-fallback to single stream on 200/416/429).
     */
    fun resolveParallelRangeTotalBytesForChannel(
        probe: ChannelProbeResult,
        knownTotalBytes: Long,
        minBytes: Long = PARALLEL_RANGE_MIN_BYTES,
        maxBytes: Long = MAX_APK_BYTES,
    ): Long {
        val ownTotal = if (probe.supportsRange) probe.totalContentLength else -1L
        if (ownTotal in minBytes..maxBytes) {
            return ownTotal
        }
        if (!probe.reachable && knownTotalBytes in minBytes..maxBytes) {
            return knownTotalBytes
        }
        return -1L
    }

    fun shouldEarlyStopChannelProbes(
        completedResults: Collection<ChannelProbeResult>,
        totalCandidates: Int,
        elapsedMs: Long,
        earlyStopMinElapsedMs: Long = PROBE_EARLY_STOP_MIN_ELAPSED_MS,
        overallBudgetMs: Long = PROBE_OVERALL_BUDGET_MS,
    ): Boolean {
        if (totalCandidates <= 1 || completedResults.size >= totalCandidates) return true
        if (overallBudgetMs <= earlyStopMinElapsedMs || elapsedMs < earlyStopMinElapsedMs) return false
        val reachable = completedResults.filter { it.reachable && it.bytesRead > 0L }
        if (reachable.isEmpty()) return false
        val hasFastRangeWinner = reachable.any {
            it.supportsRange && it.throughputBytesPerSec >= PROBE_EARLY_STOP_FAST_BYTES_PER_SEC
        }
        if (hasFastRangeWinner) return true
        val hasGoodMultiReachable = reachable.size >= PROBE_EARLY_STOP_MIN_REACHABLE &&
            reachable.any { it.supportsRange && it.throughputBytesPerSec >= PROBE_EARLY_STOP_GOOD_MULTI_BYTES_PER_SEC }
        return hasGoodMultiReachable || reachable.size >= PROBE_EARLY_STOP_MIN_REACHABLE + 1
    }

    private fun computeChannelRankScore(result: ChannelProbeResult): Long {
        val base = result.throughputBytesPerSec.coerceAtLeast(0L)
        if (!result.supportsRange) return base
        // A 206-capable channel unlocks 4-way parallel Range downloads (~3x real throughput);
        // scoring as a monotonic scalar guarantees strict weak ordering in TimSort.
        return if (base > Long.MAX_VALUE / 3L) Long.MAX_VALUE else base * 3L
    }

    fun rankProbedCandidateResults(results: List<ChannelProbeResult>): List<ChannelProbeResult> {
        if (results.size <= 1) return results
        return results.sortedWith(
            Comparator { a, b ->
                val aOk = a.reachable && a.bytesRead > 0L
                val bOk = b.reachable && b.bytesRead > 0L
                if (aOk != bOk) {
                    return@Comparator if (aOk) -1 else 1
                }
                if (!aOk && !bOk) {
                    return@Comparator a.originalIndex.compareTo(b.originalIndex)
                }
                val scoreCmp = computeChannelRankScore(b).compareTo(computeChannelRankScore(a))
                if (scoreCmp != 0) return@Comparator scoreCmp
                val rangeCmp = b.supportsRange.compareTo(a.supportsRange)
                if (rangeCmp != 0) return@Comparator rangeCmp
                val speedCmp = b.throughputBytesPerSec.compareTo(a.throughputBytesPerSec)
                if (speedCmp != 0) return@Comparator speedCmp
                val ttfbCmp = a.ttfbMs.compareTo(b.ttfbMs)
                if (ttfbCmp != 0) return@Comparator ttfbCmp
                a.originalIndex.compareTo(b.originalIndex)
            },
        )
    }

    fun rankProbedCandidates(results: List<ChannelProbeResult>): List<String> =
        rankProbedCandidateResults(results).map { it.url }

    fun describeChannelLabel(url: String): String {
        val host = url.toHttpUrlOrNull()?.host?.lowercase(Locale.ROOT).orEmpty()
        return when {
            host == "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com") ->
                "GitHub 官方直连"
            host == "cdn.gh-proxy.org" ->
                "优选加速通道 · CDN"
            host == "edgeone.gh-proxy.com" ->
                "优选加速通道 · EdgeOne"
            host == "hk.gh-proxy.com" ->
                "优选加速通道 · 香港"
            host == "gh-proxy.com" || host == "gh-proxy.org" ->
                "优选加速通道"
            host.isNotEmpty() ->
                "自定义加速通道"
            else ->
                "高速下载通道"
        }
    }

    fun formatSpeedText(bytesPerSec: Long): String {
        if (bytesPerSec <= 0L) return "0 KB/s"
        if (bytesPerSec < 1024L) return "${bytesPerSec} B/s"
        if (bytesPerSec < 1024L * 1024L) {
            val kb = bytesPerSec.toDouble() / 1024.0
            return if (kb >= 100.0) {
                String.format(Locale.ROOT, "%.0f KB/s", kb)
            } else {
                String.format(Locale.ROOT, "%.1f KB/s", kb)
            }
        }
        val mb = bytesPerSec.toDouble() / (1024.0 * 1024.0)
        return String.format(Locale.ROOT, "%.1f MB/s", mb)
    }

    fun probeFastestCandidateResults(
        candidateUrls: List<String>,
        headerValidator: ((ByteArray) -> Boolean)? = null,
        overallBudgetMs: Long = PROBE_OVERALL_BUDGET_MS,
        probeRunner: ((url: String, originalIndex: Int) -> ChannelProbeResult)? = null,
    ): List<ChannelProbeResult> {
        if (candidateUrls.size <= 1) {
            return candidateUrls.mapIndexed { idx, u ->
                ChannelProbeResult(
                    url = u,
                    originalIndex = idx,
                    reachable = false,
                    bytesRead = 0L,
                    ttfbMs = Long.MAX_VALUE,
                    elapsedMs = 0L,
                    throughputBytesPerSec = 0L,
                )
            }
        }

        val activeCalls = ConcurrentHashMap.newKeySet<Call>()
        val results = ConcurrentHashMap<Int, ChannelProbeResult>()
        val latch = CountDownLatch(candidateUrls.size)
        val futures = ArrayList<Future<*>>(candidateUrls.size)

        for (index in candidateUrls.indices) {
            val url = candidateUrls[index]
            val future = probeExecutor.submit(Runnable {
                try {
                    val sample = if (probeRunner != null) {
                        probeRunner(url, index)
                    } else {
                        probeSingleChannel(url, index, headerValidator, activeCalls)
                    }
                    results[index] = sample
                } catch (_: Throwable) {
                    results[index] = ChannelProbeResult(
                        url = url,
                        originalIndex = index,
                        reachable = false,
                        bytesRead = 0L,
                        ttfbMs = Long.MAX_VALUE,
                        elapsedMs = PROBE_CHANNEL_TIMEOUT_MS,
                        throughputBytesPerSec = 0L,
                    )
                } finally {
                    latch.countDown()
                }
            })
            futures.add(future)
        }

        val safeBudgetMs = overallBudgetMs.coerceAtLeast(200L)
        val waitStartNs = System.nanoTime()
        try {
            while (true) {
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - waitStartNs).coerceAtLeast(0L)
                val remainingMs = safeBudgetMs - elapsedMs
                if (remainingMs <= 0L) break
                if (shouldEarlyStopChannelProbes(
                        completedResults = results.values,
                        totalCandidates = candidateUrls.size,
                        elapsedMs = elapsedMs,
                        overallBudgetMs = safeBudgetMs,
                    )
                ) {
                    break
                }
                val sliceMs = minOf(remainingMs, 150L)
                if (latch.await(sliceMs, TimeUnit.MILLISECONDS)) {
                    break
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }

        for (call in activeCalls) {
            try {
                call.cancel()
            } catch (_: Exception) {
            }
        }
        for (future in futures) {
            if (!future.isDone) {
                future.cancel(true)
            }
        }

        val collected = candidateUrls.indices.map { idx ->
            results[idx] ?: ChannelProbeResult(
                url = candidateUrls[idx],
                originalIndex = idx,
                reachable = false,
                bytesRead = 0L,
                ttfbMs = Long.MAX_VALUE,
                elapsedMs = overallBudgetMs,
                throughputBytesPerSec = 0L,
            )
        }

        val ranked = rankProbedCandidateResults(collected)
        val summary = collected.joinToString(", ") { s ->
            val label = describeChannelLabel(s.url)
            if (s.reachable && s.bytesRead > 0L) {
                val rangeFlag = if (s.supportsRange) ",206" else ""
                "$label:${formatSpeedText(s.throughputBytesPerSec)}/ttfb=${s.ttfbMs}ms$rangeFlag"
            } else {
                "$label:fail"
            }
        }
        CatLinkDiagLogger.log(
            "INFO",
            "AppSelfUpdater",
            "Channel probe finished (${candidateUrls.size} candidates): [$summary] -> winner=${describeChannelLabel(ranked.first().url)}",
        )
        return ranked
    }

    fun probeFastestCandidateOrder(
        candidateUrls: List<String>,
        headerValidator: ((ByteArray) -> Boolean)? = null,
        overallBudgetMs: Long = PROBE_OVERALL_BUDGET_MS,
        probeRunner: ((url: String, originalIndex: Int) -> ChannelProbeResult)? = null,
    ): List<String> {
        if (candidateUrls.size <= 1) return candidateUrls
        return probeFastestCandidateResults(
            candidateUrls = candidateUrls,
            headerValidator = headerValidator,
            overallBudgetMs = overallBudgetMs,
            probeRunner = probeRunner,
        ).map { it.url }
    }

    private fun probeSingleChannel(
        url: String,
        originalIndex: Int,
        headerValidator: ((ByteArray) -> Boolean)?,
        activeCalls: MutableSet<Call>,
    ): ChannelProbeResult {
        val startedNs = System.nanoTime()
        val request = Request.Builder()
            .url(url)
            .header("Range", "bytes=0-${PROBE_RANGE_BYTES - 1}")
            .header("Accept-Encoding", "identity")
            .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
            .get()
            .build()

        val call = probeHttpClient.newCall(request)
        activeCalls.add(call)
        var verifiedResult: ChannelProbeResult? = null
        try {
            call.execute().use { response ->
                if (!response.request.url.isHttps || !response.isSuccessful) {
                    val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L)
                    return ChannelProbeResult(
                        url = url,
                        originalIndex = originalIndex,
                        reachable = false,
                        bytesRead = 0L,
                        ttfbMs = Long.MAX_VALUE,
                        elapsedMs = elapsedMs,
                        throughputBytesPerSec = 0L,
                    )
                }

                val acceptRangesHeader = response.header("Accept-Ranges").orEmpty()
                val contentRangeHeader = response.header("Content-Range")
                val contentRangeTotal = parseContentRangeTotalBytes(contentRangeHeader)
                val expectedProbeEnd = if (contentRangeTotal > 0L) {
                    minOf(PROBE_RANGE_BYTES.toLong() - 1L, contentRangeTotal - 1L)
                } else {
                    -1L
                }
                val rangeSupported = response.code == 206 &&
                    contentRangeTotal > 0L &&
                    matchesExpectedContentRange(contentRangeHeader, 0L, expectedProbeEnd, contentRangeTotal) &&
                    (acceptRangesHeader.isBlank() || acceptRangesHeader.contains("bytes", ignoreCase = true))

                val body = response.body ?: return ChannelProbeResult(
                    url = url,
                    originalIndex = originalIndex,
                    reachable = false,
                    bytesRead = 0L,
                    ttfbMs = Long.MAX_VALUE,
                    elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L),
                    throughputBytesPerSec = 0L,
                )

                val buffer = ByteArray(PROBE_BUFFER_BYTES)
                val headerMagic = ByteArray(4)
                var headerFilled = 0
                var totalRead = 0L
                var ttfbMs = -1L
                var headerRejected = false

                try {
                    body.byteStream().use { input ->
                        while (totalRead < PROBE_RANGE_BYTES.toLong()) {
                            val remaining = (PROBE_RANGE_BYTES.toLong() - totalRead).toInt().coerceAtMost(buffer.size)
                            val read = input.read(buffer, 0, remaining)
                            if (read < 0) break
                            if (read == 0) continue

                            if (ttfbMs < 0L) {
                                ttfbMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L)
                            }

                            if (headerFilled < 4) {
                                val take = minOf(4 - headerFilled, read)
                                System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                                headerFilled += take
                                if (headerFilled == 4 && headerValidator != null && !headerValidator(headerMagic)) {
                                    headerRejected = true
                                    call.cancel()
                                    break
                                }
                            }

                            totalRead += read.toLong()
                            if (totalRead >= PROBE_RANGE_BYTES.toLong()) {
                                if (response.code != 206) {
                                    // Actively abort full-body 200 response once 64 KiB probe is done
                                    call.cancel()
                                }
                                break
                            }
                        }
                    }
                } catch (e: IOException) {
                    if (headerRejected || totalRead < PROBE_RANGE_BYTES.toLong()) {
                        throw e
                    }
                }

                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L)
                val headerOk = !headerRejected &&
                    headerFilled == 4 &&
                    (headerValidator == null || headerValidator(headerMagic))
                if (!headerOk || totalRead < 4L) {
                    return ChannelProbeResult(
                        url = url,
                        originalIndex = originalIndex,
                        reachable = false,
                        bytesRead = 0L,
                        ttfbMs = Long.MAX_VALUE,
                        elapsedMs = elapsedMs,
                        throughputBytesPerSec = 0L,
                    )
                }

                val resolvedTtfbMs = if (ttfbMs > 0L) ttfbMs else elapsedMs
                val transferMs = (elapsedMs - resolvedTtfbMs).coerceAtLeast(1L)
                verifiedResult = ChannelProbeResult(
                    url = url,
                    originalIndex = originalIndex,
                    reachable = true,
                    bytesRead = totalRead,
                    ttfbMs = resolvedTtfbMs,
                    elapsedMs = elapsedMs,
                    throughputBytesPerSec = computeProbeThroughputBytesPerSec(totalRead, elapsedMs),
                    supportsRange = rangeSupported,
                    totalContentLength = contentRangeTotal,
                    transferThroughputBytesPerSec = computeProbeThroughputBytesPerSec(totalRead, transferMs),
                )
            }
            return verifiedResult ?: ChannelProbeResult(
                url = url,
                originalIndex = originalIndex,
                reachable = false,
                bytesRead = 0L,
                ttfbMs = Long.MAX_VALUE,
                elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L),
                throughputBytesPerSec = 0L,
            )
        } catch (_: Exception) {
            if (verifiedResult != null) {
                return verifiedResult!!
            }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs).coerceAtLeast(1L)
            return ChannelProbeResult(
                url = url,
                originalIndex = originalIndex,
                reachable = false,
                bytesRead = 0L,
                ttfbMs = Long.MAX_VALUE,
                elapsedMs = elapsedMs,
                throughputBytesPerSec = 0L,
            )
        } finally {
            activeCalls.remove(call)
        }
    }

    fun validateHttpsUrl(rawUrl: String): Result<String> {
        if (rawUrl.isEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不能为空"))
        }
        if (containsControlChar(rawUrl)) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法控制字符或换行"))
        }
        val trimmedUrl = rawUrl.trim()
        if (trimmedUrl.isEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不能为空"))
        }
        if (trimmedUrl.any { it.isWhitespace() }) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法空白字符"))
        }
        if (trimmedUrl.contains('\\')) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法反斜杠字符"))
        }
        if (!trimmedUrl.startsWith("https://", ignoreCase = true)) {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (trimmedUrl.startsWith("https:///", ignoreCase = true)) {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }

        val uri = try {
            URI(trimmedUrl)
        } catch (_: Exception) {
            return Result.failure(IllegalArgumentException("更新包下载地址格式无效"))
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "https") {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (uri.rawUserInfo != null) {
            return Result.failure(IllegalArgumentException("更新包下载地址不允许包含认证凭据"))
        }
        val uriHost = uri.host?.trim().orEmpty()
        if (uri.rawAuthority.isNullOrBlank() || uriHost.isEmpty() || uriHost == ".") {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }

        val parsedUrl = trimmedUrl.toHttpUrlOrNull()
            ?: return Result.failure(IllegalArgumentException("更新包下载地址无法解析"))
        if (!parsedUrl.isHttps) {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (parsedUrl.host.isBlank() || parsedUrl.host == ".") {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }
        if (parsedUrl.username.isNotEmpty() || parsedUrl.password.isNotEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不允许包含认证凭据"))
        }

        return Result.success(trimmedUrl)
    }

    fun validateSha256Hex(expectedSha256: String): Result<String> {
        if (expectedSha256.isEmpty() || containsControlChar(expectedSha256)) {
            return Result.failure(IllegalArgumentException("缺少有效的 64 位 SHA-256 校验值，已拒绝无校验安装"))
        }
        val trimmedSha = expectedSha256.trim()
        if (!SHA256_HEX_REGEX.matches(trimmedSha)) {
            return Result.failure(IllegalArgumentException("SHA-256 校验值必须为 64 位十六进制字符串"))
        }
        return Result.success(trimmedSha.lowercase(Locale.ROOT))
    }

    fun validateUpdateRequest(downloadUrl: String, expectedSha256: String): Result<Unit> {
        val urlResult = validateHttpsUrl(downloadUrl)
        if (urlResult.isFailure) {
            return Result.failure(
                urlResult.exceptionOrNull() ?: IllegalArgumentException("更新包下载地址无效")
            )
        }
        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            return Result.failure(
                shaResult.exceptionOrNull() ?: IllegalArgumentException("SHA-256 校验值无效")
            )
        }
        return Result.success(Unit)
    }

    fun parseHttpsUrlList(urlsJson: String): List<String> {
        if (urlsJson.isBlank()) return emptyList()
        val trimmed = urlsJson.trim()
        val candidates = ArrayList<String>()

        if (trimmed.startsWith("[")) {
            val arr = try {
                JSONArray(trimmed)
            } catch (_: Exception) {
                return emptyList()
            }
            for (i in 0 until arr.length()) {
                val item = arr.opt(i)
                if (item is String) {
                    candidates.add(item)
                }
            }
        } else if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
            if (containsControlChar(urlsJson)) return emptyList()
            val single = try {
                JSONArray("[$trimmed]").opt(0) as? String
            } catch (_: Exception) {
                null
            }
            if (single != null) {
                candidates.add(single)
            }
        } else {
            candidates.add(urlsJson)
        }

        return filterValidHttpsUrls(candidates)
    }

    fun fetchHttpsText(
        urls: List<String>,
        maxBytes: Long = DEFAULT_MAX_FETCH_TEXT_BYTES,
    ): JSONObject {
        val validUrls = filterValidHttpsUrls(urls)
        if (validUrls.isEmpty()) {
            return JSONObject()
                .put("ok", false)
                .put("error", "缺少有效的 HTTPS 请求地址")
        }

        val safeMaxBytes = maxBytes.coerceIn(1L, MAX_ALLOWED_FETCH_TEXT_BYTES)
        var lastError = "所有候选通道均请求失败"

        for (candidateUrl in validUrls) {
            val request = Request.Builder()
                .url(candidateUrl)
                .header("Accept", "application/json, text/plain, */*")
                .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
                .get()
                .build()

            try {
                metadataHttpClient.newCall(request).execute().use { response ->
                    if (!response.request.url.isHttps) {
                        lastError = "请求被重定向到非 HTTPS 地址，已自动拦截"
                        return@use
                    }
                    if (!response.isSuccessful) {
                        lastError = "请求失败（HTTP ${response.code}）"
                        return@use
                    }
                    val body = response.body
                    if (body == null) {
                        lastError = "响应内容为空"
                        return@use
                    }
                    val declaredLen = body.contentLength()
                    if (declaredLen > safeMaxBytes) {
                        lastError = "响应体积超过安全上限"
                        return@use
                    }

                    val baos = ByteArrayOutputStream()
                    val buffer = ByteArray(TEXT_BUFFER_BYTES)
                    var totalRead = 0L
                    var exceeded = false

                    body.byteStream().use { input ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            totalRead += read.toLong()
                            if (totalRead > safeMaxBytes) {
                                exceeded = true
                                break
                            }
                            baos.write(buffer, 0, read)
                        }
                    }

                    if (exceeded) {
                        lastError = "响应体积超过安全上限"
                        return@use
                    }

                    val text = String(baos.toByteArray(), Charsets.UTF_8)
                    return JSONObject()
                        .put("ok", true)
                        .put("text", text)
                        .put("url", response.request.url.toString())
                }
            } catch (e: Exception) {
                lastError = e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName
            }
        }

        return JSONObject()
            .put("ok", false)
            .put("error", lastError)
    }

    fun isValidApkHeader(headerBytes: ByteArray): Boolean {
        if (headerBytes.size < 4) return false
        return headerBytes[0] == 0x50.toByte() &&
            headerBytes[1] == 0x4B.toByte() &&
            headerBytes[2] == 0x03.toByte() &&
            headerBytes[3] == 0x04.toByte()
    }

    fun isValidApkFile(file: File, minBytes: Long = MIN_APK_BYTES): Boolean {
        if (!file.isFile) return false
        val length = file.length()
        if (length < minBytes || length > MAX_APK_BYTES) return false
        val header = ByteArray(4)
        return try {
            FileInputStream(file).use { input ->
                var readTotal = 0
                while (readTotal < 4) {
                    val n = input.read(header, readTotal, 4 - readTotal)
                    if (n < 0) return false
                    readTotal += n
                }
            }
            isValidApkHeader(header)
        } catch (_: Exception) {
            false
        }
    }

    fun cleanupOldUpdateFiles(cacheDir: File): Int {
        val updatesDir = File(cacheDir, UPDATES_DIR_NAME)
        if (!updatesDir.isDirectory) return 0
        val children = updatesDir.listFiles() ?: return 0
        var deletedCount = 0
        for (child in children) {
            if (!child.isFile) continue
            val lowerName = child.name.lowercase(Locale.ROOT)
            if (lowerName.endsWith(".apk") || lowerName.endsWith(".tmp") || lowerName.endsWith(".part")) {
                if (child.delete()) {
                    deletedCount++
                }
            }
        }
        return deletedCount
    }

    fun cleanupOldUpdateFilesAsync(cacheDir: File) {
        try {
            cleanupExecutor.execute {
                if (downloadInFlight.get() || pendingApkFile.get() != null) {
                    return@execute
                }
                try {
                    cleanupOldUpdateFiles(cacheDir)
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    fun canInstallPackages(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                context.packageManager.canRequestPackageInstalls()
            } catch (_: Exception) {
                false
            }
        } else {
            true
        }
    }

    fun hasPendingInstall(): Boolean {
        val file = pendingApkFile.get() ?: return false
        return file.isFile && file.length() >= MIN_APK_BYTES
    }

    fun startDownloadAndInstall(
        context: Context,
        downloadUrl: String,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ): JSONObject = startDownloadAndInstallMulti(
        context = context,
        downloadUrls = listOf(downloadUrl),
        expectedSha256 = expectedSha256,
        versionTag = versionTag,
        onProgress = onProgress,
    )

    fun startDownloadAndInstallMulti(
        context: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ): JSONObject {
        if (!downloadInFlight.compareAndSet(false, true)) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有更新正在下载中")
        }

        val validUrls = filterValidHttpsUrls(downloadUrls)
        if (validUrls.isEmpty()) {
            downloadInFlight.set(false)
            val errMsg = if (downloadUrls.size == 1) {
                validateHttpsUrl(downloadUrls[0]).exceptionOrNull()?.message ?: "更新包下载地址无效"
            } else {
                "缺少有效的 HTTPS 更新包下载地址"
            }
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            downloadInFlight.set(false)
            val errMsg = shaResult.exceptionOrNull()?.message ?: "SHA-256 校验值无效"
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val appContext = context.applicationContext ?: context
        val normalizedSha = shaResult.getOrThrow()
        val safeVersionTag = versionTag.trim()
        pendingApkFile.set(null)
        pendingVersionTag = safeVersionTag

        try {
            downloadExecutor.execute {
                runDownloadAndInstallMulti(
                    appContext = appContext,
                    downloadUrls = validUrls,
                    expectedSha256 = normalizedSha,
                    versionTag = safeVersionTag,
                    onProgress = onProgress,
                )
            }
        } catch (e: Exception) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "无法启动更新下载任务: ${e.message ?: "未知错误"}")
        }

        return JSONObject()
            .put("started", true)
            .put("version_tag", safeVersionTag)
    }

    fun startWebOtaUpdate(
        context: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        apkVersionCode: Int,
        onProgress: (JSONObject) -> Unit,
        onReloadRequired: () -> Unit,
    ): JSONObject {
        if (!downloadInFlight.compareAndSet(false, true)) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有更新正在下载中")
        }

        val validUrls = filterValidHttpsUrls(downloadUrls)
        if (validUrls.isEmpty()) {
            downloadInFlight.set(false)
            val errMsg = if (downloadUrls.size == 1) {
                validateHttpsUrl(downloadUrls[0]).exceptionOrNull()?.message ?: "流量更新包下载地址无效"
            } else {
                "缺少有效的 HTTPS 流量更新包下载地址"
            }
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            downloadInFlight.set(false)
            val errMsg = shaResult.exceptionOrNull()?.message ?: "SHA-256 校验值无效"
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val safeVersionTag = versionTag.trim()
        if (WebOtaManager.normalizeVersion(safeVersionTag).isBlank()) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "流量更新包目标版本号无效")
        }

        val appContext = context.applicationContext ?: context
        val normalizedSha = shaResult.getOrThrow()

        try {
            downloadExecutor.execute {
                runWebOtaUpdate(
                    appContext = appContext,
                    downloadUrls = validUrls,
                    expectedSha256 = normalizedSha,
                    versionTag = safeVersionTag,
                    apkVersionCode = apkVersionCode,
                    onProgress = onProgress,
                    onReloadRequired = onReloadRequired,
                )
            }
        } catch (e: Exception) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "无法启动流量包热更新任务: ${e.message ?: "未知错误"}")
        }

        return JSONObject()
            .put("started", true)
            .put("version_tag", safeVersionTag)
            .put("mode", "web_ota")
    }

    fun resumePendingInstall(context: Context, onProgress: (JSONObject) -> Unit): JSONObject {
        val apkFile = pendingApkFile.get()
        if (apkFile == null || !isValidApkFile(apkFile)) {
            if (apkFile != null) {
                pendingApkFile.compareAndSet(apkFile, null)
            }
            val msg = "没有待安装的更新包"
            return JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }

        val appContext = context.applicationContext ?: context
        if (!canInstallPackages(appContext)) {
            triggerSystemInstaller(appContext, apkFile, pendingVersionTag, onProgress)
            val msg = "请开启「允许安装未知应用」权限，开启后返回自动安装"
            return JSONObject()
                .put("ok", false)
                .put("need_permission", true)
                .put("error", msg)
                .put("message", msg)
        }

        if (!pendingApkFile.compareAndSet(apkFile, null)) {
            val msg = "安装请求正在处理中"
            return JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }

        val launched = triggerSystemInstaller(appContext, apkFile, pendingVersionTag, onProgress)
        return if (launched) {
            JSONObject()
                .put("ok", true)
                .put("message", "已校验通过，正在调起系统覆盖安装...")
        } else {
            pendingApkFile.compareAndSet(null, apkFile)
            val msg = "调起系统安装器失败"
            JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }
    }

    private data class StreamDownloadOutcome(
        val downloadedBytes: Long,
        val totalBytes: Long,
        val finalSpeedBytesPerSec: Long,
        val channelLabel: String,
    )

    private fun downloadVerifiedPackageFromChannel(
        url: String,
        partFile: File,
        expectedSha256: String,
        minBytes: Long,
        maxBytes: Long,
        headerValidator: (ByteArray) -> Boolean,
        acceptHeader: String,
        invalidHeaderError: String,
        tooSmallError: String,
        tooLargeError: String,
        incompleteError: String,
        shaMismatchError: String,
        downloadingMessage: String,
        versionTag: String,
        channelLabel: String,
        channelIndex: Int,
        channelTotal: Int,
        hasNextChannel: Boolean,
        onProgress: (JSONObject) -> Unit,
    ): StreamDownloadOutcome {
        deleteQuietly(partFile)

        val request = Request.Builder()
            .url(url)
            .header("Accept", acceptHeader)
            .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
            .get()
            .build()

        val digest = MessageDigest.getInstance("SHA-256")
        val headerMagic = ByteArray(4)
        var headerFilled = 0
        var downloadedBytes = 0L
        var totalBytes = 0L
        var expectedContentLength = -1L
        var lastSpeedBytesPerSec = 0L

        val httpClient = if (hasNextChannel) fastSwitchHttpClient else fallbackHttpClient
        val call = httpClient.newCall(request)
        val stallBreaker = LowSpeedStallBreaker()

        call.execute().use { response ->
            if (!response.request.url.isHttps) {
                throw SecurityException("更新下载被重定向到非 HTTPS 地址，已自动拦截")
            }
            if (!response.isSuccessful) {
                throw IOException("下载更新包失败（HTTP ${response.code}）")
            }

            val body = response.body ?: throw IOException("更新包响应内容为空")
            expectedContentLength = body.contentLength()
            if (expectedContentLength > maxBytes) {
                throw SecurityException(tooLargeError)
            }
            totalBytes = if (expectedContentLength > 0L) expectedContentLength else 0L

            val buffer = ByteArray(STREAM_BUFFER_BYTES)
            var lastEmitNs = System.nanoTime()
            val startMs = TimeUnit.NANOSECONDS.toMillis(lastEmitNs)
            stallBreaker.evaluate(
                nowMs = startMs,
                cumulativeBytes = 0L,
                hasNextChannel = hasNextChannel,
                remainingBytes = if (totalBytes > 0L) totalBytes else -1L,
            )

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "downloading",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = totalBytes,
                    versionTag = versionTag,
                    message = downloadingMessage,
                    speedBytesPerSec = 0L,
                    channelLabel = channelLabel,
                    channelIndex = channelIndex,
                    channelTotal = channelTotal,
                ),
            )

            body.byteStream().use { input ->
                FileOutputStream(partFile, false).use { output ->
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue

                        downloadedBytes += read.toLong()
                        if (downloadedBytes > maxBytes) {
                            call.cancel()
                            throw SecurityException(tooLargeError)
                        }

                        if (headerFilled < 4) {
                            val take = minOf(4 - headerFilled, read)
                            System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                            headerFilled += take
                            if (headerFilled == 4 && !headerValidator(headerMagic)) {
                                call.cancel()
                                throw SecurityException(invalidHeaderError)
                            }
                        }

                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)

                        val nowNs = System.nanoTime()
                        val nowMs = TimeUnit.NANOSECONDS.toMillis(nowNs)
                        val remainingBytes = if (totalBytes > 0L) {
                            (totalBytes - downloadedBytes).coerceAtLeast(0L)
                        } else {
                            -1L
                        }
                        val eval = stallBreaker.evaluate(
                            nowMs = nowMs,
                            cumulativeBytes = downloadedBytes,
                            hasNextChannel = hasNextChannel,
                            remainingBytes = remainingBytes,
                        )
                        if (eval.speedBytesPerSec > 0L) {
                            lastSpeedBytesPerSec = eval.speedBytesPerSec
                        }
                        if (eval.shouldBreak) {
                            call.cancel()
                            throw LowSpeedChannelException(eval.speedBytesPerSec)
                        }

                        if (nowNs - lastEmitNs >= PROGRESS_INTERVAL_NS) {
                            lastEmitNs = nowNs
                            val percent = computePercent(downloadedBytes, totalBytes)
                            emitSafeProgress(
                                onProgress,
                                buildProgressJson(
                                    phase = "downloading",
                                    percent = percent,
                                    downloadedBytes = downloadedBytes,
                                    totalBytes = totalBytes,
                                    versionTag = versionTag,
                                    message = downloadingMessage,
                                    speedBytesPerSec = lastSpeedBytesPerSec,
                                    channelLabel = channelLabel,
                                    channelIndex = channelIndex,
                                    channelTotal = channelTotal,
                                ),
                            )
                        }
                    }
                    output.flush()
                }
            }
        }

        if (headerFilled < 4 || !headerValidator(headerMagic)) {
            throw SecurityException(invalidHeaderError)
        }
        if (downloadedBytes < minBytes) {
            throw SecurityException(tooSmallError)
        }
        if (expectedContentLength > 0L && downloadedBytes != expectedContentLength) {
            throw IOException(incompleteError)
        }

        val actualSha256 = CatLinkRelayCrypto.toHex(digest.digest())
        if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha256, expectedSha256)) {
            throw SecurityException(shaMismatchError)
        }

        val finalTotal = if (totalBytes > 0L) totalBytes else downloadedBytes
        CatLinkDiagLogger.log(
            "INFO",
            "AppSelfUpdater",
            "Verified download completed via $channelLabel ($channelIndex/$channelTotal), bytes=$downloadedBytes, speed=${formatSpeedText(lastSpeedBytesPerSec)}",
        )
        return StreamDownloadOutcome(
            downloadedBytes = downloadedBytes,
            totalBytes = finalTotal,
            finalSpeedBytesPerSec = lastSpeedBytesPerSec,
            channelLabel = channelLabel,
        )
    }

    fun verifyDownloadedFileIntegrity(
        file: File,
        expectedSha256: String,
        minBytes: Long,
        maxBytes: Long,
        headerValidator: (ByteArray) -> Boolean,
        invalidHeaderError: String,
        tooSmallError: String,
        tooLargeError: String,
        shaMismatchError: String,
    ): Long {
        if (!file.isFile) {
            throw IOException("已下载安装包文件缺失，请重试")
        }
        val fileLen = file.length()
        if (fileLen < minBytes) {
            throw SecurityException(tooSmallError)
        }
        if (fileLen > maxBytes) {
            throw SecurityException(tooLargeError)
        }

        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(STREAM_BUFFER_BYTES)
        val headerMagic = ByteArray(4)
        var headerFilled = 0
        var totalRead = 0L

        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                totalRead += read.toLong()
                if (totalRead > maxBytes) {
                    throw SecurityException(tooLargeError)
                }
                if (headerFilled < 4) {
                    val take = minOf(4 - headerFilled, read)
                    System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                    headerFilled += take
                    if (headerFilled == 4 && !headerValidator(headerMagic)) {
                        throw SecurityException(invalidHeaderError)
                    }
                }
                digest.update(buffer, 0, read)
            }
        }

        if (headerFilled < 4 || !headerValidator(headerMagic)) {
            throw SecurityException(invalidHeaderError)
        }
        if (totalRead < minBytes) {
            throw SecurityException(tooSmallError)
        }

        val actualSha256 = CatLinkRelayCrypto.toHex(digest.digest())
        if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha256, expectedSha256)) {
            throw SecurityException(shaMismatchError)
        }
        return totalRead
    }

    private fun downloadVerifiedPackageParallelRange(
        url: String,
        partFile: File,
        totalBytes: Long,
        expectedSha256: String,
        minBytes: Long,
        maxBytes: Long,
        headerValidator: (ByteArray) -> Boolean,
        acceptHeader: String,
        invalidHeaderError: String,
        tooSmallError: String,
        tooLargeError: String,
        incompleteError: String,
        shaMismatchError: String,
        downloadingMessage: String,
        versionTag: String,
        channelLabel: String,
        channelIndex: Int,
        channelTotal: Int,
        hasNextChannel: Boolean,
        onProgress: (JSONObject) -> Unit,
    ): StreamDownloadOutcome {
        val chunks = buildRangeChunks(totalBytes, PARALLEL_RANGE_THREADS)
        if (chunks.isEmpty() || totalBytes < minBytes || totalBytes > maxBytes) {
            throw RangeParallelUnavailableException("文件体积不符合多线程分片条件")
        }

        deleteQuietly(partFile)
        RandomAccessFile(partFile, "rw").use { raf ->
            raf.setLength(totalBytes)
        }

        val httpClient = if (hasNextChannel) fastSwitchHttpClient else fallbackHttpClient
        val parallelChannelLabel = "$channelLabel · ${chunks.size}路并发"
        val totalDownloaded = AtomicLong(0L)
        val cancelFlag = AtomicBoolean(false)
        val firstError = AtomicReference<Throwable?>(null)
        val activeCalls = ConcurrentHashMap.newKeySet<Call>()
        val latch = CountDownLatch(chunks.size)
        val futures = ArrayList<Future<*>>(chunks.size)
        val stallBreaker = LowSpeedStallBreaker()

        val startMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime())
        stallBreaker.evaluate(
            nowMs = startMs,
            cumulativeBytes = 0L,
            hasNextChannel = hasNextChannel,
            remainingBytes = totalBytes,
        )

        emitSafeProgress(
            onProgress,
            buildProgressJson(
                phase = "downloading",
                percent = 0,
                downloadedBytes = 0L,
                totalBytes = totalBytes,
                versionTag = versionTag,
                message = downloadingMessage,
                speedBytesPerSec = 0L,
                channelLabel = parallelChannelLabel,
                channelIndex = channelIndex,
                channelTotal = channelTotal,
            ),
        )

        for (chunk in chunks) {
            val future = rangeExecutor.submit(Runnable {
                if (cancelFlag.get() || Thread.currentThread().isInterrupted) {
                    latch.countDown()
                    return@Runnable
                }
                val request = Request.Builder()
                    .url(url)
                    .header("Accept", acceptHeader)
                    .header("Accept-Encoding", "identity")
                    .header("Range", "bytes=${chunk.start}-${chunk.endInclusive}")
                    .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
                    .get()
                    .build()
                val call = httpClient.newCall(request)
                activeCalls.add(call)
                try {
                    if (cancelFlag.get() || Thread.currentThread().isInterrupted) return@Runnable
                    call.execute().use response@{ response ->
                        if (cancelFlag.get() || Thread.currentThread().isInterrupted) {
                            return@response
                        }
                        if (!response.request.url.isHttps) {
                            throw SecurityException("更新下载被重定向到非 HTTPS 地址，已自动拦截")
                        }
                        if (response.code != 206) {
                            if (shouldFallbackToSingleStreamOnRangeHttpStatus(response.code)) {
                                throw RangeParallelUnavailableException(
                                    "通道不支持并发分片（HTTP ${response.code}），回退单流下载",
                                )
                            }
                            throw IOException("下载更新包失败（HTTP ${response.code}）")
                        }
                        val contentRangeHeader = response.header("Content-Range")
                        if (!matchesExpectedContentRange(
                                header = contentRangeHeader,
                                expectedStart = chunk.start,
                                expectedEndInclusive = chunk.endInclusive,
                                expectedTotal = totalBytes,
                            )
                        ) {
                            val reportedTotal = parseContentRangeTotalBytes(contentRangeHeader)
                            if (reportedTotal in minBytes..maxBytes && reportedTotal != totalBytes) {
                                throw RangeParallelUnavailableException(
                                    "通道返回分片总大小与预估不一致（预期 $totalBytes，实际 $reportedTotal），回退单流下载",
                                )
                            }
                            throw IOException(
                                "分片 Content-Range 校验不匹配（预期 bytes ${chunk.start}-${chunk.endInclusive}/$totalBytes，实际 ${contentRangeHeader ?: "缺失"}）",
                            )
                        }
                        val body = response.body
                            ?: throw IOException("分片响应内容为空")
                        if (cancelFlag.get() || Thread.currentThread().isInterrupted) {
                            return@response
                        }
                        val buffer = ByteArray(STREAM_BUFFER_BYTES)
                        val headerMagic = ByteArray(4)
                        var headerFilled = 0
                        var chunkWritten = 0L

                        body.byteStream().use { input ->
                            if (cancelFlag.get() || Thread.currentThread().isInterrupted) {
                                return@response
                            }
                            RandomAccessFile(partFile, "rw").use { raf ->
                                if (cancelFlag.get() || Thread.currentThread().isInterrupted) {
                                    return@response
                                }
                                raf.seek(chunk.start)
                                while (!cancelFlag.get() && !Thread.currentThread().isInterrupted) {
                                    val remaining = chunk.expectedLength - chunkWritten
                                    if (remaining <= 0L) break
                                    val toRead = remaining.coerceAtMost(buffer.size.toLong()).toInt()
                                    val read = input.read(buffer, 0, toRead)
                                    if (read < 0) break
                                    if (read == 0) continue
                                    if (cancelFlag.get() || Thread.currentThread().isInterrupted) break

                                    if (chunk.index == 0 && headerFilled < 4) {
                                        val take = minOf(4 - headerFilled, read)
                                        System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                                        headerFilled += take
                                        if (headerFilled == 4 && !headerValidator(headerMagic)) {
                                            throw SecurityException(invalidHeaderError)
                                        }
                                    }

                                    raf.write(buffer, 0, read)
                                    chunkWritten += read.toLong()
                                    totalDownloaded.addAndGet(read.toLong())
                                }
                            }
                        }

                        if (!cancelFlag.get() && !Thread.currentThread().isInterrupted && chunkWritten != chunk.expectedLength) {
                            throw IOException("$incompleteError（分片 ${chunk.index + 1} 长度不足）")
                        }
                        if (chunk.index == 0 && !cancelFlag.get() && !Thread.currentThread().isInterrupted && (headerFilled < 4 || !headerValidator(headerMagic))) {
                            throw SecurityException(invalidHeaderError)
                        }
                    }
                } catch (t: Throwable) {
                    if (!cancelFlag.get() && firstError.compareAndSet(null, t)) {
                        cancelFlag.set(true)
                        for (c in activeCalls) {
                            try {
                                c.cancel()
                            } catch (_: Exception) {
                            }
                        }
                    }
                } finally {
                    activeCalls.remove(call)
                    if (cancelFlag.get()) {
                        deleteQuietly(partFile)
                    }
                    latch.countDown()
                }
            })
            futures.add(future)
        }

        var lastSpeedBytesPerSec = 0L
        try {
            while (!latch.await(200L, TimeUnit.MILLISECONDS)) {
                val downloaded = totalDownloaded.get().coerceAtMost(totalBytes)
                val nowMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime())
                val remainingBytes = (totalBytes - downloaded).coerceAtLeast(0L)
                val eval = stallBreaker.evaluate(
                    nowMs = nowMs,
                    cumulativeBytes = downloaded,
                    hasNextChannel = hasNextChannel,
                    remainingBytes = remainingBytes,
                )
                if (eval.speedBytesPerSec > 0L) {
                    lastSpeedBytesPerSec = eval.speedBytesPerSec
                }
                if (eval.shouldBreak) {
                    firstError.compareAndSet(null, LowSpeedChannelException(eval.speedBytesPerSec))
                    cancelFlag.set(true)
                    for (c in activeCalls) {
                        try {
                            c.cancel()
                        } catch (_: Exception) {
                        }
                    }
                    break
                }
                val percent = computePercent(downloaded, totalBytes)
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "downloading",
                        percent = percent,
                        downloadedBytes = downloaded,
                        totalBytes = totalBytes,
                        versionTag = versionTag,
                        message = downloadingMessage,
                        speedBytesPerSec = lastSpeedBytesPerSec,
                        channelLabel = parallelChannelLabel,
                        channelIndex = channelIndex,
                        channelTotal = channelTotal,
                    ),
                )
            }
        } catch (ie: InterruptedException) {
            Thread.currentThread().interrupt()
            cancelFlag.set(true)
            for (c in activeCalls) {
                try {
                    c.cancel()
                } catch (_: Exception) {
                }
            }
            throw IOException("多线程下载被中断", ie)
        } finally {
            if (cancelFlag.get()) {
                for (f in futures) {
                    if (!f.isDone) f.cancel(true)
                }
                try {
                    latch.await(1_500L, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
                deleteQuietly(partFile)
            }
        }

        val err = firstError.get()
        if (err != null) {
            deleteQuietly(partFile)
            when (err) {
                is LowSpeedChannelException -> throw err
                is SecurityException -> throw err
                is RangeParallelUnavailableException -> throw err
                is IOException -> throw err
                else -> throw IOException(err.message ?: "多线程分片下载异常", err)
            }
        }

        if (partFile.length() != totalBytes) {
            deleteQuietly(partFile)
            throw IOException(incompleteError)
        }

        emitSafeProgress(
            onProgress,
            buildProgressJson(
                phase = "verifying",
                percent = 100,
                downloadedBytes = totalBytes,
                totalBytes = totalBytes,
                versionTag = versionTag,
                message = "分片下载完成，正在执行全量 SHA-256 验签...",
                speedBytesPerSec = lastSpeedBytesPerSec,
                channelLabel = parallelChannelLabel,
                channelIndex = channelIndex,
                channelTotal = channelTotal,
            ),
        )

        val verifiedBytes = verifyDownloadedFileIntegrity(
            file = partFile,
            expectedSha256 = expectedSha256,
            minBytes = minBytes,
            maxBytes = maxBytes,
            headerValidator = headerValidator,
            invalidHeaderError = invalidHeaderError,
            tooSmallError = tooSmallError,
            tooLargeError = tooLargeError,
            shaMismatchError = shaMismatchError,
        )

        CatLinkDiagLogger.log(
            "INFO",
            "AppSelfUpdater",
            "Verified 4-way range download completed via $parallelChannelLabel ($channelIndex/$channelTotal), bytes=$verifiedBytes, speed=${formatSpeedText(lastSpeedBytesPerSec)}",
        )
        return StreamDownloadOutcome(
            downloadedBytes = verifiedBytes,
            totalBytes = totalBytes,
            finalSpeedBytesPerSec = lastSpeedBytesPerSec,
            channelLabel = parallelChannelLabel,
        )
    }

    private fun runDownloadAndInstallMulti(
        appContext: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ) {
        val updatesDir = File(appContext.cacheDir, UPDATES_DIR_NAME)
        val targetApkFile = File(updatesDir, APK_FILE_NAME)
        var completedPartFile: File? = null

        try {
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                throw IOException("无法创建更新缓存目录")
            }
            if (!updatesDir.isDirectory) {
                throw IOException("更新缓存路径不可用")
            }
            cleanupTempUpdateFiles(updatesDir)

            val vpnActive = isProcessRoutedThroughVpn(appContext)
            val networkPlan = partitionCandidatesForNetwork(downloadUrls, vpnActive)
            if (vpnActive && networkPlan.deferredFallbackCandidates.isNotEmpty()) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "AppSelfUpdater",
                    "VPN route detected for CatLink process: prioritizing ${networkPlan.primaryCandidates.size} direct/custom channel(s) and deferring ${networkPlan.deferredFallbackCandidates.size} domestic mirror(s)",
                )
            }

            val probedPrimary = if (networkPlan.primaryCandidates.size >= 2) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "downloading",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = "正在并发测速优选最快加速通道...",
                        channelLabel = "通道并发测速中",
                        channelIndex = 1,
                        channelTotal = networkPlan.primaryCandidates.size + networkPlan.deferredFallbackCandidates.size,
                    ),
                )
                probeFastestCandidateResults(
                    candidateUrls = networkPlan.primaryCandidates,
                    headerValidator = ::isValidApkHeader,
                )
            } else {
                networkPlan.primaryCandidates.mapIndexed { idx, u ->
                    ChannelProbeResult(
                        url = u,
                        originalIndex = idx,
                        reachable = false,
                        bytesRead = 0L,
                        ttfbMs = Long.MAX_VALUE,
                        elapsedMs = 0L,
                        throughputBytesPerSec = 0L,
                    )
                }
            }

            val deferredProbes = networkPlan.deferredFallbackCandidates.mapIndexed { idx, u ->
                ChannelProbeResult(
                    url = u,
                    originalIndex = probedPrimary.size + idx,
                    reachable = false,
                    bytesRead = 0L,
                    ttfbMs = Long.MAX_VALUE,
                    elapsedMs = 0L,
                    throughputBytesPerSec = 0L,
                )
            }
            val orderedProbes = probedPrimary + deferredProbes
            var knownTotalBytes = resolveKnownTotalBytes(orderedProbes)

            var outcome: StreamDownloadOutcome? = null
            var lastErrorMessage = "下载更新失败，请稍后重试"
            val totalChannels = orderedProbes.size

            for (idx in orderedProbes.indices) {
                var probe = orderedProbes[idx]
                val candidateUrl = probe.url
                val channelLabel = describeChannelLabel(candidateUrl)
                val hasNext = idx + 1 < totalChannels

                try {
                    var parallelTotalBytes = resolveParallelRangeTotalBytesForChannel(
                        probe = probe,
                        knownTotalBytes = knownTotalBytes,
                        minBytes = PARALLEL_RANGE_MIN_BYTES,
                        maxBytes = MAX_APK_BYTES,
                    )
                    // When no channel succeeded in the initial probe (e.g. cold cache or single URL),
                    // run a quick single-channel 206 probe before downloading so 4-way parallel Range
                    // can still engage instead of permanently degrading to single-stream.
                    if (parallelTotalBytes <= 0L && !probe.reachable && knownTotalBytes <= 0L) {
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "正在检测${channelLabel}多线程加速能力...",
                                channelLabel = channelLabel,
                                channelIndex = idx + 1,
                                channelTotal = totalChannels,
                            ),
                        )
                        val lazyActiveCalls = ConcurrentHashMap.newKeySet<Call>()
                        val lazyProbe = probeSingleChannel(
                            url = candidateUrl,
                            originalIndex = probe.originalIndex,
                            headerValidator = ::isValidApkHeader,
                            activeCalls = lazyActiveCalls,
                        )
                        if (lazyProbe.reachable) {
                            probe = lazyProbe
                            if (lazyProbe.supportsRange && lazyProbe.totalContentLength > 0L) {
                                knownTotalBytes = lazyProbe.totalContentLength
                            }
                            parallelTotalBytes = resolveParallelRangeTotalBytesForChannel(
                                probe = probe,
                                knownTotalBytes = knownTotalBytes,
                                minBytes = PARALLEL_RANGE_MIN_BYTES,
                                maxBytes = MAX_APK_BYTES,
                            )
                            CatLinkDiagLogger.log(
                                "INFO",
                                "AppSelfUpdater",
                                "Lazy range probe on $channelLabel (${idx + 1}/$totalChannels): 206=${lazyProbe.supportsRange}, total=${lazyProbe.totalContentLength}",
                            )
                        }
                    }

                    if (parallelTotalBytes > 0L) {
                        val rangePartFile = createAttemptPartFile(updatesDir, "catlink-update")
                        try {
                            outcome = downloadVerifiedPackageParallelRange(
                                url = candidateUrl,
                                partFile = rangePartFile,
                                totalBytes = parallelTotalBytes,
                                expectedSha256 = expectedSha256,
                                minBytes = MIN_APK_BYTES,
                                maxBytes = MAX_APK_BYTES,
                                headerValidator = ::isValidApkHeader,
                                acceptHeader = "application/vnd.android.package-archive, application/octet-stream, */*",
                                invalidHeaderError = "下载文件不是有效的 APK 安装包，已自动拦截",
                                tooSmallError = "安装包体积异常过小，已自动拦截",
                                tooLargeError = "安装包体积超过 64 MiB 安全上限，已中止下载",
                                incompleteError = "安装包下载不完整，请重试",
                                shaMismatchError = "安装包 SHA-256 校验失败，已自动拦截",
                                downloadingMessage = "正在通过${channelLabel}多线程加速下载更新包...",
                                versionTag = versionTag,
                                channelLabel = channelLabel,
                                channelIndex = idx + 1,
                                channelTotal = totalChannels,
                                hasNextChannel = hasNext,
                                onProgress = onProgress,
                            )
                            completedPartFile = rangePartFile
                            break
                        } catch (e: Exception) {
                            deleteQuietly(rangePartFile)
                            if (shouldFallbackToSingleStreamOnParallelError(e)) {
                                CatLinkDiagLogger.log(
                                    "INFO",
                                    "AppSelfUpdater",
                                    "4-way range download degraded on $channelLabel (${e.message}), falling back to single-stream download on same channel",
                                )
                            } else {
                                throw e
                            }
                        }
                    }

                    val streamPartFile = createAttemptPartFile(updatesDir, "catlink-update")
                    try {
                        outcome = downloadVerifiedPackageFromChannel(
                            url = candidateUrl,
                            partFile = streamPartFile,
                            expectedSha256 = expectedSha256,
                            minBytes = MIN_APK_BYTES,
                            maxBytes = MAX_APK_BYTES,
                            headerValidator = ::isValidApkHeader,
                            acceptHeader = "application/vnd.android.package-archive, application/octet-stream, */*",
                            invalidHeaderError = "下载文件不是有效的 APK 安装包，已自动拦截",
                            tooSmallError = "安装包体积异常过小，已自动拦截",
                            tooLargeError = "安装包体积超过 64 MiB 安全上限，已中止下载",
                            incompleteError = "安装包下载不完整，请重试",
                            shaMismatchError = "安装包 SHA-256 校验失败，已自动拦截",
                            downloadingMessage = "正在通过${channelLabel}下载更新包...",
                            versionTag = versionTag,
                            channelLabel = channelLabel,
                            channelIndex = idx + 1,
                            channelTotal = totalChannels,
                            hasNextChannel = hasNext,
                            onProgress = onProgress,
                        )
                        completedPartFile = streamPartFile
                        break
                    } catch (e: Exception) {
                        deleteQuietly(streamPartFile)
                        throw e
                    }
                } catch (e: LowSpeedChannelException) {
                    val slowText = formatSpeedText(e.speedBytesPerSec)
                    lastErrorMessage = e.message ?: "当前通道速度偏慢"
                    CatLinkDiagLogger.log(
                        "WARN",
                        "AppSelfUpdater",
                        "Low-speed stall breaker tripped on $channelLabel (${idx + 1}/$totalChannels, $slowText); switching to next channel",
                    )
                    if (hasNext) {
                        val nextLabel = describeChannelLabel(orderedProbes[idx + 1].url)
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道偏慢 ($slowText)，自动切换更优加速通道 (${idx + 2}/$totalChannels)...",
                                speedBytesPerSec = e.speedBytesPerSec,
                                channelLabel = nextLabel,
                                channelIndex = idx + 2,
                                channelTotal = totalChannels,
                            ),
                        )
                    }
                } catch (e: Exception) {
                    lastErrorMessage = e.message?.takeIf { it.isNotBlank() } ?: "下载更新失败，请稍后重试"
                    CatLinkDiagLogger.log(
                        "WARN",
                        "AppSelfUpdater",
                        "Channel failed on $channelLabel (${idx + 1}/$totalChannels): $lastErrorMessage",
                    )
                    if (hasNext) {
                        val nextLabel = describeChannelLabel(orderedProbes[idx + 1].url)
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道连接异常，正在自动切换加速通道 (${idx + 2}/$totalChannels)...",
                                channelLabel = nextLabel,
                                channelIndex = idx + 2,
                                channelTotal = totalChannels,
                            ),
                        )
                    }
                }
            }

            val finalPartFile = completedPartFile
            if (outcome == null || finalPartFile == null) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = lastErrorMessage,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "verifying",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "SHA-256 校验通过，正在准备覆盖安装...",
                    speedBytesPerSec = outcome.finalSpeedBytesPerSec,
                    channelLabel = outcome.channelLabel,
                ),
            )

            atomicMoveFile(finalPartFile, targetApkFile)
            completedPartFile = null
            pendingVersionTag = versionTag

            if (!canInstallPackages(appContext)) {
                pendingApkFile.set(targetApkFile)
                triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = outcome.downloadedBytes,
                )
            } else {
                val launched = triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = outcome.downloadedBytes,
                )
                if (!launched) {
                    pendingApkFile.set(targetApkFile)
                }
            }
        } catch (e: Exception) {
            completedPartFile?.let(::deleteQuietly)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = e.message?.takeIf { it.isNotBlank() } ?: "下载更新失败，请稍后重试",
                ),
            )
        } finally {
            completedPartFile?.let(::deleteQuietly)
            downloadInFlight.set(false)
        }
    }

    private fun runWebOtaUpdate(
        appContext: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        apkVersionCode: Int,
        onProgress: (JSONObject) -> Unit,
        onReloadRequired: () -> Unit,
    ) {
        val updatesDir = File(appContext.cacheDir, UPDATES_DIR_NAME)
        var completedPartFile: File? = null

        try {
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                throw IOException("无法创建更新缓存目录")
            }
            if (!updatesDir.isDirectory) {
                throw IOException("更新缓存路径不可用")
            }
            cleanupTempUpdateFiles(updatesDir)

            val vpnActive = isProcessRoutedThroughVpn(appContext)
            val networkPlan = partitionCandidatesForNetwork(downloadUrls, vpnActive)
            val probedPrimaryUrls = if (networkPlan.primaryCandidates.size >= 2) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "downloading",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = "正在并发测速优选最快加速通道...",
                        channelLabel = "通道并发测速中",
                        channelIndex = 1,
                        channelTotal = networkPlan.primaryCandidates.size + networkPlan.deferredFallbackCandidates.size,
                    ),
                )
                probeFastestCandidateOrder(
                    candidateUrls = networkPlan.primaryCandidates,
                    headerValidator = WebOtaManager::isValidZipHeader,
                )
            } else {
                networkPlan.primaryCandidates
            }
            val orderedUrls = probedPrimaryUrls + networkPlan.deferredFallbackCandidates

            var outcome: StreamDownloadOutcome? = null
            var lastErrorMessage = "下载流量更新包失败，请稍后重试"
            val totalChannels = orderedUrls.size

            for (idx in orderedUrls.indices) {
                val candidateUrl = orderedUrls[idx]
                val channelLabel = describeChannelLabel(candidateUrl)
                val hasNext = idx + 1 < totalChannels
                val attemptZipPartFile = createAttemptPartFile(updatesDir, "catlink-update-ota")
                try {
                    outcome = downloadVerifiedPackageFromChannel(
                        url = candidateUrl,
                        partFile = attemptZipPartFile,
                        expectedSha256 = expectedSha256,
                        minBytes = WebOtaManager.MIN_BUNDLE_ZIP_BYTES,
                        maxBytes = WebOtaManager.MAX_BUNDLE_ZIP_BYTES,
                        headerValidator = WebOtaManager::isValidZipHeader,
                        acceptHeader = "application/zip, application/octet-stream, */*",
                        invalidHeaderError = "下载文件不是有效的 ZIP 流量包，已自动拦截",
                        tooSmallError = "流量更新包体积异常过小，已自动拦截",
                        tooLargeError = "流量更新包体积超过 16 MiB 安全上限，已中止下载",
                        incompleteError = "流量更新包下载不完整，请重试",
                        shaMismatchError = "流量更新包 SHA-256 校验失败，已自动拦截",
                        downloadingMessage = "正在通过${channelLabel}下载轻量流量更新包...",
                        versionTag = versionTag,
                        channelLabel = channelLabel,
                        channelIndex = idx + 1,
                        channelTotal = totalChannels,
                        hasNextChannel = hasNext,
                        onProgress = onProgress,
                    )
                    completedPartFile = attemptZipPartFile
                    break
                } catch (e: LowSpeedChannelException) {
                    deleteQuietly(attemptZipPartFile)
                    val slowText = formatSpeedText(e.speedBytesPerSec)
                    lastErrorMessage = e.message ?: "当前通道速度偏慢"
                    CatLinkDiagLogger.log(
                        "WARN",
                        "AppSelfUpdater",
                        "Web OTA low-speed stall breaker tripped on $channelLabel (${idx + 1}/$totalChannels, $slowText); switching to next channel",
                    )
                    if (hasNext) {
                        val nextLabel = describeChannelLabel(orderedUrls[idx + 1])
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道偏慢 ($slowText)，自动切换更优加速通道 (${idx + 2}/$totalChannels)...",
                                speedBytesPerSec = e.speedBytesPerSec,
                                channelLabel = nextLabel,
                                channelIndex = idx + 2,
                                channelTotal = totalChannels,
                            ),
                        )
                    }
                } catch (e: Exception) {
                    deleteQuietly(attemptZipPartFile)
                    lastErrorMessage = e.message?.takeIf { it.isNotBlank() } ?: "下载流量更新包失败，请稍后重试"
                    CatLinkDiagLogger.log(
                        "WARN",
                        "AppSelfUpdater",
                        "Web OTA channel failed on $channelLabel (${idx + 1}/$totalChannels): $lastErrorMessage",
                    )
                    if (hasNext) {
                        val nextLabel = describeChannelLabel(orderedUrls[idx + 1])
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道连接异常，正在自动切换加速通道 (${idx + 2}/$totalChannels)...",
                                channelLabel = nextLabel,
                                channelIndex = idx + 2,
                                channelTotal = totalChannels,
                            ),
                        )
                    }
                }
            }

            val finalZipPartFile = completedPartFile
            if (outcome == null || finalZipPartFile == null) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = lastErrorMessage,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "verifying",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "正在校验并应用轻量流量更新包...",
                    speedBytesPerSec = outcome.finalSpeedBytesPerSec,
                    channelLabel = outcome.channelLabel,
                ),
            )

            val installResult = WebOtaManager.installBundleFromZipFile(
                context = appContext,
                zipFile = finalZipPartFile,
                expectedSha256 = expectedSha256,
                targetVersion = versionTag,
                apkVersionCode = apkVersionCode,
            )
            deleteQuietly(finalZipPartFile)
            completedPartFile = null

            if (installResult.isFailure) {
                val errMsg = installResult.exceptionOrNull()?.message?.takeIf { it.isNotBlank() }
                    ?: "应用流量更新包失败，请稍后重试"
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 100,
                        downloadedBytes = outcome.downloadedBytes,
                        totalBytes = outcome.totalBytes,
                        versionTag = versionTag,
                        message = errMsg,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "reloading",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "流量包校验完成，正在 1 秒无感刷新至 $versionTag...",
                ),
            )

            try {
                onReloadRequired()
            } catch (_: Exception) {
            }
        } catch (e: Exception) {
            completedPartFile?.let(::deleteQuietly)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = e.message?.takeIf { it.isNotBlank() } ?: "流量包热更新失败，请稍后重试",
                ),
            )
        } finally {
            completedPartFile?.let(::deleteQuietly)
            downloadInFlight.set(false)
        }
    }

    fun triggerSystemInstaller(
        context: Context,
        apkFile: File,
        onProgress: (JSONObject) -> Unit,
    ): Boolean = triggerSystemInstaller(
        context = context,
        apkFile = apkFile,
        versionTag = pendingVersionTag,
        onProgress = onProgress,
        apkBytes = apkFile.length().coerceAtLeast(0L),
    )

    private fun triggerSystemInstaller(
        context: Context,
        apkFile: File,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
        apkBytes: Long = apkFile.length().coerceAtLeast(0L),
    ): Boolean {
        if (!apkFile.isFile) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = "安装包文件不存在，请重新下载",
                ),
            )
            return false
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "need_install_permission",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "请开启「允许安装未知应用」权限，开启后返回自动安装",
                ),
            )
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                context.startActivity(permIntent)
            } catch (_: Exception) {
                try {
                    val fallback = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:${context.packageName}"),
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(fallback)
                } catch (e: Exception) {
                    emitSafeProgress(
                        onProgress,
                        buildProgressJson(
                            phase = "error",
                            percent = 100,
                            downloadedBytes = apkBytes,
                            totalBytes = apkBytes,
                            versionTag = versionTag,
                            message = "无法打开未知应用安装授权页: ${e.message ?: "请手动前往系统设置开启"}",
                        ),
                    )
                }
            }
            return false
        }

        return try {
            val contentUri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile,
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, APK_MIME_TYPE)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(installIntent)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "installing",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "已校验通过，正在调起系统覆盖安装...",
                ),
            )
            true
        } catch (e: Exception) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "无法调起系统安装器: ${e.message ?: "未知错误"}",
                ),
            )
            false
        }
    }

    private fun filterValidHttpsUrls(rawUrls: List<String>): List<String> {
        val unique = LinkedHashSet<String>()
        for (raw in rawUrls) {
            val validated = validateHttpsUrl(raw)
            if (validated.isSuccess) {
                unique.add(validated.getOrThrow())
                if (unique.size >= MAX_CANDIDATE_URLS) {
                    break
                }
            }
        }
        return unique.toList()
    }

    private fun atomicMoveFile(source: File, target: File) {
        try {
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
            return
        } catch (_: Exception) {
        }

        try {
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            return
        } catch (_: Exception) {
        }

        if (target.exists() && !target.delete()) {
            throw IOException("无法清理旧安装包缓存")
        }
        if (!source.renameTo(target)) {
            throw IOException("无法保存已校验的安装包")
        }
    }

    private fun containsControlChar(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if (code < 0x20 || code == 0x7f) return true
        }
        return false
    }

    private fun computePercent(downloadedBytes: Long, totalBytes: Long): Int {
        if (totalBytes <= 0L) return 0
        return ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
    }

    private fun buildProgressJson(
        phase: String,
        percent: Int,
        downloadedBytes: Long,
        totalBytes: Long,
        versionTag: String,
        message: String,
        speedBytesPerSec: Long = 0L,
        channelLabel: String = "",
        channelIndex: Int = 0,
        channelTotal: Int = 0,
    ): JSONObject {
        val obj = JSONObject()
            .put("phase", phase)
            .put("percent", percent.coerceIn(0, 100))
            .put("downloaded_bytes", downloadedBytes.coerceAtLeast(0L))
            .put("total_bytes", totalBytes.coerceAtLeast(0L))
            .put("version_tag", versionTag)
            .put("message", message)
        if (speedBytesPerSec > 0L) {
            obj.put("speed_bytes_per_sec", speedBytesPerSec)
            obj.put("speedBytesPerSec", speedBytesPerSec)
        }
        if (channelLabel.isNotBlank()) {
            obj.put("channel_label", channelLabel)
        }
        if (channelIndex > 0) {
            obj.put("channel_index", channelIndex)
        }
        if (channelTotal > 0) {
            obj.put("channel_total", channelTotal)
        }
        return obj
    }

    private fun emitSafeProgress(onProgress: (JSONObject) -> Unit, payload: JSONObject) {
        try {
            onProgress(payload)
        } catch (_: Exception) {
        }
    }

    private fun cleanupTempUpdateFiles(updatesDir: File) {
        if (!updatesDir.isDirectory) return
        val children = updatesDir.listFiles() ?: return
        for (child in children) {
            if (!child.isFile) continue
            val lowerName = child.name.lowercase(Locale.ROOT)
            if (lowerName.endsWith(".tmp") || lowerName.endsWith(".part")) {
                deleteQuietly(child)
            }
        }
    }

    private fun deleteQuietly(file: File) {
        try {
            if (file.exists()) {
                file.delete()
            }
        } catch (_: Exception) {
        }
    }
}
