package io.github.jurybu.catlink

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.Charset
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class SolarIpGeoLocatorTest {

    @Test
    fun parseBilibiliHandlesStringAndNumberCoordsAndRedactsIp() {
        val rawStr = """
            {
              "code": 0,
              "data": {
                "addr": "203.0.113.42",
                "country": "中国",
                "province": "江苏",
                "city": "南京",
                "latitude": "32.060255",
                "longitude": "118.796877"
              }
            }
        """.trimIndent()
        val parsed = SolarIpGeoLocator.parseBilibili(rawStr, 1796684800000L)
        assertNotNull(parsed)
        assertTrue(parsed!!.ok)
        assertEquals(32.06, parsed.latitude!!, 1e-6)
        assertEquals(118.80, parsed.longitude!!, 1e-6)
        assertEquals("南京", parsed.city)
        assertEquals("江苏", parsed.region)
        assertEquals("中国", parsed.country)
        assertEquals("bilibili", parsed.source)
        assertEquals(1796684800000L, parsed.fetchedAtMs)
        assertNull(parsed.error)

        val serialized = parsed.toJson().toString()
        assertFalse(serialized.contains("203.0.113.42"))
        assertFalse(serialized.contains("\"ip\""))
        assertFalse(serialized.contains("\"addr\""))

        val rawNum = """
            {"code":0,"data":{"country":"中国","province":"北京","city":"北京","latitude":39.9042,"longitude":116.4074}}
        """.trimIndent()
        val parsedNum = SolarIpGeoLocator.parseBilibili(rawNum, 100L)
        assertNotNull(parsedNum)
        assertEquals(39.90, parsedNum!!.latitude!!, 1e-6)
        assertEquals(116.41, parsedNum.longitude!!, 1e-6)

        // Non-zero code must be rejected
        assertNull(SolarIpGeoLocator.parseBilibili("""{"code":-1,"data":{"latitude":"32.06","longitude":"118.80"}}"""))
    }

    @Test
    fun parseBilibiliHandlesZeroZeroFallbackAndOutOfRangeRejection() {
        // 0,0 with valid domestic city drops coords to null while keeping city/region
        val zeroWithCity = """
            {"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"0","longitude":"0"}}
        """.trimIndent()
        val fallback = SolarIpGeoLocator.parseBilibili(zeroWithCity, 123L)
        assertNotNull(fallback)
        assertTrue(fallback!!.ok)
        assertNull(fallback.latitude)
        assertNull(fallback.longitude)
        assertEquals("南京", fallback.city)
        assertEquals("江苏", fallback.region)
        val json = fallback.toJson()
        assertTrue(json.isNull("latitude"))
        assertTrue(json.isNull("longitude"))
        assertTrue(json.isNull("error"))

        // 0,0 with empty city/region is rejected
        val zeroEmpty = """
            {"code":0,"data":{"country":"中国","province":"","city":"","latitude":0,"longitude":0}}
        """.trimIndent()
        assertNull(SolarIpGeoLocator.parseBilibili(zeroEmpty))

        // Out-of-range coordinates must be rejected
        assertNull(
            SolarIpGeoLocator.parseBilibili(
                """{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"91.5","longitude":"118.8"}}"""
            )
        )
        assertNull(
            SolarIpGeoLocator.parseBilibili(
                """{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"32.0","longitude":"-180.5"}}"""
            )
        )
        assertNull(
            SolarIpGeoLocator.parseBilibili(
                """{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"not-a-num","longitude":"118.8"}}"""
            )
        )
    }

    @Test
    fun parseIp9HandlesSuccessZeroZeroAndErrors() {
        val raw = """
            {"ret":200,"data":{"ip":"198.51.100.7","country":"中国","prov":"浙江","city":"杭州","lat":"30.27415","lng":"120.15515"}}
        """.trimIndent()
        val parsed = SolarIpGeoLocator.parseIp9(raw, 200L)
        assertNotNull(parsed)
        assertEquals(30.27, parsed!!.latitude!!, 1e-6)
        assertEquals(120.16, parsed.longitude!!, 1e-6)
        assertEquals("杭州", parsed.city)
        assertEquals("浙江", parsed.region)
        assertEquals("中国", parsed.country)
        assertEquals("ip9", parsed.source)
        assertFalse(parsed.toJson().toString().contains("198.51.100.7"))

        assertNull(SolarIpGeoLocator.parseIp9("""{"ret":500,"data":{"lat":"30.27","lng":"120.16"}}"""))
        assertNull(SolarIpGeoLocator.parseIp9("""{"ret":200,"data":{"lat":"-95.0","lng":"120.16","city":"杭州"}}"""))
    }

    @Test
    fun parseTencentAndPconlineWithGb18030Decoding() {
        val tencentRaw = """{"ret":0,"ip":"192.0.2.88","country":"中国","province":"江苏省","city":"南京市"}"""
        val tencent = SolarIpGeoLocator.parseTencent(tencentRaw, 300L)
        assertNotNull(tencent)
        assertTrue(tencent!!.ok)
        assertNull(tencent.latitude)
        assertNull(tencent.longitude)
        assertEquals("南京市", tencent.city)
        assertEquals("江苏省", tencent.region)
        assertEquals("中国", tencent.country)
        assertEquals("tencent", tencent.source)
        assertFalse(tencent.toJson().toString().contains("192.0.2.88"))

        // Overseas country without coordinates should fall through to coordinate-bearing overseas sources
        assertNull(
            SolarIpGeoLocator.parseTencent("""{"ret":0,"country":"日本","province":"东京","city":"东京"}""")
        )
        assertNull(SolarIpGeoLocator.parseTencent("""{"ret":1,"country":"中国","province":"江苏","city":"南京"}"""))

        // pconline GB18030 decoding
        val gb18030Bytes = """{"ip":"192.0.2.99","pro":"江苏省","city":"南京市","err":""}"""
            .toByteArray(Charset.forName("GB18030"))
        val decoded = SolarIpGeoLocator.decodeGb18030(gb18030Bytes)
        val pconline = SolarIpGeoLocator.parsePconline(decoded, 400L)
        assertNotNull(pconline)
        assertTrue(pconline!!.ok)
        assertNull(pconline.latitude)
        assertNull(pconline.longitude)
        assertEquals("南京市", pconline.city)
        assertEquals("江苏省", pconline.region)
        assertEquals("pconline", pconline.source)
        assertFalse(pconline.toJson().toString().contains("192.0.2.99"))

        // Empty city and pro must be rejected
        assertNull(SolarIpGeoLocator.parsePconline("""{"pro":"","city":"","err":"noprovince"}"""))
    }

    @Test
    fun parseIpwhoAndGeojsRequireValidCoordinatesAndRejectMalformed() {
        val ipwhoRaw = """
            {"ip":"198.51.100.55","success":true,"country":"Japan","region":"Tokyo","city":"Tokyo","latitude":35.6762,"longitude":139.6503}
        """.trimIndent()
        val ipwho = SolarIpGeoLocator.parseIpwho(ipwhoRaw, 500L)
        assertNotNull(ipwho)
        assertEquals(35.68, ipwho!!.latitude!!, 1e-6)
        assertEquals(139.65, ipwho.longitude!!, 1e-6)
        assertEquals("Tokyo", ipwho.city)
        assertEquals("ipwho", ipwho.source)
        assertFalse(ipwho.toJson().toString().contains("198.51.100.55"))

        assertNull(SolarIpGeoLocator.parseIpwho("""{"success":false,"latitude":35.68,"longitude":139.65}"""))
        assertNull(SolarIpGeoLocator.parseIpwho("""{"success":true,"latitude":0,"longitude":0,"city":"Nowhere"}"""))
        assertNull(SolarIpGeoLocator.parseIpwho("""{"success":true,"latitude":120.0,"longitude":10.0}"""))

        val geojsRaw = """
            {"ip":"2001:db8::1","country":"United Kingdom","region":"England","city":"London","latitude":"51.5074","longitude":"0.0"}
        """.trimIndent()
        val geojs = SolarIpGeoLocator.parseGeojs(geojsRaw, 600L)
        assertNotNull(geojs)
        assertEquals(51.51, geojs!!.latitude!!, 1e-6)
        assertEquals(0.0, geojs.longitude!!, 1e-6)
        assertEquals("London", geojs.city)
        assertEquals("geojs", geojs.source)
        assertFalse(geojs.toJson().toString().contains("2001:db8::1"))

        // Malformed JSON never throws
        assertNull(SolarIpGeoLocator.parseBilibili("not json at all"))
        assertNull(SolarIpGeoLocator.parseIp9("{broken"))
        assertNull(SolarIpGeoLocator.parseTencent("[]"))
        assertNull(SolarIpGeoLocator.parsePconline(""))
        assertNull(SolarIpGeoLocator.parseIpwho("<html>502</html>"))
        assertNull(SolarIpGeoLocator.parseGeojs("""{"latitude":"0","longitude":"0"}"""))
    }

    @Test
    fun placeTextSanitizerStripsPlaceholdersAndLeakedIpStrings() {
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("203.0.113.10"))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("2001:db8::42"))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("null"))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("未知"))
        assertEquals("南京", SolarIpGeoLocator.cleanPlaceText("  南京\n "))
    }

    @Test
    fun probeChainPrefersDomesticSourcesAndNeverFallsBackToOverseasWhenDomesticHits() {
        val visited = mutableListOf<String>()
        val result = SolarIpGeoLocator.fetchLocationWith { url, _ ->
            visited.add(url)
            when {
                url.contains("bilibili") -> """{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"0","longitude":"0"}}"""
                url.contains("ip9") -> null
                url.contains("ipwho") -> """{"success":true,"country":"Singapore","region":"Central","city":"Singapore","latitude":1.35,"longitude":103.82}"""
                else -> null
            }
        }
        assertTrue(result.ok)
        assertEquals("bilibili", result.source)
        assertEquals("南京", result.city)
        assertNull(result.latitude)
        assertFalse(visited.any { it.contains("ipwho") || it.contains("geojs") })

        // When all 4 domestic sources fail, overseas fallback succeeds
        val overseasVisited = mutableListOf<String>()
        val overseasResult = SolarIpGeoLocator.fetchLocationWith { url, _ ->
            overseasVisited.add(url)
            if (url.contains("geojs")) {
                """{"country":"Japan","region":"Tokyo","city":"Tokyo","latitude":"35.681","longitude":"139.767"}"""
            } else {
                null
            }
        }
        assertTrue(overseasResult.ok)
        assertEquals("geojs", overseasResult.source)
        assertEquals(35.68, overseasResult.latitude!!, 1e-6)
        assertEquals(139.77, overseasResult.longitude!!, 1e-6)
        assertEquals(6, overseasVisited.size)

        // When all 6 sources fail, structured failure JSON matches contract
        val failed = SolarIpGeoLocator.fetchLocationWith { _, _ -> null }
        assertFalse(failed.ok)
        val failJson = failed.toJson()
        assertFalse(failJson.getBoolean("ok"))
        assertTrue(failJson.isNull("latitude"))
        assertTrue(failJson.isNull("longitude"))
        assertEquals("", failJson.getString("city"))
        assertEquals("", failJson.getString("region"))
        assertEquals("", failJson.getString("country"))
        assertEquals("", failJson.getString("source"))
        assertTrue(failJson.getLong("fetched_at_ms") > 0L)
        assertTrue(failJson.getString("error").isNotBlank())
    }

    @Test
    fun asyncProbeCoalescesConcurrentCallsAndAlwaysDeliversCallbacks() {
        val fetchCount = AtomicInteger(0)
        val gate = CountDownLatch(1)
        val delivered = CountDownLatch(2)
        val receivedIds = mutableListOf<String>()
        val lock = Any()

        val fakeResult = SolarIpGeoLocator.SolarGeoResult.success(
            latitude = 32.06,
            longitude = 118.80,
            city = "南京",
            region = "江苏",
            country = "中国",
            source = "bilibili",
            fetchedAtMs = 1796684800000L,
        )

        val fetcher: () -> SolarIpGeoLocator.SolarGeoResult = {
            fetchCount.incrementAndGet()
            gate.await(2, TimeUnit.SECONDS)
            fakeResult
        }

        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith("req-1", fetcher) { id, res ->
                synchronized(lock) { receivedIds.add("$id:${res.ok}:${res.city}") }
                delivered.countDown()
            }
        )
        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith("req-2", fetcher) { id, res ->
                synchronized(lock) { receivedIds.add("$id:${res.ok}:${res.city}") }
                delivered.countDown()
            }
        )
        gate.countDown()

        assertTrue(delivered.await(3, TimeUnit.SECONDS))
        assertEquals(1, fetchCount.get())
        assertEquals(setOf("req-1:true:南京", "req-2:true:南京"), receivedIds.toSet())

        // Verify exceptions inside fetcher still deliver failure JSON instead of hanging
        val errDelivered = CountDownLatch(1)
        var errPayload: JSONObject? = null
        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith("req-err", { throw IllegalStateException("boom") }) { _, res ->
                errPayload = res.toJson()
                errDelivered.countDown()
            }
        )
        assertTrue(errDelivered.await(3, TimeUnit.SECONDS))
        assertNotNull(errPayload)
        assertFalse(errPayload!!.getBoolean("ok"))
        assertTrue(errPayload!!.getString("error").isNotBlank())
    }

    @Test
    fun asyncProbeReturnFalseNeverInvokesCallerCallbackOnOverflowOrExecutorRejection() {
        // 1. Executor rejection must return false, never call current caller's onResult, and reset inFlight
        val rejectCalls = AtomicInteger(0)
        val rejectingExecutor = Executor { throw RejectedExecutionException("pool closed") }
        val startedRejected = SolarIpGeoLocator.fetchLocationAsyncWith(
            requestId = "req-rejected",
            fetcher = { SolarIpGeoLocator.SolarGeoResult.failure() },
            executor = rejectingExecutor,
        ) { _, _ ->
            rejectCalls.incrementAndGet()
        }
        assertFalse(startedRejected)
        assertEquals(0, rejectCalls.get())

        // Verify inFlight was cleanly reset after rejection so subsequent valid request succeeds
        val afterRejectLatch = CountDownLatch(1)
        var afterRejectOk = false
        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith(
                requestId = "req-after-reject",
                fetcher = {
                    SolarIpGeoLocator.SolarGeoResult.success(
                        latitude = 32.06,
                        longitude = 118.80,
                        city = "南京",
                        region = "江苏",
                        country = "中国",
                        source = "bilibili",
                    )
                },
            ) { _, res ->
                afterRejectOk = res.ok
                afterRejectLatch.countDown()
            }
        )
        assertTrue(afterRejectLatch.await(3, TimeUnit.SECONDS))
        assertTrue(afterRejectOk)

        // 2. Queue overflow must return false and NEVER invoke the overflowed caller's onResult
        val holdGate = CountDownLatch(1)
        val queuedDelivered = CountDownLatch(SolarIpGeoLocator.MAX_PENDING_CALLBACKS)
        val overflowCallbackCount = AtomicInteger(0)
        val blockingFetcher: () -> SolarIpGeoLocator.SolarGeoResult = {
            holdGate.await(3, TimeUnit.SECONDS)
            SolarIpGeoLocator.SolarGeoResult.success(
                latitude = 31.23,
                longitude = 121.47,
                city = "上海",
                region = "上海",
                country = "中国",
                source = "bilibili",
            )
        }
        for (i in 1..SolarIpGeoLocator.MAX_PENDING_CALLBACKS) {
            assertTrue(
                SolarIpGeoLocator.fetchLocationAsyncWith("req-q-$i", blockingFetcher) { _, _ ->
                    queuedDelivered.countDown()
                }
            )
        }
        val overflowAccepted = SolarIpGeoLocator.fetchLocationAsyncWith("req-overflow", blockingFetcher) { _, _ ->
            overflowCallbackCount.incrementAndGet()
        }
        assertFalse(overflowAccepted)
        assertEquals(0, overflowCallbackCount.get())

        holdGate.countDown()
        assertTrue(queuedDelivered.await(3, TimeUnit.SECONDS))
        assertEquals(0, overflowCallbackCount.get())

        // 3. AssertionError (Error subclass) inside fetcher must reset inFlight and deliver failure instead of deadlocking
        val errorLatch = CountDownLatch(1)
        var errorDeliveredOk = true
        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith("req-error", { throw AssertionError("simulated fatal") }) { _, res ->
                errorDeliveredOk = res.ok
                errorLatch.countDown()
            }
        )
        assertTrue(errorLatch.await(3, TimeUnit.SECONDS))
        assertFalse(errorDeliveredOk)

        // Immediately verify next request is NOT stuck behind deadlocked inFlight
        val recoveryLatch = CountDownLatch(1)
        var recoveryCity = ""
        assertTrue(
            SolarIpGeoLocator.fetchLocationAsyncWith(
                requestId = "req-recovery",
                fetcher = {
                    SolarIpGeoLocator.SolarGeoResult.success(
                        latitude = 30.27,
                        longitude = 120.16,
                        city = "杭州",
                        region = "浙江",
                        country = "中国",
                        source = "ip9",
                    )
                },
            ) { _, res ->
                recoveryCity = res.city
                recoveryLatch.countDown()
            }
        )
        assertTrue(recoveryLatch.await(3, TimeUnit.SECONDS))
        assertEquals("杭州", recoveryCity)
    }

    @Test
    fun probeChainRespectsTotalDeadlineBudgetAndConvergesEarlyWithOrWithoutDomesticFallback() {
        // Case 1: Exhausting total budget stops probing remaining tiers (< 400ms left) and returns timeout error
        val clock = AtomicLong(10_000L)
        val visited = mutableListOf<String>()
        val remainingRecorded = mutableListOf<Long>()
        val timedOut = SolarIpGeoLocator.fetchLocationWithBudget(
            totalBudgetMs = 8500L,
            nowMsProvider = { clock.get() },
        ) { url, _, remainingMs ->
            visited.add(url)
            remainingRecorded.add(remainingMs)
            // Each tier consumes 2800ms -> after 3 tiers elapsed = 8400ms, remaining = 100ms < 400ms
            clock.addAndGet(2800L)
            null
        }
        assertFalse(timedOut.ok)
        assertEquals(3, visited.size)
        assertEquals(listOf(8500L, 5700L, 2900L), remainingRecorded)
        assertTrue(timedOut.error.orEmpty().contains("超时"))

        // Case 2: Tier 1 yields domestic city fallback (no coords) and consumes 8200ms -> remaining 300ms < 400ms
        // must immediately return that domestic city fallback without trying Tier 2
        val clock2 = AtomicLong(20_000L)
        val visited2 = mutableListOf<String>()
        val earlyDomestic = SolarIpGeoLocator.fetchLocationWithBudget(
            totalBudgetMs = 8500L,
            nowMsProvider = { clock2.get() },
        ) { url, _, _ ->
            visited2.add(url)
            clock2.addAndGet(8200L)
            """{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"0","longitude":"0"}}"""
        }
        assertTrue(earlyDomestic.ok)
        assertEquals("bilibili", earlyDomestic.source)
        assertEquals("南京", earlyDomestic.city)
        assertEquals(1, visited2.size)
    }

    @Test
    fun bomWithWhitespaceHardenedIpSanitizerEmptyCountryBoundaryAndPconlineUtf8Header() {
        // [P2-1] Leading UTF-8 BOM followed by whitespace must still parse cleanly
        val bomWithSpace = "\uFEFF  {\"code\":0,\"data\":{\"country\":\"中国\",\"province\":\"江苏\",\"city\":\"南京\",\"latitude\":\"32.06\",\"longitude\":\"118.80\"}}"
        val parsedBom = SolarIpGeoLocator.parseBilibili(bomWithSpace, 700L)
        assertNotNull(parsedBom)
        assertTrue(parsedBom!!.ok)
        assertEquals("南京", parsedBom.city)
        assertEquals(32.06, parsedBom.latitude!!, 1e-6)

        // [P2-2] Hardened IP redaction catches trailing-dot IPv4 and prefixed/key-value IPv6
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("1.2.3.4."))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText(".203.0.113.42."))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("ip=2001:db8::1"))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("地址：2001:db8::1"))
        assertEquals("", SolarIpGeoLocator.cleanPlaceText("addr:2001:db8::1"))
        assertEquals("St. Louis", SolarIpGeoLocator.cleanPlaceText("St. Louis"))
        assertEquals("南京市", SolarIpGeoLocator.cleanPlaceText("南京市"))

        // [P2-3] Empty country on non-pconline sources without coordinates must NOT hijack overseas fallback
        assertNull(
            SolarIpGeoLocator.parseBilibili(
                """{"code":0,"data":{"country":"","province":"东京都","city":"东京","latitude":"0","longitude":"0"}}"""
            )
        )
        assertNull(
            SolarIpGeoLocator.parseIp9(
                """{"ret":200,"data":{"country":"","prov":"东京都","city":"东京","lat":"0","lng":"0"}}"""
            )
        )
        assertNull(
            SolarIpGeoLocator.parseTencent(
                """{"ret":0,"country":"","province":"东京都","city":"东京"}"""
            )
        )
        // Explicit domestic source pconline still allows empty country
        val pconlineOk = SolarIpGeoLocator.parsePconline("""{"pro":"广东省","city":"深圳市","err":""}""", 800L)
        assertNotNull(pconlineOk)
        assertEquals("深圳市", pconlineOk!!.city)

        // End-to-end chain: bilibili/ip9/tencent with empty country & CJK city do NOT truncate overseas ipwho
        val chainRes = SolarIpGeoLocator.fetchLocationWith { url, _ ->
            when {
                url.contains("bilibili") -> """{"code":0,"data":{"country":"","province":"东京都","city":"东京","latitude":"0","longitude":"0"}}"""
                url.contains("ip9") -> """{"ret":200,"data":{"country":"","prov":"东京都","city":"东京","lat":"0","lng":"0"}}"""
                url.contains("inews.qq.com") -> """{"ret":0,"country":"","province":"东京都","city":"东京"}"""
                url.contains("pconline") -> """{"pro":"","city":"","err":"noprovince"}"""
                url.contains("ipwho") -> """{"success":true,"country":"Japan","region":"Tokyo","city":"Tokyo","latitude":35.68,"longitude":139.77}"""
                else -> null
            }
        }
        assertTrue(chainRes.ok)
        assertEquals("ipwho", chainRes.source)
        assertEquals("Tokyo", chainRes.city)

        // [P2-4] pconline respects explicit UTF-8 Content-Type header while defaulting to GB18030
        assertEquals(Charsets.UTF_8, SolarIpGeoLocator.resolvePconlineCharset(Charsets.UTF_8))
        assertEquals(Charset.forName("GB18030"), SolarIpGeoLocator.resolvePconlineCharset(null))
        assertEquals(Charset.forName("GB18030"), SolarIpGeoLocator.resolvePconlineCharset(Charset.forName("GBK")))

        val utf8Bytes = """{"pro":"上海市","city":"上海市","err":""}""".toByteArray(Charsets.UTF_8)
        val decodedUtf8 = SolarIpGeoLocator.decodePconlineBytes(utf8Bytes, Charsets.UTF_8)
        val parsedUtf8 = SolarIpGeoLocator.parsePconline(decodedUtf8, 900L)
        assertNotNull(parsedUtf8)
        assertEquals("上海市", parsedUtf8!!.city)
    }

    @Test
    fun requestIdAllowlistRejectsNullBlankOversizedAndDisallowedCharacters() {
        assertNull(SolarIpGeoLocator.normalizeValidRequestId(null))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId(""))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("   \t\n "))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("a".repeat(129)))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("req 1"))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("req\"inject"))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("req;alert(1)"))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("req/path"))
        assertNull(SolarIpGeoLocator.normalizeValidRequestId("req_中文"))

        assertEquals("ipgeo_1796684800000_1", SolarIpGeoLocator.normalizeValidRequestId("  ipgeo_1796684800000_1  "))
        assertEquals("req:01.a-Z_9", SolarIpGeoLocator.normalizeValidRequestId("req:01.a-Z_9"))
        assertEquals("a".repeat(128), SolarIpGeoLocator.normalizeValidRequestId("a".repeat(128)))
    }
}
