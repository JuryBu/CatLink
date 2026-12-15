package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class AppSelfUpdaterTest {

    private val validShaLower = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    private val validShaUpper = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"

    @Test
    fun validateUpdateRequestAcceptsValidHttpsAndSha256() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://github.com/jurybu/catlink/releases/download/v0.3.0/catlink-android-arm64-v8a-release.apk",
                validShaLower,
            ).isSuccess,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/releases/catlink.apk?sig=ok&v=3",
                validShaUpper,
            ).isSuccess,
        )
    }

    @Test
    fun validateUpdateRequestRejectsNonHttpsAndMissingHost() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "http://example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "http://127.0.0.1:8080/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "file:///data/local/tmp/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "javascript:alert(1)",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https:///missing-host.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://:443/missing-host.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https:example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://\\example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://user:pass@example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "   ",
                validShaLower,
            ).isFailure,
        )
    }

    @Test
    fun validateUpdateRequestRejectsMissingOrMalformedSha256() {
        val url = "https://example.com/catlink.apk"
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "   ").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "abcd").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "a".repeat(63)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "a".repeat(65)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "g".repeat(64)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "$validShaLower\n").isFailure)
    }

    @Test
    fun validateUpdateRequestRejectsControlCharsAndNewlineInjection() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink.apk\r\nX-Injected: 1",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink.apk\n",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink\u0000.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/cat link.apk",
                validShaLower,
            ).isFailure,
        )
    }

    @Test
    fun isValidApkHeaderRecognizesZipMagicAndRejectsTruncatedOrInvalid() {
        assertTrue(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04)))
        assertTrue(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x14, 0x00)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf()))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x05, 0x06)))
        assertFalse(AppSelfUpdater.isValidApkHeader("<!DOCTYPE html>".toByteArray(Charsets.UTF_8)))
    }

    @Test
    fun isValidApkFileEnforcesMagicAndMinimumSize() {
        val tempDir = Files.createTempDirectory("catlink-apk-header-test").toFile()
        try {
            val truncatedApk = File(tempDir, "truncated.apk")
            truncatedApk.writeBytes(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x00, 0x01))
            assertFalse(AppSelfUpdater.isValidApkFile(truncatedApk))

            val validSizedApk = File(tempDir, "valid.apk")
            val payload = ByteArray(AppSelfUpdater.MIN_APK_BYTES.toInt())
            payload[0] = 0x50
            payload[1] = 0x4B
            payload[2] = 0x03
            payload[3] = 0x04
            validSizedApk.writeBytes(payload)
            assertTrue(AppSelfUpdater.isValidApkFile(validSizedApk))

            val fakeHtml = File(tempDir, "fake.apk")
            val htmlBytes = ByteArray(AppSelfUpdater.MIN_APK_BYTES.toInt()) { 'A'.code.toByte() }
            fakeHtml.writeBytes(htmlBytes)
            assertFalse(AppSelfUpdater.isValidApkFile(fakeHtml))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun cleanupOldUpdateFilesRemovesOnlyApkTmpAndPartInsideUpdatesDir() {
        val tempCacheDir = Files.createTempDirectory("catlink-cleanup-test").toFile()
        try {
            assertEquals(0, AppSelfUpdater.cleanupOldUpdateFiles(tempCacheDir))

            val updatesDir = File(tempCacheDir, AppSelfUpdater.UPDATES_DIR_NAME).apply { mkdirs() }
            val oldApk = File(updatesDir, AppSelfUpdater.APK_FILE_NAME).apply { writeBytes(byteArrayOf(1, 2, 3)) }
            val oldUpperApk = File(updatesDir, "legacy-v0.2.0.APK").apply { writeBytes(byteArrayOf(4, 5, 6)) }
            val oldTmp = File(updatesDir, AppSelfUpdater.APK_TEMP_FILE_NAME).apply { writeBytes(byteArrayOf(7, 8)) }
            val oldPart = File(updatesDir, AppSelfUpdater.APK_PART_FILE_NAME).apply { writeBytes(byteArrayOf(9, 10)) }
            val oldOtaPart = File(updatesDir, AppSelfUpdater.WEB_OTA_PART_FILE_NAME).apply { writeBytes(byteArrayOf(11, 12)) }
            val unrelatedInUpdates = File(updatesDir, "keep.txt").apply { writeText("keep") }
            val outsideApk = File(tempCacheDir, "outside.apk").apply { writeBytes(byteArrayOf(9, 9)) }

            val deleted = AppSelfUpdater.cleanupOldUpdateFiles(tempCacheDir)
            assertEquals(5, deleted)
            assertFalse(oldApk.exists())
            assertFalse(oldUpperApk.exists())
            assertFalse(oldTmp.exists())
            assertFalse(oldPart.exists())
            assertFalse(oldOtaPart.exists())
            assertTrue(unrelatedInUpdates.exists())
            assertTrue(outsideApk.exists())
        } finally {
            tempCacheDir.deleteRecursively()
        }
    }

    @Test
    fun parseHttpsUrlListDeduplicatesValidatesFiltersAndCapsAtMaxCandidates() {
        val mixedJson = """
            [
              "https://mirror1.example.com/catlink.apk",
              "http://insecure.example.com/catlink.apk",
              "https://mirror1.example.com/catlink.apk",
              "https://user:pass@evil.example.com/catlink.apk",
              "https://bad.example.com/catlink.apk\nX-Inject: 1",
              "https://bad.example.com/catlink\u0000.apk",
              "file:///data/local/tmp/catlink.apk",
              "javascript:alert(1)",
              "https://\\slash.example.com/catlink.apk",
              null,
              123,
              "https://mirror2.example.com/catlink.apk",
              "https://mirror3.example.com/catlink.apk",
              "https://mirror4.example.com/catlink.apk",
              "https://mirror5.example.com/catlink.apk",
              "https://mirror6.example.com/catlink.apk",
              "https://mirror7.example.com/catlink.apk",
              "https://mirror8.example.com/catlink.apk",
              "https://mirror9.example.com/catlink.apk"
            ]
        """.trimIndent()

        val parsed = AppSelfUpdater.parseHttpsUrlList(mixedJson)
        assertEquals(AppSelfUpdater.MAX_CANDIDATE_URLS, parsed.size)
        assertEquals(
            listOf(
                "https://mirror1.example.com/catlink.apk",
                "https://mirror2.example.com/catlink.apk",
                "https://mirror3.example.com/catlink.apk",
                "https://mirror4.example.com/catlink.apk",
                "https://mirror5.example.com/catlink.apk",
                "https://mirror6.example.com/catlink.apk",
                "https://mirror7.example.com/catlink.apk",
                "https://mirror8.example.com/catlink.apk",
            ),
            parsed,
        )

        // Single bare HTTPS URL compatibility
        assertEquals(
            listOf("https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-web-bundle.zip"),
            AppSelfUpdater.parseHttpsUrlList(
                "https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-web-bundle.zip",
            ),
        )

        // Single JSON-quoted HTTPS URL compatibility
        assertEquals(
            listOf("https://example.com/bundle.zip"),
            AppSelfUpdater.parseHttpsUrlList("\"https://example.com/bundle.zip\""),
        )

        // Single invalid / newline / non-HTTPS strings rejected
        assertTrue(AppSelfUpdater.parseHttpsUrlList("").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("   ").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("http://example.com/bundle.zip").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("https://user:secret@example.com/bundle.zip").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("https://example.com/bundle.zip\n").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("[invalid json").isEmpty())

        // fetchHttpsText returns ok=false cleanly when no valid HTTPS URL is supplied
        val emptyFetch = AppSelfUpdater.fetchHttpsText(listOf("http://example.com/a.txt", "https://user:pass@example.com/b.txt"))
        assertFalse(emptyFetch.getBoolean("ok"))
        assertTrue(emptyFetch.getString("error").isNotBlank())
    }

    @Test
    fun rankProbedCandidatesPrioritizesHighestThroughputThenLowestTtfbAndKeepsUnreachableFallback() {
        val samples = listOf(
            AppSelfUpdater.ChannelProbeResult(
                url = "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                originalIndex = 0,
                reachable = true,
                bytesRead = 65_536L,
                ttfbMs = 180L,
                elapsedMs = 400L,
                throughputBytesPerSec = 163_840L,
            ),
            AppSelfUpdater.ChannelProbeResult(
                url = "https://edgeone.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                originalIndex = 1,
                reachable = true,
                bytesRead = 65_536L,
                ttfbMs = 95L,
                elapsedMs = 120L,
                throughputBytesPerSec = 2_400_000L,
            ),
            AppSelfUpdater.ChannelProbeResult(
                url = "https://hk.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                originalIndex = 2,
                reachable = true,
                bytesRead = 65_536L,
                ttfbMs = 70L,
                elapsedMs = 120L,
                throughputBytesPerSec = 2_400_000L,
            ),
            AppSelfUpdater.ChannelProbeResult(
                url = "https://broken.example.com/a.apk",
                originalIndex = 3,
                reachable = false,
                bytesRead = 0L,
                ttfbMs = Long.MAX_VALUE,
                elapsedMs = 3_500L,
                throughputBytesPerSec = 0L,
            ),
            AppSelfUpdater.ChannelProbeResult(
                url = "https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                originalIndex = 4,
                reachable = false,
                bytesRead = 0L,
                ttfbMs = Long.MAX_VALUE,
                elapsedMs = 3_500L,
                throughputBytesPerSec = 0L,
            ),
        )

        val ranked = AppSelfUpdater.rankProbedCandidates(samples)
        assertEquals(
            listOf(
                // Same throughput (2.4 MB/s), lower TTFB (70ms < 95ms) wins
                "https://hk.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                "https://edgeone.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
                // Unreachable channels preserved in original order as fallback
                "https://broken.example.com/a.apk",
                "https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk",
            ),
            ranked,
        )

        // When every channel probe fails, original priority order is preserved intact
        val allFailed = listOf(
            AppSelfUpdater.ChannelProbeResult("https://a.example/1.apk", 0, false, 0L, Long.MAX_VALUE, 3500L, 0L),
            AppSelfUpdater.ChannelProbeResult("https://b.example/1.apk", 1, false, 0L, Long.MAX_VALUE, 3500L, 0L),
            AppSelfUpdater.ChannelProbeResult("https://github.com/1.apk", 2, false, 0L, Long.MAX_VALUE, 3500L, 0L),
        )
        assertEquals(
            listOf("https://a.example/1.apk", "https://b.example/1.apk", "https://github.com/1.apk"),
            AppSelfUpdater.rankProbedCandidates(allFailed),
        )
    }

    @Test
    fun probeFastestCandidateOrderRunsInjectedProbesConcurrentlyAndRanksWinnerFirst() {
        val candidates = listOf(
            "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/app.apk",
            "https://edgeone.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/app.apk",
            "https://github.com/JuryBu/CatLink/releases/download/v0.4.1/app.apk",
        )

        val ordered = AppSelfUpdater.probeFastestCandidateOrder(
            candidateUrls = candidates,
            overallBudgetMs = 2_000L,
        ) { url, idx ->
            when (idx) {
                0 -> AppSelfUpdater.ChannelProbeResult(url, idx, true, 65_536L, 260L, 650L, 100_000L)
                1 -> AppSelfUpdater.ChannelProbeResult(url, idx, true, 65_536L, 55L, 80L, 3_200_000L)
                else -> AppSelfUpdater.ChannelProbeResult(url, idx, true, 65_536L, 900L, 1200L, 54_000L)
            }
        }

        assertEquals(candidates[1], ordered[0])
        assertEquals(candidates[0], ordered[1])
        assertEquals(candidates[2], ordered[2])
    }

    @Test
    fun lowSpeedStallBreakerTripsAfterWarmupAndSustainedLowSpeed() {
        val breaker = AppSelfUpdater.LowSpeedStallBreaker(
            thresholdBytesPerSec = 180L * 1024L,
            warmupMs = 5_000L,
            sustainMs = 5_000L,
            windowMs = 3_000L,
        )

        // Simulate steady 60 KB/s crawl (60 * 1024 B/s) with a next fallback channel available
        val slowRate = 60L * 1024L
        var bytes = 0L

        // Initial sample at t=0
        val e0 = breaker.evaluate(nowMs = 0L, cumulativeBytes = 0L, hasNextChannel = true, remainingBytes = 7_000_000L)
        assertFalse(e0.shouldBreak)

        // During 5s warmup period (t=1s..4s): never breaks even at 60 KB/s
        for (sec in 1..4) {
            bytes = sec * slowRate
            val ev = breaker.evaluate(
                nowMs = sec * 1_000L,
                cumulativeBytes = bytes,
                hasNextChannel = true,
                remainingBytes = 7_000_000L - bytes,
            )
            assertFalse("must not break during warmup at t=${sec}s", ev.shouldBreak)
            assertTrue("should report live throughput", ev.speedBytesPerSec in 50_000L..70_000L)
        }

        // t=5s..9s: low-speed timer starts at 5s, accumulates 0..4s (< 5s sustain) -> still no break
        for (sec in 5..9) {
            bytes = sec * slowRate
            val ev = breaker.evaluate(
                nowMs = sec * 1_000L,
                cumulativeBytes = bytes,
                hasNextChannel = true,
                remainingBytes = 7_000_000L - bytes,
            )
            assertFalse("must not break before 5s sustained low speed at t=${sec}s", ev.shouldBreak)
        }

        // t=10s: 5s continuous low speed after 5s warmup -> trip circuit breaker!
        bytes = 10L * slowRate
        val tripped = breaker.evaluate(
            nowMs = 10_000L,
            cumulativeBytes = bytes,
            hasNextChannel = true,
            remainingBytes = 7_000_000L - bytes,
        )
        assertTrue("breaker must trip at t=10s", tripped.shouldBreak)
        assertTrue(tripped.lowSpeedDurationMs >= 5_000L)
    }

    @Test
    fun lowSpeedStallBreakerResetsOnSpeedRecoveryAndNeverTripsOnLastFallbackChannel() {
        // 1. Recovery resets low-speed duration timer
        val recoveringBreaker = AppSelfUpdater.LowSpeedStallBreaker()
        recoveringBreaker.evaluate(0L, 0L, hasNextChannel = true)
        recoveringBreaker.evaluate(5_000L, 5L * 60L * 1024L, hasNextChannel = true)
        val slowMid = recoveringBreaker.evaluate(8_000L, 8L * 60L * 1024L, hasNextChannel = true)
        assertFalse(slowMid.shouldBreak)
        assertEquals(3_000L, slowMid.lowSpeedDurationMs)

        // Throughput recovers above 180 KB/s (burst 1.5 MB over 1s)
        val recovered = recoveringBreaker.evaluate(9_000L, 8L * 60L * 1024L + 1_500_000L, hasNextChannel = true)
        assertFalse(recovered.shouldBreak)
        assertEquals(0L, recovered.lowSpeedDurationMs)

        // 2. Final fallback channel (hasNextChannel = false) must NEVER break regardless of slowness
        val fallbackBreaker = AppSelfUpdater.LowSpeedStallBreaker()
        for (sec in 0..30) {
            val ev = fallbackBreaker.evaluate(
                nowMs = sec * 1_000L,
                cumulativeBytes = sec * 10L * 1024L,
                hasNextChannel = false,
                remainingBytes = 7_000_000L,
            )
            assertFalse("last fallback channel must never break at t=${sec}s", ev.shouldBreak)
        }

        // 3. Pure predicate guard: never break on last channel or when nearly complete
        assertFalse(
            AppSelfUpdater.shouldTriggerLowSpeedBreak(
                elapsedMs = 20_000L,
                speedBytesPerSec = 20_000L,
                lowSpeedDurationMs = 15_000L,
                hasNextChannel = false,
            ),
        )
        assertFalse(
            AppSelfUpdater.shouldTriggerLowSpeedBreak(
                elapsedMs = 20_000L,
                speedBytesPerSec = 20_000L,
                lowSpeedDurationMs = 15_000L,
                hasNextChannel = true,
                remainingBytes = 200L * 1024L,
            ),
        )
        assertTrue(
            AppSelfUpdater.shouldTriggerLowSpeedBreak(
                elapsedMs = 12_000L,
                speedBytesPerSec = 60L * 1024L,
                lowSpeedDurationMs = 5_000L,
                hasNextChannel = true,
                remainingBytes = 4_000_000L,
            ),
        )
    }

    @Test
    fun channelLabelsAndSpeedFormattingProduceCleanOutput() {
        assertEquals(
            "GitHub 官方直连",
            AppSelfUpdater.describeChannelLabel("https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk"),
        )
        assertEquals(
            "优选加速通道 · CDN",
            AppSelfUpdater.describeChannelLabel("https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk"),
        )
        assertEquals(
            "优选加速通道 · EdgeOne",
            AppSelfUpdater.describeChannelLabel("https://edgeone.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk"),
        )
        assertEquals(
            "优选加速通道 · 香港",
            AppSelfUpdater.describeChannelLabel("https://hk.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk"),
        )
        assertEquals(
            "优选加速通道",
            AppSelfUpdater.describeChannelLabel("https://gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.apk"),
        )
        assertEquals(
            "自定义加速通道",
            AppSelfUpdater.describeChannelLabel("https://custom.example.com/a.apk"),
        )

        assertEquals("63.0 KB/s", AppSelfUpdater.formatSpeedText(63L * 1024L))
        assertEquals("320 KB/s", AppSelfUpdater.formatSpeedText(320L * 1024L))
        assertEquals("3.2 MB/s", AppSelfUpdater.formatSpeedText((3.2 * 1024 * 1024).toLong()))
    }

    @Test
    fun parseContentRangeAndBuildRangeChunksCoverExactByteSpanWithoutOverlap() {
        assertEquals(7_340_032L, AppSelfUpdater.parseContentRangeTotalBytes("bytes 0-65535/7340032"))
        assertEquals(7_340_032L, AppSelfUpdater.parseContentRangeTotalBytes("BYTES 0-65535/7340032"))
        assertEquals(-1L, AppSelfUpdater.parseContentRangeTotalBytes("bytes 0-65535/*"))
        assertEquals(-1L, AppSelfUpdater.parseContentRangeTotalBytes("invalid"))
        assertEquals(-1L, AppSelfUpdater.parseContentRangeTotalBytes(null))

        // Below 2 MiB threshold: should stay single-stream (empty chunks)
        assertTrue(AppSelfUpdater.buildRangeChunks(AppSelfUpdater.PARALLEL_RANGE_MIN_BYTES - 1L).isEmpty())

        // Odd byte size >= 2 MiB: 4 contiguous non-overlapping chunks summing to exact total
        val oddTotal = 7_340_035L
        val chunks = AppSelfUpdater.buildRangeChunks(oddTotal, 4)
        assertEquals(4, chunks.size)
        assertEquals(0L, chunks.first().start)
        assertEquals(oddTotal - 1L, chunks.last().endInclusive)
        for (i in 1 until chunks.size) {
            assertEquals(chunks[i - 1].endInclusive + 1L, chunks[i].start)
        }
        assertEquals(oddTotal, chunks.sumOf { it.expectedLength })
    }

    @Test
    fun verifyDownloadedFileIntegrityEnforcesMagicBoundsAndConstantTimeSha256() {
        val tempDir = Files.createTempDirectory("catlink-verify-file-test").toFile()
        try {
            val payload = ByteArray(AppSelfUpdater.MIN_APK_BYTES.toInt() + 123) { (it % 251).toByte() }
            payload[0] = 0x50
            payload[1] = 0x4B
            payload[2] = 0x03
            payload[3] = 0x04

            val apkFile = File(tempDir, "valid.apk.part")
            apkFile.writeBytes(payload)

            val expectedSha = CatLinkRelayCrypto.toHex(
                java.security.MessageDigest.getInstance("SHA-256").digest(payload),
            )

            val verifiedLen = AppSelfUpdater.verifyDownloadedFileIntegrity(
                file = apkFile,
                expectedSha256 = expectedSha,
                minBytes = AppSelfUpdater.MIN_APK_BYTES,
                maxBytes = AppSelfUpdater.MAX_APK_BYTES,
                headerValidator = AppSelfUpdater::isValidApkHeader,
                invalidHeaderError = "bad header",
                tooSmallError = "too small",
                tooLargeError = "too large",
                shaMismatchError = "bad sha",
            )
            assertEquals(payload.size.toLong(), verifiedLen)

            // Wrong SHA-256 rejected
            var shaFailed = false
            try {
                AppSelfUpdater.verifyDownloadedFileIntegrity(
                    file = apkFile,
                    expectedSha256 = "0".repeat(64),
                    minBytes = AppSelfUpdater.MIN_APK_BYTES,
                    maxBytes = AppSelfUpdater.MAX_APK_BYTES,
                    headerValidator = AppSelfUpdater::isValidApkHeader,
                    invalidHeaderError = "bad header",
                    tooSmallError = "too small",
                    tooLargeError = "too large",
                    shaMismatchError = "bad sha",
                )
            } catch (e: SecurityException) {
                shaFailed = e.message == "bad sha"
            }
            assertTrue(shaFailed)

            // Corrupted header rejected even with matching SHA-256
            payload[0] = 0x3C
            apkFile.writeBytes(payload)
            val badHeaderSha = CatLinkRelayCrypto.toHex(
                java.security.MessageDigest.getInstance("SHA-256").digest(payload),
            )
            var headerFailed = false
            try {
                AppSelfUpdater.verifyDownloadedFileIntegrity(
                    file = apkFile,
                    expectedSha256 = badHeaderSha,
                    minBytes = AppSelfUpdater.MIN_APK_BYTES,
                    maxBytes = AppSelfUpdater.MAX_APK_BYTES,
                    headerValidator = AppSelfUpdater::isValidApkHeader,
                    invalidHeaderError = "bad header",
                    tooSmallError = "too small",
                    tooLargeError = "too large",
                    shaMismatchError = "bad sha",
                )
            } catch (e: SecurityException) {
                headerFailed = e.message == "bad header"
            }
            assertTrue(headerFailed)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun matchesExpectedContentRangeValidatesExactBoundsAndTotal() {
        assertTrue(
            AppSelfUpdater.matchesExpectedContentRange(
                header = "bytes 0-65535/7340032",
                expectedStart = 0L,
                expectedEndInclusive = 65_535L,
                expectedTotal = 7_340_032L,
            ),
        )
        assertTrue(
            AppSelfUpdater.matchesExpectedContentRange(
                header = "  BYTES   1835008-3670015/7340032  ",
                expectedStart = 1_835_008L,
                expectedEndInclusive = 3_670_015L,
                expectedTotal = 7_340_032L,
            ),
        )

        // Start, end, or total mismatch must be rejected
        assertFalse(
            AppSelfUpdater.matchesExpectedContentRange(
                header = "bytes 1-65535/7340032",
                expectedStart = 0L,
                expectedEndInclusive = 65_535L,
                expectedTotal = 7_340_032L,
            ),
        )
        assertFalse(
            AppSelfUpdater.matchesExpectedContentRange(
                header = "bytes 0-65534/7340032",
                expectedStart = 0L,
                expectedEndInclusive = 65_535L,
                expectedTotal = 7_340_032L,
            ),
        )
        assertFalse(
            AppSelfUpdater.matchesExpectedContentRange(
                header = "bytes 0-65535/7340033",
                expectedStart = 0L,
                expectedEndInclusive = 65_535L,
                expectedTotal = 7_340_032L,
            ),
        )

        // Wildcard total, missing, malformed, or invalid expected bounds must be rejected
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("bytes 0-65535/*", 0L, 65_535L, 7_340_032L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange(null, 0L, 65_535L, 7_340_032L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("", 0L, 65_535L, 7_340_032L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("items 0-65535/7340032", 0L, 65_535L, 7_340_032L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("bytes 0-65535/7340032", -1L, 65_535L, 7_340_032L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("bytes 10-5/100", 10L, 5L, 100L))
        assertFalse(AppSelfUpdater.matchesExpectedContentRange("bytes 0-100/100", 0L, 100L, 100L))
    }

    @Test
    fun rangeHttpStatusFallbackAllowsOnly200_416_429AndSkipsBadOrigins() {
        assertTrue(AppSelfUpdater.shouldFallbackToSingleStreamOnRangeHttpStatus(200))
        assertTrue(AppSelfUpdater.shouldFallbackToSingleStreamOnRangeHttpStatus(416))
        assertTrue(AppSelfUpdater.shouldFallbackToSingleStreamOnRangeHttpStatus(429))

        for (badCode in listOf(206, 301, 302, 400, 401, 403, 404, 410, 500, 502, 503, 504)) {
            assertFalse(
                "HTTP $badCode must not fall back to same-origin single-stream download",
                AppSelfUpdater.shouldFallbackToSingleStreamOnRangeHttpStatus(badCode),
            )
        }
    }

    @Test
    fun createAttemptPartFileGeneratesUniquePartNamesCleanedByCleanupOldUpdateFiles() {
        val tempCacheDir = Files.createTempDirectory("catlink-attempt-part-test").toFile()
        try {
            val updatesDir = File(tempCacheDir, AppSelfUpdater.UPDATES_DIR_NAME).apply { mkdirs() }
            val attempt1 = AppSelfUpdater.createAttemptPartFile(updatesDir)
            val attempt2 = AppSelfUpdater.createAttemptPartFile(updatesDir)
            val otaAttempt = AppSelfUpdater.createAttemptPartFile(updatesDir, "catlink-update-ota")

            assertNotEquals(attempt1.name, attempt2.name)
            assertTrue(attempt1.name.startsWith("catlink-update.") && attempt1.name.endsWith(".part"))
            assertTrue(attempt2.name.startsWith("catlink-update.") && attempt2.name.endsWith(".part"))
            assertTrue(otaAttempt.name.startsWith("catlink-update-ota.") && otaAttempt.name.endsWith(".part"))

            attempt1.writeBytes(byteArrayOf(1, 2, 3))
            attempt2.writeBytes(byteArrayOf(4, 5, 6))
            otaAttempt.writeBytes(byteArrayOf(7, 8, 9))
            val keepFile = File(updatesDir, "keep-manifest.json").apply { writeText("{}") }

            val deleted = AppSelfUpdater.cleanupOldUpdateFiles(tempCacheDir)
            assertEquals(3, deleted)
            assertFalse(attempt1.exists())
            assertFalse(attempt2.exists())
            assertFalse(otaAttempt.exists())
            assertTrue(keepFile.exists())
        } finally {
            tempCacheDir.deleteRecursively()
        }
    }

    @Test
    fun lowSpeedStallBreakerHandlesNegativeNanoTimeValuesAndZeroCrossing() {
        // 1. Entire download window stays in negative monotonic timestamps (e.g. JVM nanoTime() < 0)
        val negativeBreaker = AppSelfUpdater.LowSpeedStallBreaker(
            thresholdBytesPerSec = 180L * 1024L,
            warmupMs = 5_000L,
            sustainMs = 5_000L,
            windowMs = 3_000L,
        )
        val slowRate = 50L * 1024L
        val baseNegMs = -50_000L

        val first = negativeBreaker.evaluate(
            nowMs = baseNegMs,
            cumulativeBytes = 0L,
            hasNextChannel = true,
            remainingBytes = 6_000_000L,
        )
        assertFalse(first.shouldBreak)

        for (sec in 1..9) {
            val ev = negativeBreaker.evaluate(
                nowMs = baseNegMs + sec * 1_000L,
                cumulativeBytes = sec * slowRate,
                hasNextChannel = true,
                remainingBytes = 6_000_000L - sec * slowRate,
            )
            assertFalse("must not break before warmup + sustain at t=-${50 - sec}s", ev.shouldBreak)
            assertTrue("live speed must compute under negative timestamps", ev.speedBytesPerSec in 40_000L..60_000L)
        }

        val tripped = negativeBreaker.evaluate(
            nowMs = baseNegMs + 10_000L,
            cumulativeBytes = 10L * slowRate,
            hasNextChannel = true,
            remainingBytes = 6_000_000L - 10L * slowRate,
        )
        assertTrue("breaker must trip under negative timestamps", tripped.shouldBreak)
        assertTrue(tripped.lowSpeedDurationMs >= 5_000L)

        // 2. Monotonic timestamp crossing from negative through 0 to positive
        val crossingBreaker = AppSelfUpdater.LowSpeedStallBreaker(
            thresholdBytesPerSec = 180L * 1024L,
            warmupMs = 5_000L,
            sustainMs = 5_000L,
            windowMs = 3_000L,
        )
        val crossBase = -3_000L
        crossingBreaker.evaluate(crossBase, 0L, hasNextChannel = true, remainingBytes = 8_000_000L)
        for (sec in 1..8) {
            val ev = crossingBreaker.evaluate(
                nowMs = crossBase + sec * 1_000L,
                cumulativeBytes = sec * slowRate,
                hasNextChannel = true,
                remainingBytes = 8_000_000L - sec * slowRate,
            )
            assertFalse(ev.shouldBreak)
        }
        // Speed recovers after crossing zero (t=+6s)
        val recovered = crossingBreaker.evaluate(
            nowMs = crossBase + 9_000L,
            cumulativeBytes = 8L * slowRate + 1_200_000L,
            hasNextChannel = true,
            remainingBytes = 5_000_000L,
        )
        assertFalse(recovered.shouldBreak)
        assertEquals(0L, recovered.lowSpeedDurationMs)
    }

    @Test
    fun probeFastestCandidateOrderRunsAllMaxCandidatesConcurrently() {
        assertEquals(AppSelfUpdater.MAX_CANDIDATE_URLS, AppSelfUpdater.PROBE_MAX_CONCURRENCY)
        val candidates = (1..AppSelfUpdater.MAX_CANDIDATE_URLS).map { idx ->
            "https://mirror$idx.example.com/catlink.apk"
        }
        val barrier = CountDownLatch(candidates.size)

        val ordered = AppSelfUpdater.probeFastestCandidateOrder(
            candidateUrls = candidates,
            overallBudgetMs = 3_000L,
        ) { url, idx ->
            barrier.countDown()
            val allStartedConcurrently = barrier.await(1_500L, TimeUnit.MILLISECONDS)
            AppSelfUpdater.ChannelProbeResult(
                url = url,
                originalIndex = idx,
                reachable = allStartedConcurrently,
                bytesRead = if (allStartedConcurrently) 65_536L else 0L,
                ttfbMs = (100L + (candidates.size - idx) * 10L),
                elapsedMs = 150L,
                throughputBytesPerSec = if (allStartedConcurrently) (idx + 1).toLong() * 200_000L else 0L,
            )
        }

        // Last candidate (index 7) had the highest throughput and must be probed concurrently and ranked first
        assertEquals(candidates.last(), ordered.first())
    }

    @Test
    fun partitionCandidatesForNetworkPrioritizesGithubDirectAndDefersBuiltinMirrorsWhenVpnActive() {
        val urls = listOf(
            "https://custom.mirror.example/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            "https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            "https://gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            "https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
        )

        // Direct physical network (e.g. CatCloud protectCatLinkDirect bypass): keep all candidates in primary probe
        val directPlan = AppSelfUpdater.partitionCandidatesForNetwork(urls, vpnActive = false)
        assertEquals(urls, directPlan.primaryCandidates)
        assertTrue(directPlan.deferredFallbackCandidates.isEmpty())

        // VPN active: direct GitHub first, custom mirror next, built-in domestic gh-proxy mirrors deferred as fallback
        val vpnPlan = AppSelfUpdater.partitionCandidatesForNetwork(urls, vpnActive = true)
        assertEquals(
            listOf(
                "https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
                "https://custom.mirror.example/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            ),
            vpnPlan.primaryCandidates,
        )
        assertEquals(
            listOf(
                "https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
                "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
                "https://gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            ),
            vpnPlan.deferredFallbackCandidates,
        )

        // Mirror-only list (no direct GitHub): never produce empty primaryCandidates
        val mirrorsOnly = listOf(urls[1], urls[2])
        val mirrorOnlyPlan = AppSelfUpdater.partitionCandidatesForNetwork(mirrorsOnly, vpnActive = true)
        assertEquals(mirrorsOnly, mirrorOnlyPlan.primaryCandidates)
        assertTrue(mirrorOnlyPlan.deferredFallbackCandidates.isEmpty())
    }

    @Test
    fun resolveParallelRangeTotalBytesRecovers4WayDownloadOnTimedOutFallbackChannel() {
        val apkSize = 8_045_578L
        val probedDirect = AppSelfUpdater.ChannelProbeResult(
            url = "https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            originalIndex = 5,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 1_764L,
            elapsedMs = 2_100L,
            throughputBytesPerSec = 31_200L,
            supportsRange = true,
            totalContentLength = apkSize,
        )
        val timedOutMirror = AppSelfUpdater.ChannelProbeResult(
            url = "https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.5.13/a.apk",
            originalIndex = 0,
            reachable = false,
            bytesRead = 0L,
            ttfbMs = Long.MAX_VALUE,
            elapsedMs = 5_500L,
            throughputBytesPerSec = 0L,
            supportsRange = false,
            totalContentLength = -1L,
        )
        val explicitNoRangeMirror = AppSelfUpdater.ChannelProbeResult(
            url = "https://single-only.example/a.apk",
            originalIndex = 1,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 300L,
            elapsedMs = 500L,
            throughputBytesPerSec = 131_072L,
            supportsRange = false,
            totalContentLength = -1L,
        )

        val knownTotal = AppSelfUpdater.resolveKnownTotalBytes(listOf(timedOutMirror, explicitNoRangeMirror, probedDirect))
        assertEquals(apkSize, knownTotal)

        // Timed-out fallback mirror inherits verified total size and recovers 4-way parallel Range
        assertEquals(
            apkSize,
            AppSelfUpdater.resolveParallelRangeTotalBytesForChannel(timedOutMirror, knownTotal),
        )
        // Reachable mirror that explicitly did NOT return HTTP 206 stays single-stream
        assertEquals(
            -1L,
            AppSelfUpdater.resolveParallelRangeTotalBytesForChannel(explicitNoRangeMirror, knownTotal),
        )
        // Own verified 206 length always wins
        assertEquals(
            apkSize,
            AppSelfUpdater.resolveParallelRangeTotalBytesForChannel(probedDirect, -1L),
        )
        // Below min parallel size returns -1L
        assertEquals(
            -1L,
            AppSelfUpdater.resolveParallelRangeTotalBytesForChannel(timedOutMirror, AppSelfUpdater.PARALLEL_RANGE_MIN_BYTES - 1L),
        )
    }

    @Test
    fun shouldEarlyStopChannelProbesWaitsForColdMirrorsButStopsEarlyWhenFastWinnerReady() {
        val slowDirect = AppSelfUpdater.ChannelProbeResult(
            url = "https://github.com/a.apk",
            originalIndex = 5,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 1_764L,
            elapsedMs = 2_100L,
            throughputBytesPerSec = 30_000L,
            supportsRange = true,
            totalContentLength = 8_045_578L,
        )
        val slowMirror = AppSelfUpdater.ChannelProbeResult(
            url = "https://cdn.gh-proxy.org/a.apk",
            originalIndex = 0,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 2_000L,
            elapsedMs = 2_300L,
            throughputBytesPerSec = 28_000L,
            supportsRange = true,
            totalContentLength = 8_045_578L,
        )
        val goodMirror = AppSelfUpdater.ChannelProbeResult(
            url = "https://gh-proxy.org/a.apk",
            originalIndex = 2,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 500L,
            elapsedMs = 700L,
            throughputBytesPerSec = 93_000L,
            supportsRange = true,
            totalContentLength = 8_045_578L,
        )
        val fastWinner = AppSelfUpdater.ChannelProbeResult(
            url = "https://gh-proxy.com/a.apk",
            originalIndex = 1,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 120L,
            elapsedMs = 200L,
            throughputBytesPerSec = 327_680L,
            supportsRange = true,
            totalContentLength = 8_045_578L,
        )

        // Before min elapsed (2.2s): never early stop while probes are still running
        assertFalse(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(fastWinner, goodMirror),
                totalCandidates = 6,
                elapsedMs = 1_500L,
            ),
        )
        // Cold cache scenario: only 1 slow channel (30 KB/s) or 2 slow channels (< 64 KB/s) -> keep waiting
        assertFalse(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(slowDirect),
                totalCandidates = 6,
                elapsedMs = 2_500L,
            ),
        )
        assertFalse(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(slowDirect, slowMirror),
                totalCandidates = 6,
                elapsedMs = 2_500L,
            ),
        )
        // Fast 206 winner (>= 256 KB/s) after 2.2s -> early stop immediately
        assertTrue(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(fastWinner),
                totalCandidates = 6,
                elapsedMs = 2_300L,
            ),
        )
        // 2 reachable with at least one good 206 channel (>= 64 KB/s) after 2.2s -> early stop
        assertTrue(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(slowDirect, goodMirror),
                totalCandidates = 6,
                elapsedMs = 2_300L,
            ),
        )
        // 3 reachable even if modest speed -> early stop
        assertTrue(
            AppSelfUpdater.shouldEarlyStopChannelProbes(
                completedResults = listOf(slowDirect, slowMirror, slowMirror.copy(url = "https://hk.gh-proxy.com/a.apk", originalIndex = 4)),
                totalCandidates = 6,
                elapsedMs = 2_300L,
            ),
        )
    }

    @Test
    fun rankProbedCandidateResultsPrefers206ParallelCapableChannelOverSingleStreamWithin3xMargin() {
        val singleStreamOnly = AppSelfUpdater.ChannelProbeResult(
            url = "https://single.example/a.apk",
            originalIndex = 0,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 400L,
            elapsedMs = 600L,
            throughputBytesPerSec = 110_000L,
            supportsRange = false,
            totalContentLength = -1L,
        )
        val rangeCapable = AppSelfUpdater.ChannelProbeResult(
            url = "https://gh-proxy.org/a.apk",
            originalIndex = 1,
            reachable = true,
            bytesRead = 65_536L,
            ttfbMs = 600L,
            elapsedMs = 1_100L,
            throughputBytesPerSec = 60_000L,
            supportsRange = true,
            totalContentLength = 8_045_578L,
        )

        // 60 KB/s * 3 >= 110 KB/s, so 206-capable channel ranks first for 4-way acceleration
        val ranked = AppSelfUpdater.rankProbedCandidateResults(listOf(singleStreamOnly, rangeCapable))
        assertEquals(rangeCapable.url, ranked.first().url)

        // When single-stream is dramatically (>3x) faster than 206 channel, single-stream still wins
        val superFastSingle = singleStreamOnly.copy(throughputBytesPerSec = 500_000L)
        val rankedFastSingle = AppSelfUpdater.rankProbedCandidateResults(listOf(superFastSingle, rangeCapable))
        assertEquals(superFastSingle.url, rankedFastSingle.first().url)
    }

    @Test
    fun lowSpeedStallBreakerToleratesColdOriginPullBeforeFirstByteAndBreaksAt16s() {
        val breaker = AppSelfUpdater.LowSpeedStallBreaker(
            thresholdBytesPerSec = 180L * 1024L,
            warmupMs = 5_000L,
            sustainMs = 5_000L,
            windowMs = 3_000L,
            firstByteTimeoutMs = 16_000L,
        )
        // 0 bytes for 0..15s (cold CDN origin pull) must NOT falsely break at 10s
        for (sec in 0..15) {
            val ev = breaker.evaluate(
                nowMs = sec * 1_000L,
                cumulativeBytes = 0L,
                hasNextChannel = true,
                remainingBytes = 8_000_000L,
            )
            assertFalse("cold origin pull at t=${sec}s must not trip breaker prematurely", ev.shouldBreak)
        }
        // At 16s with still 0 bytes, breaker cleanly switches to next channel
        val dead = breaker.evaluate(
            nowMs = 16_000L,
            cumulativeBytes = 0L,
            hasNextChannel = true,
            remainingBytes = 8_000_000L,
        )
        assertTrue(dead.shouldBreak)

        // When first byte arrives at 12s and then downloads fast, breaker must reset warmup and never break
        val coldThenFast = AppSelfUpdater.LowSpeedStallBreaker(firstByteTimeoutMs = 16_000L)
        coldThenFast.evaluate(0L, 0L, hasNextChannel = true, remainingBytes = 8_000_000L)
        assertFalse(coldThenFast.evaluate(11_000L, 0L, hasNextChannel = true, remainingBytes = 8_000_000L).shouldBreak)
        assertFalse(coldThenFast.evaluate(12_000L, 65_536L, hasNextChannel = true, remainingBytes = 7_934_464L).shouldBreak)
        assertFalse(coldThenFast.evaluate(13_000L, 1_200_000L, hasNextChannel = true, remainingBytes = 6_800_000L).shouldBreak)
    }

    @Test
    fun shouldFallbackToSingleStreamOnParallelErrorProtectsSecurityExceptions() {
        assertTrue(AppSelfUpdater.shouldFallbackToSingleStreamOnParallelError(java.io.IOException("chunk read timeout")))
        assertFalse(AppSelfUpdater.shouldFallbackToSingleStreamOnParallelError(SecurityException("SHA-256 mismatch")))
    }
}
