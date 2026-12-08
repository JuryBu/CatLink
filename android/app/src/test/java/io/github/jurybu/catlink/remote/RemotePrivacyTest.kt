package io.github.jurybu.catlink.remote

import com.limelight.nvstream.http.NvApp
import io.github.jurybu.catlink.CatLinkRelayCrypto
import io.github.jurybu.catlink.CloudRelay5gTransport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemotePrivacyTest {

    @Test
    fun privacyModeFromWireHandlesCanonicalCaseInsensitiveAndFallbackValues() {
        assertEquals(
            RemoteSessionConfig.PrivacyMode.NONE,
            RemoteSessionConfig.PrivacyMode.fromWire(null),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.NONE,
            RemoteSessionConfig.PrivacyMode.fromWire(""),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.NONE,
            RemoteSessionConfig.PrivacyMode.fromWire("unknown_mode"),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.NONE,
            RemoteSessionConfig.PrivacyMode.fromWire("none"),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
            RemoteSessionConfig.PrivacyMode.fromWire("virtual_exclusive"),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
            RemoteSessionConfig.PrivacyMode.fromWire(" VIRTUAL_EXCLUSIVE "),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN,
            RemoteSessionConfig.PrivacyMode.fromWire("capture_exempt_curtain"),
        )
        assertEquals(
            RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN,
            RemoteSessionConfig.PrivacyMode.fromWire("  Capture_Exempt_Curtain  "),
        )

        assertEquals("关闭", RemoteSessionConfig.PrivacyMode.NONE.label)
        assertEquals("硬件真熄屏", RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE.label)
        assertEquals("纯黑幕布", RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN.label)
        assertEquals("云阵列 443 加密中继", RemoteSessionConfig.TransportKind.RELAY_443.label)
    }

    @Test
    fun launchSpecRoundTripsPrivacyFieldsAndRemainsBackwardsCompatible() {
        val defaultSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_pc_01",
            deviceName = "开发主机",
            hostAddress = "198.51.100.20",
        )
        assertFalse(defaultSpec.privacySupported)
        assertFalse(defaultSpec.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.NONE, defaultSpec.privacyMode)

        // Round-trip active curtain mode
        val curtainSpec = defaultSpec.copy(
            privacySupported = true,
            privacyActive = true,
            privacyMode = RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN,
        )
        val curtainJson = curtainSpec.toJson()
        assertTrue(curtainJson.getBoolean("privacy_supported"))
        assertTrue(curtainJson.getBoolean("privacy_active"))
        assertEquals("capture_exempt_curtain", curtainJson.getString("privacy_mode"))

        val parsedCurtain = RemoteSessionConfig.parseLaunchSpec(curtainJson.toString())
        assertNotNull(parsedCurtain)
        assertTrue(parsedCurtain!!.privacySupported)
        assertTrue(parsedCurtain.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN, parsedCurtain.privacyMode)

        // Round-trip virtual exclusive mode
        val exclusiveSpec = defaultSpec.copy(
            privacySupported = true,
            privacyActive = true,
            privacyMode = RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
        )
        val parsedExclusive = RemoteSessionConfig.parseLaunchSpec(exclusiveSpec.toJson().toString())
        assertNotNull(parsedExclusive)
        assertTrue(parsedExclusive!!.privacySupported)
        assertTrue(parsedExclusive.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE, parsedExclusive.privacyMode)

        // Legacy payload omitting privacy fields or passing null privacy_mode defaults cleanly
        val legacyParsed = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.20","device_id":"dev_pc_01","privacy_mode":null}"""
        )
        assertNotNull(legacyParsed)
        assertFalse(legacyParsed!!.privacySupported)
        assertFalse(legacyParsed.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.NONE, legacyParsed.privacyMode)
    }

    @Test
    fun buildPrivacyTogglePayloadValidatesDeviceIdAndFormatsOptionalMode() {
        assertNull(RemoteClipboardBridge.buildPrivacyTogglePayload(null, true, "capture_exempt_curtain"))
        assertNull(RemoteClipboardBridge.buildPrivacyTogglePayload("", true, "capture_exempt_curtain"))
        assertNull(RemoteClipboardBridge.buildPrivacyTogglePayload("   ", true, "capture_exempt_curtain"))
        assertNull(RemoteClipboardBridge.buildPrivacyTogglePayload("dev_local", true, "capture_exempt_curtain"))
        assertNull(RemoteClipboardBridge.buildPrivacyTogglePayload("DEV_LOCAL", false, "none"))

        val enableCurtain = RemoteClipboardBridge.buildPrivacyTogglePayload(
            deviceId = " host_win_01 ",
            enabled = true,
            mode = "capture_exempt_curtain",
        )
        assertNotNull(enableCurtain)
        val enableCurtainObj = JSONObject(enableCurtain!!)
        assertEquals("host_win_01", enableCurtainObj.getString("device_id"))
        assertTrue(enableCurtainObj.getBoolean("enabled"))
        assertEquals("capture_exempt_curtain", enableCurtainObj.getString("mode"))

        val enableExclusive = RemoteClipboardBridge.buildPrivacyTogglePayload(
            deviceId = "host_win_01",
            enabled = true,
            mode = "virtual_exclusive",
        )
        assertNotNull(enableExclusive)
        val enableExclusiveObj = JSONObject(enableExclusive!!)
        assertEquals("virtual_exclusive", enableExclusiveObj.getString("mode"))

        // Disabling with mode="none" or null omits mode key cleanly
        val disableWithNone = RemoteClipboardBridge.buildPrivacyTogglePayload(
            deviceId = "host_win_01",
            enabled = false,
            mode = "none",
        )
        assertNotNull(disableWithNone)
        val disableWithNoneObj = JSONObject(disableWithNone!!)
        assertEquals("host_win_01", disableWithNoneObj.getString("device_id"))
        assertFalse(disableWithNoneObj.getBoolean("enabled"))
        assertFalse(disableWithNoneObj.has("mode"))

        val disableWithNull = RemoteClipboardBridge.buildPrivacyTogglePayload(
            deviceId = "host_win_01",
            enabled = false,
            mode = null,
        )
        assertNotNull(disableWithNull)
        val disableWithNullObj = JSONObject(disableWithNull!!)
        assertFalse(disableWithNullObj.getBoolean("enabled"))
        assertFalse(disableWithNullObj.has("mode"))
    }

    @Test
    fun parsePrivacyToggleResponseHandlesSuccessUnsupportedErrorsAndFlatEnvelopes() {
        // 1. Standard nested 200 success with warning
        val nestedOk = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"ok":true,"data":{"privacy_active":true,"privacy_mode":"capture_exempt_curtain","privacy_warning":"部分窗口可能无法完全遮罩"}}""",
        )
        assertTrue(nestedOk.ok)
        assertTrue(nestedOk.supported)
        assertTrue(nestedOk.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN, nestedOk.privacyMode)
        assertEquals("部分窗口可能无法完全遮罩", nestedOk.warning)
        assertNull(nestedOk.errorMessage)

        // 2. Flat 200 success
        val flatOk = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"privacy_active":true,"privacy_mode":"virtual_exclusive"}""",
        )
        assertTrue(flatOk.ok)
        assertTrue(flatOk.supported)
        assertTrue(flatOk.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE, flatOk.privacyMode)
        assertNull(flatOk.warning)

        // 3. Disabling normalizes privacyMode to NONE even if a stale mode string is present
        val disabledOk = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"ok":true,"data":{"privacy_active":false,"privacy_mode":"capture_exempt_curtain"}}""",
        )
        assertTrue(disabledOk.ok)
        assertTrue(disabledOk.supported)
        assertFalse(disabledOk.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.NONE, disabledOk.privacyMode)

        // 4. 404 / 405 / 501 mark supported=false
        for (code in listOf(404, 405, 501)) {
            val unsupported = RemoteClipboardBridge.parsePrivacyToggleResponse(code, """{"ok":false,"error":"not found"}""")
            assertFalse("HTTP $code should not be ok", unsupported.ok)
            assertFalse("HTTP $code must report supported=false", unsupported.supported)
            assertFalse(unsupported.privacyActive)
            assertEquals(RemoteSessionConfig.PrivacyMode.NONE, unsupported.privacyMode)
            assertNotNull(unsupported.errorMessage)
        }

        // 5. Explicit supported=false in JSON envelope
        val explicitUnsupported = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"ok":true,"data":{"supported":false,"error_message":"当前主机未安装隐私模块"}}""",
        )
        assertFalse(explicitUnsupported.ok)
        assertFalse(explicitUnsupported.supported)
        assertEquals("当前主机未安装隐私模块", explicitUnsupported.errorMessage)

        // 6. 500 server error keeps supported=true and extracts error_message
        val serverErr = RemoteClipboardBridge.parsePrivacyToggleResponse(
            500,
            """{"ok":false,"error_message":"切换虚拟屏失败"}""",
        )
        assertFalse(serverErr.ok)
        assertTrue(serverErr.supported)
        assertFalse(serverErr.privacyActive)
        assertEquals("切换虚拟屏失败", serverErr.errorMessage)

        // 7. Malformed / blank JSON handled safely without throwing
        val malformed = RemoteClipboardBridge.parsePrivacyToggleResponse(502, "<html>bad gateway</html>")
        assertFalse(malformed.ok)
        assertTrue(malformed.supported)
        assertNotNull(malformed.errorMessage)

        val empty200 = RemoteClipboardBridge.parsePrivacyToggleResponse(200, "")
        assertFalse(empty200.ok)
        assertTrue(empty200.supported)
    }

    @Test
    fun parsePrivacyStateEventHandlesActiveLostAndUnrelatedEvents() {
        // 1. Active curtain event
        val activeEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","data":{"device_id":"dev_pc_01","privacy_active":true,"privacy_mode":"capture_exempt_curtain","privacy_lost":false}}"""
        )
        assertNotNull(activeEv)
        assertEquals("dev_pc_01", activeEv!!.deviceId)
        assertTrue(activeEv.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN, activeEv.privacyMode)
        assertFalse(activeEv.privacyLost)
        assertNull(activeEv.warning)
        assertNull(activeEv.reason)

        // 2. Physical display unexpectedly woke up -> privacy_lost=true with warning & reason
        val lostEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","data":{"device_id":"dev_pc_01","privacy_active":false,"privacy_mode":"none","privacy_lost":true,"reason":"uac_or_display_reset","warning":"目标电脑物理屏已意外复亮，请注意隐私！"}}"""
        )
        assertNotNull(lostEv)
        assertEquals("dev_pc_01", lostEv!!.deviceId)
        assertFalse(lostEv.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.NONE, lostEv.privacyMode)
        assertTrue(lostEv.privacyLost)
        assertEquals("uac_or_display_reset", lostEv.reason)
        assertEquals("目标电脑物理屏已意外复亮，请注意隐私！", lostEv.warning)

        // 3. Flat event payload with privacy_warning alias
        val flatEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","device_id":"dev_pc_02","privacy_active":true,"privacy_mode":"virtual_exclusive","privacy_warning":"仅主屏熄屏"}"""
        )
        assertNotNull(flatEv)
        assertEquals("dev_pc_02", flatEv!!.deviceId)
        assertTrue(flatEv.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE, flatEv.privacyMode)
        assertEquals("仅主屏熄屏", flatEv.warning)

        // 4. Unrelated events and invalid payloads are filtered cleanly
        assertNull(RemoteClipboardBridge.parsePrivacyStateEvent(""))
        assertNull(RemoteClipboardBridge.parsePrivacyStateEvent("not-json"))
        assertNull(
            RemoteClipboardBridge.parsePrivacyStateEvent(
                """{"type":"remote_clipboard","data":{"text":"hello"}}"""
            )
        )
        assertNull(
            RemoteClipboardBridge.parsePrivacyStateEvent(
                """{"data":{"privacy_active":true}}"""
            )
        )
    }

    @Test
    fun launchSpecRoundTripsRecommendedAppNameAndGuardsJsonNull() {
        val defaultSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_pc_01",
            deviceName = "开发主机",
            hostAddress = "198.51.100.20",
        )
        assertEquals("", defaultSpec.recommendedAppName)

        val withApp = defaultSpec.copy(
            privacySupported = true,
            privacyActive = true,
            privacyMode = RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
            recommendedAppName = "Virtual Desktop (20:9)",
        )
        val json = withApp.toJson()
        assertEquals("Virtual Desktop (20:9)", json.getString("recommended_app_name"))

        val parsed = RemoteSessionConfig.parseLaunchSpec(json.toString())
        assertNotNull(parsed)
        assertEquals("Virtual Desktop (20:9)", parsed!!.recommendedAppName)

        // Explicit JSON null must decode to "" rather than literal "null"
        val nullAppParsed = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.20","device_id":"dev_pc_01","recommended_app_name":null}"""
        )
        assertNotNull(nullAppParsed)
        assertEquals("", nullAppParsed!!.recommendedAppName)

        // Missing field defaults to ""
        val omittedParsed = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.20","device_id":"dev_pc_01"}"""
        )
        assertNotNull(omittedParsed)
        assertEquals("", omittedParsed!!.recommendedAppName)
    }

    @Test
    fun selectTargetAppHonorsRecommendedAppNameAndVirtualExclusivePrivacyMode() {
        val apps = listOf(
            NvApp("Desktop", 1, false),
            NvApp("Virtual Desktop (20:9)", 2, false),
            NvApp("Custom Virtual Monitor", 3, false),
        )
        val baseSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_pc_01",
            deviceName = "开发主机",
            hostAddress = "198.51.100.20",
            displayMode = RemoteSessionConfig.DisplayMode.PRIMARY,
        )

        // 1. Exact case-insensitive match on recommendedAppName wins first
        val exactMatch = RemoteMoonlightEngine.resolveTargetApp(
            apps,
            baseSpec.copy(recommendedAppName = "  custom virtual monitor  "),
        )
        assertEquals("Custom Virtual Monitor", exactMatch.appName)

        // 2. Partial contains match on recommendedAppName works as fallback
        val containsMatch = RemoteMoonlightEngine.resolveTargetApp(
            apps,
            baseSpec.copy(recommendedAppName = "20:9"),
        )
        assertEquals("Virtual Desktop (20:9)", containsMatch.appName)

        // 3. PRIMARY display + VIRTUAL_EXCLUSIVE privacy MUST pick virtual display app (never Desktop)
        val virtualExclusivePrimary = RemoteMoonlightEngine.resolveTargetApp(
            apps,
            baseSpec.copy(
                displayMode = RemoteSessionConfig.DisplayMode.PRIMARY,
                privacyActive = true,
                privacyMode = RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
                recommendedAppName = "",
            ),
        )
        assertEquals("Virtual Desktop (20:9)", virtualExclusivePrimary.appName)

        // 4. PRIMARY display + CAPTURE_EXEMPT_CURTAIN stays on Desktop
        val curtainPrimary = RemoteMoonlightEngine.resolveTargetApp(
            apps,
            baseSpec.copy(
                displayMode = RemoteSessionConfig.DisplayMode.PRIMARY,
                privacyActive = true,
                privacyMode = RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN,
                recommendedAppName = "",
            ),
        )
        assertEquals("Desktop", curtainPrimary.appName)
    }

    @Test
    fun preparePrivacyHelpersPreserveActivePrivacyAndSyncPrepareResponseFields() {
        val baseSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_pc_01",
            deviceName = "开发主机",
            hostAddress = "198.51.100.20",
        )
        assertNull(RemoteClipboardBridge.resolvePreparePrivacyModeWire(baseSpec))
        assertEquals(
            "virtual_exclusive",
            RemoteClipboardBridge.resolvePreparePrivacyModeWire(
                baseSpec.copy(
                    privacyActive = true,
                    privacyMode = RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
                )
            ),
        )
        assertEquals(
            "capture_exempt_curtain",
            RemoteClipboardBridge.resolvePreparePrivacyModeWire(
                baseSpec.copy(
                    privacyActive = true,
                    privacyMode = RemoteSessionConfig.PrivacyMode.NONE,
                )
            ),
        )
        assertEquals(
            "virtual_exclusive",
            RemoteClipboardBridge.resolvePreparePrivacyModeWire(
                baseSpec.copy(
                    privacyActive = false,
                    privacyMode = RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE,
                )
            ),
        )

        val updated = RemoteClipboardBridge.applyPreparePrivacyFields(
            baseSpec,
            JSONObject(
                """{"privacy_active":true,"privacy_mode":"virtual_exclusive","recommended_app_name":"Virtual Desktop (20:9)"}"""
            ),
        )
        assertTrue(updated.privacySupported)
        assertTrue(updated.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE, updated.privacyMode)
        assertEquals("Virtual Desktop (20:9)", updated.recommendedAppName)

        // JSON null clears recommended_app_name cleanly without producing "null"
        val downgraded = RemoteClipboardBridge.applyPreparePrivacyFields(
            updated,
            JSONObject(
                """{"privacy_active":true,"privacy_mode":"capture_exempt_curtain","recommended_app_name":null}"""
            ),
        )
        assertTrue(downgraded.privacyActive)
        assertEquals(RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN, downgraded.privacyMode)
        assertEquals("", downgraded.recommendedAppName)
    }

    @Test
    fun formatPrivacyWarningTranslatesAllKnownCodesAndPreservesFreeText() {
        val cases = mapOf(
            "physical_display_active" to "物理屏已意外复亮",
            " ESCAPED_BY_HOTKEY " to "逃生热键",
            "watchdog_timeout" to "心跳超时",
            "curtain_exited" to "纯黑幕布进程已退出",
            "curtain_failed" to "未能创建纯黑幕布窗口",
            "sudovda_required" to "SudoVDA",
            "privacy_lost" to "隐私黑屏已失效",
        )
        for ((code, expectedSubstr) in cases) {
            val formatted = RemoteClipboardBridge.formatPrivacyWarning(code)
            assertNotNull("Expected translation for $code", formatted)
            assertTrue(
                "Translation '$formatted' for $code should contain '$expectedSubstr'",
                formatted!!.contains(expectedSubstr),
            )
            assertFalse("Translation should not remain raw code $code", formatted.equals(code.trim(), ignoreCase = true))
        }

        // Custom Chinese warning text is preserved verbatim
        assertEquals(
            "仅主屏熄屏，副屏保持常亮",
            RemoteClipboardBridge.formatPrivacyWarning("  仅主屏熄屏，副屏保持常亮  "),
        )
        // Null/blank with privacyLost=true falls back to default physical display alert
        val fallbackLost = RemoteClipboardBridge.formatPrivacyWarning(null, privacyLost = true)
        assertNotNull(fallbackLost)
        assertTrue(fallbackLost!!.contains("物理屏已意外复亮"))
        assertNull(RemoteClipboardBridge.formatPrivacyWarning("   ", privacyLost = false))
    }

    @Test
    fun parsePrivacyToggleAndStateEventsTranslateReasonCodesWithoutFalseAlarms() {
        // Toggle response with ok=true, privacy_active=false, warning=curtain_failed
        val failedEnable = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"ok":true,"data":{"privacy_active":false,"privacy_mode":"none","privacy_warning":"curtain_failed","reason":"curtain_failed"}}""",
        )
        assertTrue(failedEnable.ok)
        assertFalse(failedEnable.privacyActive)
        assertEquals("curtain_failed", failedEnable.reason)
        assertNotNull(failedEnable.warning)
        assertTrue(failedEnable.warning!!.contains("未能创建纯黑幕布窗口"))

        // Normal toggle response with benign reason="manual_enable" keeps warning=null
        val normalEnable = RemoteClipboardBridge.parsePrivacyToggleResponse(
            200,
            """{"ok":true,"data":{"privacy_active":true,"privacy_mode":"capture_exempt_curtain","reason":"manual_enable"}}""",
        )
        assertTrue(normalEnable.ok)
        assertTrue(normalEnable.privacyActive)
        assertEquals("manual_enable", normalEnable.reason)
        assertNull(normalEnable.warning)

        // Realtime state event carrying only reason="escaped_by_hotkey" + privacy_lost=true translates warning cleanly
        val hotkeyEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","data":{"device_id":"dev_pc_01","privacy_active":false,"privacy_mode":"none","privacy_lost":true,"reason":"escaped_by_hotkey"}}"""
        )
        assertNotNull(hotkeyEv)
        assertTrue(hotkeyEv!!.privacyLost)
        assertEquals("escaped_by_hotkey", hotkeyEv.reason)
        assertNotNull(hotkeyEv.warning)
        assertTrue(hotkeyEv.warning!!.contains("逃生热键"))

        // Realtime state event carrying watchdog_timeout translates accurately
        val watchdogEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","data":{"device_id":"dev_pc_01","privacy_active":false,"privacy_mode":"none","privacy_lost":true,"reason":"watchdog_timeout"}}"""
        )
        assertNotNull(watchdogEv)
        assertEquals("watchdog_timeout", watchdogEv!!.reason)
        assertTrue(watchdogEv.warning!!.contains("心跳超时"))

        // Benign recovery reason (physical_display_dark, privacy_lost=false) emits no alarm warning
        val darkAgainEv = RemoteClipboardBridge.parsePrivacyStateEvent(
            """{"type":"remote_privacy_state","data":{"device_id":"dev_pc_01","privacy_active":true,"privacy_mode":"virtual_exclusive","privacy_lost":false,"reason":"physical_display_dark"}}"""
        )
        assertNotNull(darkAgainEv)
        assertFalse(darkAgainEv!!.privacyLost)
        assertEquals("physical_display_dark", darkAgainEv.reason)
        assertNull(darkAgainEv.warning)
    }

    @Test
    fun cloudRelay5gTransportRoutesAuthenticatedPrivacyStateAndPresenceDiffs() {
        val authToken = "test_auth_token_privacy_stage1"
        val emitted = ArrayList<String>()
        val transport = CloudRelay5gTransport(
            endpoints = emptyList(),
            clusterSecret = "test_cluster_secret_32_bytes_0000",
            authToken = authToken,
            ownerEntity = "P_owner",
            peerId = "P_owner_android",
            onRealtimeEvent = { emitted.add(it) },
            onConnectionState = { _, _ -> },
        )
        try {
            val baseNow = 1_750_000_000_000L

            // 1. Authenticated catlink_remote_privacy_state control frame is dispatched
            val ts1 = baseNow + 1_000L
            val proof1 = CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = "catlink_remote_privacy_state",
                entityId = "dev_pc_5g",
                versionToken = ts1.toString(),
                payloadFields = mapOf(
                    "privacy_active" to false,
                    "privacy_mode" to "none",
                    "privacy_lost" to true,
                    "reason" to "escaped_by_hotkey",
                    "privacy_warning" to "escaped_by_hotkey",
                    "ts" to ts1,
                ),
            )
            val privacyPayload = JSONObject()
                .put("op", "catlink_remote_privacy_state")
                .put(
                    "meta",
                    JSONObject()
                        .put("device_id", "dev_pc_5g")
                        .put("privacy_active", false)
                        .put("privacy_mode", "none")
                        .put("privacy_lost", true)
                        .put("reason", "escaped_by_hotkey")
                        .put("privacy_warning", "escaped_by_hotkey")
                        .put("ts", ts1)
                        .put("sync_proof_v2", proof1),
                )
            assertTrue(
                transport.handleRemotePrivacyStateFrame(
                    fromPeer = "P_dev_catlink_bridge",
                    targetEntity = "P_owner",
                    createdAtMs = ts1,
                    payloadObj = privacyPayload,
                )
            )
            assertEquals(1, emitted.size)
            val parsed1 = RemoteClipboardBridge.parsePrivacyStateEvent(emitted[0])
            assertNotNull(parsed1)
            assertEquals("dev_pc_5g", parsed1!!.deviceId)
            assertTrue(parsed1.privacyLost)
            assertEquals("escaped_by_hotkey", parsed1.reason)
            assertTrue(parsed1.warning!!.contains("逃生热键"))

            // Tampered proof MUST be rejected
            val badPayload = JSONObject(privacyPayload.toString())
            badPayload.getJSONObject("meta").put("sync_proof_v2", "0".repeat(64))
            assertFalse(
                transport.handleRemotePrivacyStateFrame(
                    fromPeer = "P_dev_catlink_bridge",
                    targetEntity = "P_owner",
                    createdAtMs = ts1 + 100L,
                    payloadObj = badPayload,
                )
            )
            assertEquals(1, emitted.size)

            // 2. Fallback catlink_device_presence path: baseline inactive frame does not spam
            fun buildPresenceFrame(
                devId: String,
                active: Boolean,
                mode: String,
                warning: String?,
                tsMs: Long,
            ): JSONObject {
                val presenceBody = JSONObject()
                    .put("device_id", devId)
                    .put("privacy_active", active)
                    .put("privacy_mode", mode)
                    .put("privacy_warning", warning ?: JSONObject.NULL)
                    .put("updated_at_ms", tsMs)
                    .toString()
                val bodySha = CatLinkRelayCrypto.sha256Hex(presenceBody.toByteArray(Charsets.UTF_8))
                val proof = CatLinkRelayCrypto.computeSyncProofV2(
                    authToken = authToken,
                    op = "catlink_device_presence",
                    entityId = devId,
                    versionToken = tsMs.toString(),
                    payloadFields = mapOf("payload_sha256" to bodySha),
                )
                return JSONObject()
                    .put("op", "catlink_device_presence")
                    .put("body", presenceBody)
                    .put(
                        "meta",
                        JSONObject()
                            .put("device_id", devId)
                            .put("updated_at_ms", tsMs)
                            .put("payload_sha256", bodySha)
                            .put("sync_proof_v2", proof),
                    )
            }

            // First inactive presence caches baseline without emitting spurious event
            assertFalse(
                transport.handleDevicePresenceFrame(
                    fromPeer = "P_train_catlink_bridge",
                    targetEntity = "P_owner",
                    payloadObj = buildPresenceFrame("dev_train_01", false, "none", null, baseNow + 2_000L),
                    nowMs = baseNow + 2_100L,
                )
            )
            assertEquals(1, emitted.size)

            // State transition to active virtual_exclusive emits synthesized remote_privacy_state
            assertTrue(
                transport.handleDevicePresenceFrame(
                    fromPeer = "P_train_catlink_bridge",
                    targetEntity = "P_owner",
                    payloadObj = buildPresenceFrame(
                        "dev_train_01",
                        true,
                        "virtual_exclusive",
                        null,
                        baseNow + 3_000L,
                    ),
                    nowMs = baseNow + 3_100L,
                )
            )
            assertEquals(2, emitted.size)
            val parsedActive = RemoteClipboardBridge.parsePrivacyStateEvent(emitted[1])
            assertNotNull(parsedActive)
            assertEquals("dev_train_01", parsedActive!!.deviceId)
            assertTrue(parsedActive.privacyActive)
            assertEquals(RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE, parsedActive.privacyMode)
            assertFalse(parsedActive.privacyLost)
            assertNull(parsedActive.warning)

            // Identical periodic heartbeat MUST NOT re-emit
            assertFalse(
                transport.handleDevicePresenceFrame(
                    fromPeer = "P_train_catlink_bridge",
                    targetEntity = "P_owner",
                    payloadObj = buildPresenceFrame(
                        "dev_train_01",
                        true,
                        "virtual_exclusive",
                        null,
                        baseNow + 4_000L,
                    ),
                    nowMs = baseNow + 4_100L,
                )
            )
            assertEquals(2, emitted.size)

            // New privacy_warning on presence triggers privacy_lost alert event immediately
            assertTrue(
                transport.handleDevicePresenceFrame(
                    fromPeer = "P_train_catlink_bridge",
                    targetEntity = "P_owner",
                    payloadObj = buildPresenceFrame(
                        "dev_train_01",
                        true,
                        "virtual_exclusive",
                        "physical_display_active",
                        baseNow + 5_000L,
                    ),
                    nowMs = baseNow + 5_100L,
                )
            )
            assertEquals(3, emitted.size)
            val parsedAlert = RemoteClipboardBridge.parsePrivacyStateEvent(emitted[2])
            assertNotNull(parsedAlert)
            assertTrue(parsedAlert!!.privacyLost)
            assertEquals("physical_display_active", parsedAlert.reason)
            assertTrue(parsedAlert.warning!!.contains("物理屏已意外复亮"))
        } finally {
            transport.stop()
        }
    }
}
