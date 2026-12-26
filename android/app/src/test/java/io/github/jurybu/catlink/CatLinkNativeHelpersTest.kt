package io.github.jurybu.catlink

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class CatLinkNativeHelpersTest {

    @Test
    fun pairingUriMatcherAcceptsPairAndP2AndRejectsMalformed() {
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pair#eyJ2IjoxfQ"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pair?code=demo"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pair/abc"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pair"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://p2#compact-payload-v2"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("CATLINK://P2#UPPER_CASE"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("  catlink://p2?token=demo  "))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://p2"))

        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri(null))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri(""))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("   "))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://p2evil#abc"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pairing#abc"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://other#abc"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("https://pair#abc"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("javascript:alert(1)"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://p2#line1\nline2"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://pair#null\u0000byte"))
    }

    @Test
    fun soundStyleNormalizationAndChannelMapping() {
        assertTrue(CatLinkNativeHelpers.isValidSoundStyle("classic"))
        assertTrue(CatLinkNativeHelpers.isValidSoundStyle("bubble"))
        assertTrue(CatLinkNativeHelpers.isValidSoundStyle("chime"))
        assertTrue(CatLinkNativeHelpers.isValidSoundStyle("system"))
        assertTrue(CatLinkNativeHelpers.isValidSoundStyle("  BUBBLE  "))

        assertFalse(CatLinkNativeHelpers.isValidSoundStyle(null))
        assertFalse(CatLinkNativeHelpers.isValidSoundStyle(""))
        assertFalse(CatLinkNativeHelpers.isValidSoundStyle("unknown"))
        assertFalse(CatLinkNativeHelpers.isValidSoundStyle("default"))

        assertEquals("classic", CatLinkNativeHelpers.normalizeSoundStyle(null))
        assertEquals("classic", CatLinkNativeHelpers.normalizeSoundStyle(""))
        assertEquals("classic", CatLinkNativeHelpers.normalizeSoundStyle("invalid_style"))
        assertEquals("bubble", CatLinkNativeHelpers.normalizeSoundStyle(" Bubble "))
        assertEquals("chime", CatLinkNativeHelpers.normalizeSoundStyle("CHIME"))
        assertEquals("system", CatLinkNativeHelpers.normalizeSoundStyle("system"))

        assertEquals("catlink_msg_v3_classic", CatLinkNativeHelpers.channelIdForSoundStyle("classic"))
        assertEquals("catlink_msg_v3_bubble", CatLinkNativeHelpers.channelIdForSoundStyle("bubble"))
        assertEquals("catlink_msg_v3_chime", CatLinkNativeHelpers.channelIdForSoundStyle("chime"))
        assertEquals("catlink_msg_v3_system", CatLinkNativeHelpers.channelIdForSoundStyle("system"))
        assertEquals("catlink_msg_v3_classic", CatLinkNativeHelpers.channelIdForSoundStyle("unknown"))
        assertEquals("catlink_msg_v3_classic", CatLinkNativeHelpers.channelIdForSoundStyle(null))

        for (style in CatLinkNativeHelpers.VALID_SOUND_STYLES) {
            val chId = CatLinkNativeHelpers.channelIdForSoundStyle(style)
            assertNotEquals(CatLinkNativeHelpers.LEGACY_CHANNEL_MESSAGES, chId)
            assertFalse(CatLinkNativeHelpers.LEGACY_V2_CHANNELS.contains(chId))
        }

        // Release-stable resource-name sound URIs never embed compile-time integer R.raw.* IDs
        assertEquals(
            "android.resource://io.github.jurybu.catlink/raw/catlink_chime",
            CatLinkNativeHelpers.buildRawResourceSoundUriString(
                "io.github.jurybu.catlink",
                CatLinkNativeHelpers.RAW_SOUND_CHIME,
            ),
        )
        assertEquals("", CatLinkNativeHelpers.buildRawResourceSoundUriString("", "catlink_chime"))
        assertEquals("", CatLinkNativeHelpers.buildRawResourceSoundUriString("io.github.jurybu.catlink", " "))

        // Notification entity normalization falls back to meta.conversation_entity and maps P_owner
        assertEquals("owner:inbox", CatLinkNativeHelpers.normalizeNotificationEntityId("P_owner"))
        assertEquals("conv:abc", CatLinkNativeHelpers.normalizeNotificationEntityId("", "conv:abc"))
        assertEquals("owner:inbox", CatLinkNativeHelpers.normalizeNotificationEntityId("  ", "P_owner"))
        assertEquals("conv:primary", CatLinkNativeHelpers.normalizeNotificationEntityId("conv:primary", "conv:meta"))

        // System notification audio silence policy covers silent, vibrate, zero-vol, muted stream, and DND
        assertFalse(
            CatLinkNativeHelpers.isSystemNotificationAudioSilenced(
                ringerMode = 2, // NORMAL
                notifStreamVolume = 5,
                notifStreamMuted = false,
                interruptionFilter = 1, // ALL
                channelCanBypassDnd = false,
            )
        )
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(0, 5, false)) // SILENT
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(1, 5, false)) // VIBRATE
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(2, 0, false)) // ZERO VOLUME
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(2, 5, true)) // MUTED STREAM
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(2, 5, false, interruptionFilter = 3)) // DND NONE
        assertTrue(CatLinkNativeHelpers.isSystemNotificationAudioSilenced(2, 5, false, interruptionFilter = 4)) // DND ALARMS
        assertTrue(
            CatLinkNativeHelpers.isSystemNotificationAudioSilenced(
                ringerMode = 2,
                notifStreamVolume = 5,
                notifStreamMuted = false,
                interruptionFilter = 2, // PRIORITY
                channelCanBypassDnd = false,
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isSystemNotificationAudioSilenced(
                ringerMode = 2,
                notifStreamVolume = 5,
                notifStreamMuted = false,
                interruptionFilter = 2, // PRIORITY
                channelCanBypassDnd = true,
            )
        )
    }

    @Test
    fun viewportInsetsComputesEdgeToEdgeAndImeWithoutDoublePadding() {
        // Keyboard hidden: restore Edge-to-Edge bottom nav bar safe inset and zero WebView margin
        val hidden = CatLinkNativeHelpers.computeViewportInsets(
            sysTopPx = 96,
            sysBottomPx = 72,
            imeBottomPx = 0,
            imeReportedVisible = false,
            density = 3.0f,
        )
        assertFalse(hidden.imeVisible)
        assertEquals(32, hidden.safeTopDp)
        assertEquals(24, hidden.safeBottomDp)
        assertEquals(0, hidden.imeBottomDp)
        assertEquals(0, hidden.webViewBottomMarginPx)

        // Keyboard visible: shrink WebView by exact IME pixels and zero --safe-bottom to avoid double padding
        val shown = CatLinkNativeHelpers.computeViewportInsets(
            sysTopPx = 96,
            sysBottomPx = 72,
            imeBottomPx = 840,
            imeReportedVisible = true,
            density = 3.0f,
        )
        assertTrue(shown.imeVisible)
        assertEquals(32, shown.safeTopDp)
        assertEquals(0, shown.safeBottomDp)
        assertEquals(280, shown.imeBottomDp)
        assertEquals(840, shown.webViewBottomMarginPx)

        // Reported visible=true with 0px IME height is treated as hidden
        val zeroHeight = CatLinkNativeHelpers.computeViewportInsets(
            sysTopPx = 80,
            sysBottomPx = 60,
            imeBottomPx = 0,
            imeReportedVisible = true,
            density = 2.0f,
        )
        assertFalse(zeroHeight.imeVisible)
        assertEquals(30, zeroHeight.safeBottomDp)
        assertEquals(0, zeroHeight.webViewBottomMarginPx)

        // Defensive fallback on invalid density
        val invalidDensity = CatLinkNativeHelpers.computeViewportInsets(
            sysTopPx = 48,
            sysBottomPx = 24,
            imeBottomPx = 300,
            imeReportedVisible = true,
            density = 0f,
        )
        assertTrue(invalidDensity.imeVisible)
        assertEquals(48, invalidDensity.safeTopDp)
        assertEquals(0, invalidDensity.safeBottomDp)
        assertEquals(300, invalidDensity.imeBottomDp)
        assertEquals(300, invalidDensity.webViewBottomMarginPx)
    }

    @Test
    fun thumbUploadRouteWhitelistAndSizeBoundaryEnforcement() {
        assertEquals(
            "f_abc123456789",
            LocalHttpProxyBridge.extractFileThumbUploadId("PUT", "/api/v1/files/f_abc123456789/thumb"),
        )
        assertEquals(
            "a".repeat(8),
            CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/${"a".repeat(8)}/thumb"),
        )
        assertEquals(
            "z".repeat(64),
            CatLinkNativeHelpers.extractFileThumbUploadId("put", "/api/v1/files/${"z".repeat(64)}/thumb"),
        )

        // Invalid methods
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("GET", "/api/v1/files/f_abc123456789/thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("POST", "/api/v1/files/f_abc123456789/thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("DELETE", "/api/v1/files/f_abc123456789/thumb"))

        // Invalid IDs & traversal attempts
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/short77/thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/${"a".repeat(65)}/thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/../secret12/thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/f_abc12345%2F../thumb"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/f_abc123456789/thumb/extra"))
        assertNull(CatLinkNativeHelpers.extractFileThumbUploadId("PUT", "/api/v1/files/f_abc123456789"))

        // Size bounds: <= 128 KiB binary, <= 192 KiB JSON
        val path = "/api/v1/files/f_abc123456789/thumb"
        assertTrue(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 1L, isJsonContent = false))
        assertTrue(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 128L * 1024L, isJsonContent = false))
        assertFalse(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 0L, isJsonContent = false))
        assertFalse(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 128L * 1024L + 1L, isJsonContent = false))

        assertTrue(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 192L * 1024L, isJsonContent = true))
        assertFalse(CatLinkNativeHelpers.isThumbUploadAllowed("PUT", path, 192L * 1024L + 1L, isJsonContent = true))
    }

    @Test
    fun thumbRpcPayloadEncodingHandlesBinaryAndJsonSafely() {
        val rawBinary = byteArrayOf(
            0x52, 0x49, 0x46, 0x46, 0xFF.toByte(), 0xD8.toByte(), 0x00, 0x80.toByte(), 0x57, 0x45, 0x42, 0x50
        )
        val encodedJsonStr = CatLinkNativeHelpers.buildThumbRpcPayloadJson(
            rawBytes = rawBinary,
            contentTypeHeader = "image/webp",
        )
        assertNotNull(encodedJsonStr)
        val parsed = JSONObject(encodedJsonStr!!)
        assertEquals("image/webp", parsed.getString("mime_type"))
        assertArrayEquals(rawBinary, Base64.getDecoder().decode(parsed.getString("data_b64")))

        // Explicit X-Mime-Type takes precedence over generic Content-Type
        val explicitMimeJson = CatLinkNativeHelpers.buildThumbRpcPayloadJson(
            rawBytes = rawBinary,
            contentTypeHeader = "application/octet-stream",
            explicitMimeHeader = "image/jpeg",
        )
        assertEquals("image/jpeg", JSONObject(explicitMimeJson!!).getString("mime_type"))

        // Oversized binary (> 128 KiB) must be rejected
        val oversized = ByteArray(128 * 1024 + 1) { 0x2A }
        assertNull(CatLinkNativeHelpers.buildThumbRpcPayloadJson(oversized, "image/webp"))

        // JSON payload passes through verbatim without double-wrapping
        val originalJson = """{"data_b64":"AQID","mime_type":"image/webp"}"""
        val passthrough = CatLinkNativeHelpers.buildThumbRpcPayloadJson(
            rawBytes = originalJson.toByteArray(Charsets.UTF_8),
            contentTypeHeader = "application/json; charset=utf-8",
        )
        assertEquals(originalJson, passthrough)
    }

    @Test
    fun exportBundlePassesThroughThumbVariantOnlyWhenRequested() {
        val thumbBody = CatLinkNativeHelpers.buildExportBundleRequestBody(
            nodeId = "cloud-node-a",
            receiverPeer = "P_owner_android",
            query = mapOf("variant" to "thumb"),
            inlineMaxBytes = 1_200_000,
        )
        assertEquals("cloud-node-a", thumbBody.getString("node_id"))
        assertEquals("P_owner_android", thumbBody.getString("receiver_peer"))
        assertEquals(1_200_000, thumbBody.getInt("inline_max_bytes"))
        assertEquals("thumb", thumbBody.getString("variant"))
        assertEquals(mapOf("variant" to "thumb"), CatLinkNativeHelpers.buildExportBundleRpcQuery(mapOf("variant" to " THUMB ")))

        val origBody = CatLinkNativeHelpers.buildExportBundleRequestBody(
            nodeId = "cloud-node-a",
            receiverPeer = "P_owner_android",
            query = emptyMap(),
            inlineMaxBytes = 1_200_000,
        )
        assertFalse(origBody.has("variant"))
        assertTrue(CatLinkNativeHelpers.buildExportBundleRpcQuery(emptyMap()).isEmpty())

        val ignoredVariantBody = CatLinkNativeHelpers.buildExportBundleRequestBody(
            nodeId = "cloud-node-a",
            receiverPeer = "P_owner_android",
            query = mapOf("variant" to "original"),
            inlineMaxBytes = 1_200_000,
        )
        assertFalse(ignoredVariantBody.has("variant"))
        assertTrue(CatLinkNativeHelpers.buildExportBundleRpcQuery(mapOf("variant" to "original")).isEmpty())
    }

    @Test
    fun networkRouteDecisionSkipsLanOnCellularAndPrefersLanOnWifi() {
        // 1. Pure cellular 5G: skip LAN WebSocket and route straight to 5G even while 5G is reconnecting
        assertTrue(
            CatLinkNativeHelpers.shouldSkipLanWebSocket(
                hasWifiTransport = false,
                hasCellularTransport = true,
                hasCloud5gConfigured = true,
            )
        )
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.CLOUD_5G,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = false,
                hasCellularTransport = true,
                lanWsConnected = false,
                cloud5gConnected = true,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
            ),
        )
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.CLOUD_5G,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = false,
                hasCellularTransport = true,
                lanWsConnected = false,
                cloud5gConnected = false,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
            ),
        )
        // Pure cellular without 5G configured must keep HTTP fallback enabled
        assertFalse(
            CatLinkNativeHelpers.shouldSkipLanWebSocket(
                hasWifiTransport = false,
                hasCellularTransport = true,
                hasCloud5gConfigured = false,
            )
        )

        // 2. Wi-Fi available and LAN WebSocket online: prefer LAN direct HTTP even if 5G is also online
        assertFalse(
            CatLinkNativeHelpers.shouldSkipLanWebSocket(
                hasWifiTransport = true,
                hasCellularTransport = true,
                hasCloud5gConfigured = true,
            )
        )
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.LAN_HTTP,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = true,
                hasCellularTransport = true,
                lanWsConnected = true,
                cloud5gConnected = true,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
            ),
        )

        // 3. Wi-Fi available, LAN offline, 5G online: failover to 5G
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.CLOUD_5G,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = true,
                hasCellularTransport = false,
                lanWsConnected = false,
                cloud5gConnected = true,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
            ),
        )

        // 4. Wi-Fi available, both offline: try LAN first (which can fast-failover)
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.LAN_HTTP,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = true,
                hasCellularTransport = false,
                lanWsConnected = false,
                cloud5gConnected = false,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
            ),
        )

        // 5. No endpoints configured at all
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.NONE,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = false,
                hasCellularTransport = false,
                lanWsConnected = false,
                cloud5gConnected = false,
                hasHttpEndpoints = false,
                hasCloudRpcEndpoints = false,
            ),
        )

        // 6. Campus / external / hotspot Wi-Fi (RFC5737 test ranges): detect foreign /24 subnet and route straight to cloud 5G
        assertTrue(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("203.0.113.42"),
                httpEndpointUrls = listOf("https://198.51.100.18:19843", "https://192.0.2.10:19843"),
            )
        )
        // Same /16 but different /24 (e.g. external hotspot 198.51.101.11 vs home 198.51.100.18) must be foreign!
        assertTrue(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("198.51.101.11"),
                httpEndpointUrls = listOf(
                    "https://198.51.100.18:19843",
                    "https://192.0.2.10:19843",
                    "https://203.0.113.10:19843",
                ),
            )
        )
        // Same /24 must remain local LAN
        assertFalse(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("198.51.100.88"),
                httpEndpointUrls = listOf("https://198.51.100.18:19843", "https://192.0.2.10:19843"),
            )
        )
        assertTrue(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("203.0.114.5"),
                httpEndpointUrls = listOf("https://203.0.113.8:19843"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("203.0.113.5"),
                httpEndpointUrls = listOf("https://203.0.113.8:19843"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("198.51.100.99"),
                httpEndpointUrls = listOf("https://198.51.100.18:19843", "https://192.0.2.10:19843"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("203.0.113.42"),
                httpEndpointUrls = listOf("https://home.example.com:19843"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isForeignWifiSubnet(
                localWifiIpv4s = listOf("127.0.0.1", "169.254.1.2"),
                httpEndpointUrls = listOf("https://198.51.100.18:19843"),
            )
        )
        assertEquals(
            CatLinkNativeHelpers.TransportRouteDecision.CLOUD_5G,
            CatLinkNativeHelpers.selectBridgeRoute(
                hasWifiTransport = true,
                hasCellularTransport = false,
                lanWsConnected = false,
                cloud5gConnected = false,
                hasHttpEndpoints = true,
                hasCloudRpcEndpoints = true,
                lanLikelyUnreachable = true,
            ),
        )
        assertTrue(
            CatLinkNativeHelpers.shouldThrottleForeignLanProbe(
                hasWifiTransport = true,
                lanLikelyUnreachable = true,
                hasCloud5gConfigured = true,
            )
        )
        assertFalse(CatLinkNativeHelpers.shouldPostServiceStatusUpdate("已连线 · 云阵列", "已连线 · 云阵列"))
        assertTrue(CatLinkNativeHelpers.shouldPostServiceStatusUpdate("正在重连...", "已连线 · 云阵列"))
        assertFalse(CatLinkNativeHelpers.shouldPostServiceStatusUpdate("已连线 · 云阵列", "   "))
        // Failover replay safety guard: idempotent GET always safe; POST only before upstream write on connect failure
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "GET",
                upstreamWriteStarted = true,
                error = java.io.EOFException("upstream closed"),
            )
        )
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.net.ConnectException("failed to connect"),
            )
        )
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.net.SocketTimeoutException("connect timed out"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = true,
                error = java.net.SocketTimeoutException("timeout"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.io.EOFException("unexpected end of stream"),
            )
        )
        assertFalse(CatLinkNativeHelpers.shouldPauseWebViewOnPause(isPickingExternalFile = true))
        assertTrue(CatLinkNativeHelpers.shouldPauseWebViewOnPause(isPickingExternalFile = false))
        assertNull(CatLinkNativeHelpers.normalizeFileChooserUris<String>(emptyList()))
        assertNull(CatLinkNativeHelpers.normalizeFileChooserUris<String>(null))
        assertEquals(listOf("content://img/1"), CatLinkNativeHelpers.normalizeFileChooserUris(listOf("content://img/1")))
    }

    @Test
    fun diagRedactionScrubsBearerTokensAndSecretsWithoutBreakingStructure() {
        val fakeBearer = "tok_" + "a1b2c3d4".repeat(4)
        val fakeSecret = "cls_" + "9f8e7d6c".repeat(4)
        val raw = buildString {
            append("Header: Bearer ").append(fakeBearer).append(" ")
            append("url=/api/v1/ws?token=").append(fakeBearer)
            append("&cluster_secret=").append(fakeSecret).append(" ")
            append("""json={"auth_token":"$fakeBearer","cluster_secret":"$fakeSecret","ok":true} """)
            append("kv authToken=").append(fakeBearer).append(" clusterSecret:").append(fakeSecret)
        }
        val redacted = CatLinkNativeHelpers.redactSensitiveText(raw, preserveNewlines = false)
        assertFalse(redacted.contains(fakeBearer))
        assertFalse(redacted.contains(fakeSecret))
        assertTrue(redacted.contains("Bearer [REDACTED]"))
        assertTrue(redacted.contains("token=[REDACTED]"))
        assertTrue(redacted.contains("cluster_secret=[REDACTED]"))
        assertTrue(redacted.contains("\"auth_token\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"cluster_secret\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"ok\":true"))

        // Single-line mode strips newlines and caps line length
        val multiline = "line1\nline2\r\n" + "x".repeat(700)
        val singleLine = CatLinkNativeHelpers.redactSensitiveText(multiline, preserveNewlines = false)
        assertFalse(singleLine.contains('\n'))
        assertFalse(singleLine.contains('\r'))
        assertTrue(singleLine.length <= CatLinkNativeHelpers.MAX_DIAG_LINE_LEN)
        assertTrue(singleLine.endsWith("..."))

        // Multiline mode preserves crash stack newlines
        val stack = "java.lang.IllegalStateException: auth_token=$fakeBearer\n\tat Main.run(Main.kt:10)"
        val cleanStack = CatLinkNativeHelpers.redactSensitiveText(stack, preserveNewlines = true)
        assertTrue(cleanStack.contains('\n'))
        assertFalse(cleanStack.contains(fakeBearer))
        assertTrue(cleanStack.contains("auth_token=[REDACTED]"))
    }

    @Test
    fun diagRingBufferTruncationAndReportCapEnforceByteBoundsAndValidUtf8() {
        val maxBytes = CatLinkNativeHelpers.DIAG_LOG_MAX_BYTES
        val keepBytes = CatLinkNativeHelpers.DIAG_LOG_KEEP_BYTES

        // Exact max boundary (256 KiB) must not truncate
        val exact = ByteArray(maxBytes) { 'a'.code.toByte() }
        val exactOut = CatLinkNativeHelpers.truncateUtf8Tail(exact, maxBytes, keepBytes)
        assertEquals(maxBytes, exactOut.size)

        // Exceeding 256 KiB must trim to <= 160 KiB keeping the newest tail lines without UTF-8 corruption
        val sb = StringBuilder()
        var idx = 0
        while (sb.length < 300_000) {
            sb.append("[2026-12-05T06:00:00.000Z] [INFO] [NetMon] 网络切换日志条目_").append(idx).append('\n')
            idx++
        }
        val oversizedBytes = sb.toString().toByteArray(Charsets.UTF_8)
        assertTrue(oversizedBytes.size > maxBytes)
        val trimmedBytes = CatLinkNativeHelpers.truncateUtf8Tail(oversizedBytes, maxBytes, keepBytes)
        assertTrue(trimmedBytes.size in 1..keepBytes)
        val trimmedText = String(trimmedBytes, Charsets.UTF_8)
        assertFalse(trimmedText.contains('\uFFFD'))
        assertTrue(trimmedText.contains("网络切换日志条目_${idx - 1}"))
        assertFalse(trimmedText.contains("网络切换日志条目_0\n"))

        // Head truncation for crash traces preserves valid UTF-8 and stays <= 64 KiB
        val hugeCrash = "CrashHeader: 状态异常\n" + "异常堆栈中文行_".repeat(5000)
        val trimmedCrash = CatLinkNativeHelpers.truncateUtf8Head(hugeCrash, CatLinkNativeHelpers.CRASH_LOG_MAX_BYTES)
        assertTrue(trimmedCrash.toByteArray(Charsets.UTF_8).size <= CatLinkNativeHelpers.CRASH_LOG_MAX_BYTES)
        assertFalse(trimmedCrash.contains('\uFFFD'))
        assertTrue(trimmedCrash.startsWith("CrashHeader:"))

        // Full diagnostic report JSON must stay <= 384 KiB and contain all required schema fields
        val secretMarker = "sec_" + "1234abcd".repeat(4)
        val hugeLogs = ("[INFO] [Proxy] 诊断日志 Bearer $secretMarker\n").repeat(8000)
        val reportJson = CatLinkNativeHelpers.buildDiagnosticReportJson(
            deviceId = "and_testdevice01",
            appVersion = "0.3.1",
            versionCode = 4,
            sdkInt = 35,
            model = "TestPhone",
            reason = "manual_sync",
            hasPendingCrash = true,
            crashTrace = "$hugeCrash auth_token=$secretMarker",
            logs = hugeLogs,
        )
        val reportBytes = reportJson.toByteArray(Charsets.UTF_8)
        assertTrue(
            "Report JSON (${reportBytes.size}B) must be <= ${CatLinkNativeHelpers.DIAG_REPORT_MAX_BYTES}B",
            reportBytes.size <= CatLinkNativeHelpers.DIAG_REPORT_MAX_BYTES,
        )
        assertFalse(reportJson.contains(secretMarker))

        val parsed = JSONObject(reportJson)
        assertEquals("and_testdevice01", parsed.getString("device_id"))
        assertEquals("android", parsed.getString("platform"))
        assertEquals("0.3.1", parsed.getString("app_version"))
        assertEquals(4, parsed.getInt("version_code"))
        assertEquals(35, parsed.getInt("sdk"))
        assertEquals("TestPhone", parsed.getString("model"))
        assertEquals("manual_sync", parsed.getString("reason"))
        assertTrue(parsed.getBoolean("has_pending_crash"))
        assertTrue(parsed.getString("crash_trace").isNotEmpty())
        assertTrue(parsed.getString("logs").isNotEmpty())
    }

    @Test
    fun pairingUriRedactionScrubsP2AndPairPayloads() {
        val rawP2 = "catlink://p2#eyJ2IjoyLCJ0IjoiZGVtb190b2tlbl85OTkifQ"
        val rawPair = "CATLINK://PAIR?token=demo_secret_123&mode=lan"
        val line = "Opened $rawP2 and \"$rawPair\" plus catlink://other/keep"
        val redacted = CatLinkNativeHelpers.redactSensitiveText(line, preserveNewlines = false)
        assertFalse(redacted.contains("eyJ2Ijoy"))
        assertFalse(redacted.contains("demo_secret_123"))
        assertTrue(redacted.contains("Opened catlink://[REDACTED] and \"catlink://[REDACTED]\""))
        assertTrue(redacted.contains("catlink://other/keep"))
    }

    @Test
    fun powerSaveHeartbeatTimingAdaptsBetweenForegroundAndBackground() {
        val fg = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave = false)
        assertEquals(25_000L, fg.pingIntervalMs)
        assertEquals(60_000L, fg.pongTimeoutMs)
        assertEquals(60_000, fg.readIdleTimeoutMs)

        val bg = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave = true)
        assertEquals(60_000L, bg.pingIntervalMs)
        assertEquals(135_000L, bg.pongTimeoutMs)
        assertEquals(135_000, bg.readIdleTimeoutMs)
    }

    @Test
    fun backgroundKeepAliveTaskRemovedAndPowerSavePolicies() {
        // Default backgroundKeepAlive=false: graceful exit on swipe-away, START_NOT_STICKY
        assertTrue(CatLinkNativeHelpers.shouldShutdownOnTaskRemoved(backgroundKeepAlive = false))
        assertFalse(CatLinkNativeHelpers.shouldUseStickyService(backgroundKeepAlive = false))

        // Explicit opt-in backgroundKeepAlive=true: stay alive on swipe-away, START_STICKY
        assertFalse(CatLinkNativeHelpers.shouldShutdownOnTaskRemoved(backgroundKeepAlive = true))
        assertTrue(CatLinkNativeHelpers.shouldUseStickyService(backgroundKeepAlive = true))

        // Foreground service type gating: remoteMessaging on Android 14+ (API 34+), 0 on Android 8-13
        assertFalse(CatLinkNativeHelpers.shouldUseRemoteMessagingFgsType(26))
        assertFalse(CatLinkNativeHelpers.shouldUseRemoteMessagingFgsType(33))
        assertTrue(CatLinkNativeHelpers.shouldUseRemoteMessagingFgsType(34))
        assertTrue(CatLinkNativeHelpers.shouldUseRemoteMessagingFgsType(35))

        // Cold-start duplicate startForegroundService throttle
        assertFalse(CatLinkNativeHelpers.shouldThrottleServiceStart(nowMs = 10_000L, lastStartMs = 0L))
        assertTrue(CatLinkNativeHelpers.shouldThrottleServiceStart(nowMs = 10_500L, lastStartMs = 10_000L))
        assertFalse(CatLinkNativeHelpers.shouldThrottleServiceStart(nowMs = 11_000L, lastStartMs = 10_000L))
        assertFalse(CatLinkNativeHelpers.shouldThrottleServiceStart(nowMs = 9_900L, lastStartMs = 10_000L))

        // Wi-Fi + LAN WS online pauses redundant 5G tunnel
        assertTrue(CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport = true, lanWsConnected = true))
        assertFalse(CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport = true, lanWsConnected = false))
        assertFalse(CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport = false, lanWsConnected = true))
        assertFalse(CatLinkNativeHelpers.shouldPauseCloud5gForLan(hasWifiTransport = false, lanWsConnected = false))

        // Zero-spin offline check
        assertTrue(CatLinkNativeHelpers.isNetworkCompletelyOffline(false, false, 0L))
        assertFalse(CatLinkNativeHelpers.isNetworkCompletelyOffline(true, false, 0L))
        assertFalse(CatLinkNativeHelpers.isNetworkCompletelyOffline(false, true, 0L))
        assertFalse(CatLinkNativeHelpers.isNetworkCompletelyOffline(false, false, 42L))
    }

    @Test
    fun staleNetworkLostGuardPreventsKillingNewCellularNetwork() {
        // Wi-Fi lost after default network already transitioned to 5G handle=200: must ignore
        assertTrue(
            CatLinkNativeHelpers.shouldIgnoreStaleNetworkLost(
                lostHandle = 100L,
                newHandle = 200L,
                prevActiveHandle = 200L,
            )
        )
        // Completely offline (newHandle == 0): must not ignore
        assertFalse(
            CatLinkNativeHelpers.shouldIgnoreStaleNetworkLost(
                lostHandle = 100L,
                newHandle = 0L,
                prevActiveHandle = 100L,
            )
        )
        // Default network just switched in onLost before onAvailable updated prevActiveHandle: must transition
        assertFalse(
            CatLinkNativeHelpers.shouldIgnoreStaleNetworkLost(
                lostHandle = 100L,
                newHandle = 200L,
                prevActiveHandle = 100L,
            )
        )
        // Lost handle equals active handle: must transition
        assertFalse(
            CatLinkNativeHelpers.shouldIgnoreStaleNetworkLost(
                lostHandle = 200L,
                newHandle = 200L,
                prevActiveHandle = 200L,
            )
        )
    }

    @Test
    fun foregroundNotificationSuppressionAndLocalBridgeDownloadHelpers() {
        assertTrue(CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(true, true))
        assertFalse(CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(true, false))
        assertFalse(CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(false, true))
        assertFalse(CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(false, false))
        // Screen off or keyguard locked must NEVER suppress native notifications even if Activity pause lags
        assertFalse(
            CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(
                isAppForeground = true,
                hasRealtimeListeners = true,
                isScreenInteractive = false,
                isKeyguardLocked = false,
            )
        )
        assertFalse(
            CatLinkNativeHelpers.shouldSuppressNativeNotificationInForeground(
                isAppForeground = true,
                hasRealtimeListeners = true,
                isScreenInteractive = true,
                isKeyguardLocked = true,
            )
        )

        val port = 43210
        assertTrue(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://127.0.0.1:$port/api/v1/files/f_abc123?token=demo123", port))
        assertTrue(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://127.0.0.1:$port/api/v1/bundles/b_1/entries/doc.pdf?token=demo", port))
        assertFalse(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://127.0.0.1:${port + 1}/api/v1/files/f_abc123?token=demo", port))
        assertFalse(CatLinkNativeHelpers.isLocalBridgeFileUrl("https://127.0.0.1:$port/api/v1/files/f_abc123?token=demo", port))
        assertFalse(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://198.51.100.10:$port/api/v1/files/f_abc123?token=demo", port))
        assertFalse(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://127.0.0.1:$port/api/v1/status", port))
        assertFalse(CatLinkNativeHelpers.isLocalBridgeFileUrl("http://127.0.0.1:$port/api/v1/files/f_abc123", 0))

        assertEquals(
            "demo_tok_77",
            CatLinkNativeHelpers.extractQueryToken("http://127.0.0.1:$port/api/v1/files/f_1?variant=thumb&token=demo_tok_77")
        )
        assertEquals(
            "http://127.0.0.1:$port/api/v1/files/f_1",
            CatLinkNativeHelpers.stripTokenQueryParam("http://127.0.0.1:$port/api/v1/files/f_1?token=demo_tok_77")
        )
        assertEquals(
            "http://127.0.0.1:$port/api/v1/files/f_1?variant=thumb#top",
            CatLinkNativeHelpers.stripTokenQueryParam("http://127.0.0.1:$port/api/v1/files/f_1?token=demo_tok_77&variant=thumb#top")
        )

        assertEquals(
            "测试+1.png",
            CatLinkNativeHelpers.resolveDownloadFileName(
                contentDisposition = "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95%2B1.png",
                urlPath = "/api/v1/files/f_1",
                mimeType = "image/png",
            )
        )
        val sanitizedTraversal = CatLinkNativeHelpers.resolveDownloadFileName(
            contentDisposition = "attachment; filename=\"../../report.pdf\"",
            urlPath = "/api/v1/files/f_1",
            mimeType = "application/pdf",
        )
        assertFalse(sanitizedTraversal.contains(".."))
        assertFalse(sanitizedTraversal.contains("/"))
        assertFalse(sanitizedTraversal.contains("\\"))
        assertTrue(sanitizedTraversal.endsWith("report.pdf"))
        assertEquals(
            "f_123456.jpg",
            CatLinkNativeHelpers.resolveDownloadFileName(
                contentDisposition = null,
                urlPath = "/api/v1/files/f_123456",
                mimeType = "image/jpeg",
            )
        )
    }

    @Test
    fun reconnectBackoffAndBackgroundJsSuppressionAndEndpointPriority() {
        // Foreground caps at 30s; background power-save widens to 180s to avoid eBPF Doze churn
        assertEquals(2_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(1_000L, backgroundPowerSave = false))
        assertEquals(30_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(16_000L, backgroundPowerSave = false))
        assertEquals(30_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(30_000L, backgroundPowerSave = false))
        assertEquals(32_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(16_000L, backgroundPowerSave = true))
        assertEquals(180_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(120_000L, backgroundPowerSave = true))
        assertEquals(180_000L, CatLinkNativeHelpers.computeReconnectBackoffMs(180_000L, backgroundPowerSave = true))

        // Background streaming UI events are skipped so a paused WebView never queues stale messages
        // and bursts delayed WebAudio chimes upon screen unlock; control events still pass through.
        val statusJson = """{"type":"native_status","data":{"connected":false,"reason":"retry"}}"""
        val msgJson = """{"type":"message","data":{"body":"hello"}}"""
        val ownerNotifJson = """{"type":"owner_notification","data":{"body":"ping"}}"""
        val stateJson = """{"type":"state_update","data":{"stage":5}}"""
        val presenceJson = """{"type":"presence_update","data":{"state":"idle"}}"""
        val diagJson = """{"type":"request_client_logs","data":{"request_id":"dlog_1"}}"""
        val readSyncJson = """{"type":"read_sync","data":{"entity_id":"conv:1"}}"""
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = statusJson))
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = msgJson))
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = ownerNotifJson))
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = stateJson))
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = presenceJson))
        assertFalse(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = true, rawJson = statusJson))
        assertFalse(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = true, rawJson = msgJson))
        assertFalse(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = diagJson))
        // v0.9.2: read_sync is buffered by BackgroundEventBuffer and replayed synchronously in onResume
        // so a paused WebView is never woken in background while zero read receipts are ever dropped.
        assertTrue(CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(isAppForeground = false, rawJson = readSyncJson))

        // Control events remain independent of notification toggle
        assertTrue(CatLinkNativeHelpers.isControlRealtimeEvent("read_sync"))
        assertTrue(CatLinkNativeHelpers.isControlRealtimeEvent("request_client_logs"))
        assertFalse(CatLinkNativeHelpers.isControlRealtimeEvent("message"))

        // Last known good LAN endpoint is hoisted to index 0 without losing fallback endpoints
        val urls = listOf(
            "https://198.51.100.1:19843",
            "https://198.51.100.2:19843",
            "https://203.0.113.10:19843",
        )
        val reordered = CatLinkNativeHelpers.prioritizePreferredEndpoint(
            endpoints = urls,
            preferredUrl = "https://203.0.113.10:19843",
            urlSelector = { it },
        )
        assertEquals(
            listOf(
                "https://203.0.113.10:19843",
                "https://198.51.100.1:19843",
                "https://198.51.100.2:19843",
            ),
            reordered,
        )
        assertEquals(
            urls,
            CatLinkNativeHelpers.prioritizePreferredEndpoint(
                endpoints = urls,
                preferredUrl = "https://192.0.2.99:19843",
                urlSelector = { it },
            ),
        )
    }

    @Test
    fun socialUriMatchingAndSecretRedactionCoversF1FriendD1AndRecoveryCode() {
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://f1#AQFWu_dibSJjN54XTJE"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://friend#AQFWu_dibSJjN54XTJE"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("catlink://d1#AQBWu_dibSJjN54XTJE"))
        assertTrue(CatLinkNativeHelpers.isSupportedPairingUri("CATLINK://F1#UPPER"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://f1evil#abc"))
        assertFalse(CatLinkNativeHelpers.isSupportedPairingUri("catlink://d12#abc"))

        val fakeRecovery = "000G-40R4-0M30-E209-185G-R38E-1W81-24GK-2GAH-C5RR-34D1-P70X-3RFT-71PS"
        val raw = buildString {
            append("card=catlink://f1#secret_card_payload ")
            append("friend=catlink://friend#secret_friend_payload ")
            append("migrate=catlink://d1#secret_migrate_payload ")
            append("rec=").append(fakeRecovery).append(" ")
            append("""json={"account_master_seed":"deadbeef01","file_key_b64":"AAA=","device_enroll_token":"enr_secret","ok":true} """)
            append("kv ed25519_id_sk=abcd1234 x25519_id_sk:ef567890")
        }
        val redacted = CatLinkNativeHelpers.redactSensitiveText(raw, preserveNewlines = true)
        assertFalse(redacted.contains("secret_card_payload"))
        assertFalse(redacted.contains("secret_friend_payload"))
        assertFalse(redacted.contains("secret_migrate_payload"))
        assertFalse(redacted.contains(fakeRecovery))
        assertFalse(redacted.contains("deadbeef01"))
        assertFalse(redacted.contains("enr_secret"))
        assertFalse(redacted.contains("abcd1234"))
        assertFalse(redacted.contains("ef567890"))
        assertTrue(redacted.contains("catlink://[REDACTED]"))
        assertTrue(redacted.contains("[REDACTED_RECOVERY_CODE]"))
        assertTrue(redacted.contains("\"account_master_seed\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"file_key_b64\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"device_enroll_token\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"ok\":true"))

        // 56-char Crockford recovery code variants: hyphen, space, underscore, and contiguous 56 chars
        val recSpace = fakeRecovery.replace('-', ' ')
        val recUnderscore = fakeRecovery.replace('-', '_')
        val recContiguous = fakeRecovery.replace("-", "")
        val sha256Keep = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
        val safetyKeep = "182F-8A66-FA6C"
        val variantsRaw = "sp=$recSpace us=$recUnderscore raw=$recContiguous sha=$sha256Keep sc=$safetyKeep"
        val variantsRedacted = CatLinkNativeHelpers.redactSensitiveText(variantsRaw, preserveNewlines = true)
        assertFalse(variantsRedacted.contains(recSpace))
        assertFalse(variantsRedacted.contains(recUnderscore))
        assertFalse(variantsRedacted.contains(recContiguous))
        assertTrue(variantsRedacted.contains("sha=$sha256Keep"))
        assertTrue(variantsRedacted.contains("sc=$safetyKeep"))

        // Full sensitive key redaction across JSON, KV, and Query forms
        val sensitiveKeys = listOf(
            "master_seed",
            "device_ed25519_seed",
            "account_sync_key",
            "local_store_key",
            "dm_epoch_key",
            "room_epoch_key",
            "wrapped_master_seed",
            "wrapped_device_seed",
            "transfer_key",
            "d1_key",
            "file_key_b64",
            "device_enroll_token",
        )
        for (k in sensitiveKeys) {
            val valMarker = "val_${k}_99887766"
            val sample = """{"$k":"$valMarker"} $k=$valMarker ?$k=$valMarker"""
            val out = CatLinkNativeHelpers.redactSensitiveText(sample, preserveNewlines = true)
            assertFalse("Secret value leaked for key $k: $out", out.contains(valMarker))
            assertTrue("JSON field not redacted for $k: $out", out.contains("\"$k\":\"[REDACTED]\""))
            assertTrue("KV/Query field not redacted for $k: $out", out.contains("$k=[REDACTED]"))
        }

        // /social-media/<bundle_id> URL extraction & traversal defense
        assertEquals(
            "bnd_1797292805000_abcdef123456",
            CatLinkNativeHelpers.extractSocialMediaBundleId(
                "https://appassets.androidplatform.net/social-media/bnd_1797292805000_abcdef123456"
            ),
        )
        assertTrue(
            CatLinkNativeHelpers.isSocialMediaAssetUrl(
                "https://appassets.androidplatform.net/social-media/bnd_0123.bin"
            )
        )
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("http://appassets.androidplatform.net/social-media/bnd_0123"))
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("https://evil.example/social-media/bnd_0123"))
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("https://appassets.androidplatform.net/social-media/../secret"))
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("https://appassets.androidplatform.net/social-media/bnd%2F..%2Fsecret"))
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("https://appassets.androidplatform.net/social-media/abc"))
        assertNull(CatLinkNativeHelpers.extractSocialMediaBundleId("https://appassets.androidplatform.net/social-media/a/b"))
    }

    @Test
    fun redactsAllV3LogicalArraySecretsJsonObjectsAndHookTokens() {
        val v3SensitiveKeys = listOf(
            "domain_root_seed",
            "domain_root_sk",
            "wrapped_domain_root_seed",
            "tenant_root_key",
            "lan_auth_key",
            "operator_ed25519_sk",
            "operator_ed25519_seed",
            "operator_cert",
            "delegation_cert",
            "operator_delegation_cert",
            "tenant_grant_cert",
            "access_pass_a1",
            "access_pass_uri",
            "array_access_pass_b64",
            "hook_token",
            "file_key_hex",
            "file_key_b64",
        )
        for (k in v3SensitiveKeys) {
            val secretVal = "v3sec_${k}_aabbccdd"
            val sample = """{"$k":"$secretVal"} $k=$secretVal ?$k=$secretVal"""
            val out = CatLinkNativeHelpers.redactSensitiveText(sample, preserveNewlines = true)
            assertFalse("v3 secret leaked for key $k: $out", out.contains(secretVal))
            assertTrue("JSON field not redacted for $k: $out", out.contains("\"$k\":\"[REDACTED]\""))
            assertTrue("KV/Query field not redacted for $k: $out", out.contains("$k=[REDACTED]"))
        }

        val objAndTokenSample = buildString {
            append("""{"operator_delegation_cert":{"delegation_id":"dlg_123","root_sig_hex":"deadbeef99"},"tenant_grant_cert":{"grant_id":"tg_999","issuer_sig_hex":"cafebabe88"}} """)
            append("pass=catlink://a1#SUPER_SECRET_ACCESS_PASS_PAYLOAD ")
            append("webhook=thk_0123456789abcdef0123456789abcdef")
        }
        val redacted = CatLinkNativeHelpers.redactSensitiveText(objAndTokenSample, preserveNewlines = true)
        assertFalse(redacted.contains("deadbeef99"))
        assertFalse(redacted.contains("cafebabe88"))
        assertFalse(redacted.contains("SUPER_SECRET_ACCESS_PASS_PAYLOAD"))
        assertFalse(redacted.contains("thk_0123456789abcdef0123456789abcdef"))
        assertTrue(redacted.contains("catlink://[REDACTED]"))
        assertTrue(redacted.contains("[REDACTED_HOOK_TOKEN]"))
    }

    @Test
    fun machinePresenceBuffersInBackgroundAndUnreachableSocketAllowsSafeFailover() {
        // v0.9.2: machine_presence is buffered (deduped to latest) in background and replayed
        // immediately in MainActivity.onResume() before app_resumed so paused WebView never triggers
        // zombie HTTP requests while UI always receives the latest authoritative online snapshot.
        assertTrue(
            CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(
                isAppForeground = false,
                rawJson = """{"type":"machine_presence"}""",
            )
        )
        assertTrue(
            CatLinkNativeHelpers.shouldSkipBackgroundJsEvent(
                isAppForeground = false,
                rawJson = """{"type":"machine_presence","data":{"authoritative":true,"online_machines":["training"]}}""",
            )
        )
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify(
                """{"type":"machine_presence","data":{"authoritative":true,"online_machines":["training"]}}"""
            ),
        )

        // Unreachable host/network socket errors before upstream write may safely failover to 5G
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.net.SocketException("Host is unreachable"),
            )
        )
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.net.SocketException("sendto failed: ENETUNREACH"),
            )
        )
        assertTrue(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = false,
                error = java.net.SocketException("connect failed: EHOSTUNREACH"),
            )
        )

        // Fail-Closed: once upstream write started, mutations must never silently replay to 5G
        assertFalse(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = true,
                error = java.net.SocketException("Host is unreachable"),
            )
        )
        assertFalse(
            CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                method = "POST",
                upstreamWriteStarted = true,
                error = java.net.SocketException("ENETUNREACH"),
            )
        )
    }

    @Test
    fun buildCleanRelayMessageJsonPreservesInReplyToAndFallsBackToReplyPreview() {
        val payloadWithReply = JSONObject()
            .put("op", "message")
            .put("source", "P_dev_catlink_bridge")
            .put("recipients", org.json.JSONArray().put("conv:dev:antigravity:demo-1"))
            .put("in_reply_to", "msg_self_orig_1")
            .put("body", "补充回复自己上一条消息")
            .put(
                "meta",
                JSONObject().put(
                    "reply_preview",
                    JSONObject()
                        .put("msg_id", "msg_self_orig_1")
                        .put("sender", "主人")
                        .put("excerpt", "第一条消息")
                )
            )
            .put("sender_display", JSONObject().put("title", "主人"))

        val clean = CloudRelay5gTransport.buildCleanRelayMessageJson(
            msgId = "msg_self_reply_2",
            dedupeKey = "catlink_demo_2",
            targetEntity = "conv:dev:antigravity:demo-1",
            fromPeer = "P_dev_catlink_bridge",
            fromMachine = "dev",
            originKind = "human_owner",
            createdAtMs = 1_760_000_005_000L,
            op = "message",
            payloadObj = payloadWithReply,
        )
        assertEquals("msg_self_orig_1", clean.optString("in_reply_to", ""))
        assertEquals("P_dev_catlink_bridge", clean.optString("source", ""))
        assertEquals(1, clean.optJSONArray("recipients")?.length())

        // Fallback when top-level in_reply_to is absent/null but meta.reply_preview.msg_id is present
        val payloadPreviewOnly = JSONObject()
            .put("op", "message")
            .put("in_reply_to", JSONObject.NULL)
            .put("body", "仅带 preview")
            .put(
                "meta",
                JSONObject().put(
                    "reply_preview",
                    JSONObject().put("msg_id", "msg_preview_origin").put("excerpt", "原文")
                )
            )
        val cleanFallback = CloudRelay5gTransport.buildCleanRelayMessageJson(
            msgId = "msg_reply_3",
            dedupeKey = "catlink_demo_3",
            targetEntity = "conv:dev:antigravity:demo-1",
            fromPeer = "P_dev_catlink_bridge",
            fromMachine = "dev",
            originKind = "human_owner",
            createdAtMs = 1_760_000_006_000L,
            op = "message",
            payloadObj = payloadPreviewOnly,
        )
        assertEquals("msg_preview_origin", cleanFallback.optString("in_reply_to", ""))

        // No reply target at all -> explicit JSONObject.NULL
        val payloadNoReply = JSONObject().put("op", "message").put("body", "普通消息")
        val cleanPlain = CloudRelay5gTransport.buildCleanRelayMessageJson(
            msgId = "msg_plain_4",
            dedupeKey = "catlink_demo_4",
            targetEntity = "conv:dev:antigravity:demo-1",
            fromPeer = "P_dev_catlink_bridge",
            fromMachine = "dev",
            originKind = "human_owner",
            createdAtMs = 1_760_000_007_000L,
            op = "message",
            payloadObj = payloadNoReply,
        )
        assertTrue(cleanPlain.isNull("in_reply_to"))

        // Literal "null" / non-string in_reply_to falls back cleanly, bad floor_number omitted, JSON null body safe
        val payloadDirty = JSONObject()
            .put("op", "message")
            .put("source", JSONObject.NULL)
            .put("in_reply_to", "null")
            .put("floor_number", "not_a_number")
            .put("recipients", org.json.JSONArray().put("conv:dev:antigravity:demo-1").put(123).put(JSONObject.NULL))
            .put("body", JSONObject.NULL)
            .put(
                "meta",
                JSONObject().put(
                    "reply_preview",
                    JSONObject().put("msg_id", "msg_safe_fallback").put("excerpt", "安全摘要")
                )
            )
        val cleanDirty = CloudRelay5gTransport.buildCleanRelayMessageJson(
            msgId = "msg_dirty_5",
            dedupeKey = "catlink_demo_5",
            targetEntity = "conv:dev:antigravity:demo-1",
            fromPeer = "P_dev_catlink_bridge",
            fromMachine = "dev",
            originKind = "human_owner",
            createdAtMs = 1_760_000_008_000L,
            op = "message",
            payloadObj = payloadDirty,
        )
        assertEquals("msg_safe_fallback", cleanDirty.optString("in_reply_to", ""))
        assertEquals("P_dev_catlink_bridge", cleanDirty.optString("source", ""))
        assertEquals("", cleanDirty.optString("body", "BAD"))
        assertFalse(cleanDirty.has("floor_number"))
        assertEquals(1, cleanDirty.optJSONArray("recipients")?.length())
    }

    @Test
    fun v0921BoundedDownloadAndLanTimeoutsPreventFiveMinuteStall() {
        val mib = 1024L * 1024L

        // 1. 5G export-bundle timeouts scale by expected size instead of flat 120s
        assertEquals(15_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(7_293L, isThumb = true))
        assertEquals(22_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(7_293L, isThumb = false))
        assertEquals(22_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(1L * mib, isThumb = false))
        assertEquals(35_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(4L * mib, isThumb = false))
        assertEquals(55_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(8L * mib, isThumb = false))
        assertEquals(60_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(0L, isThumb = false))
        assertEquals(75_000L, CloudRelay5gTransport.computeExportBundleTimeoutMs(64L * mib, isThumb = false))

        // 2. Direct LAN per-request readTimeout bounds frozen local gateway stalls (~25s for small files/JSON)
        assertEquals(
            25_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("GET", "/api/v1/files/f_abc", expectedBytesHint = 7_293L)
        )
        assertEquals(
            45_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("GET", "/api/v1/files/f_abc", expectedBytesHint = 10L * mib)
        )
        assertEquals(
            60_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("GET", "/api/v1/files/f_abc", expectedBytesHint = 0L)
        )
        assertEquals(
            25_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("POST", "/api/v1/files/upload", contentLength = 2_491L)
        )
        assertEquals(
            45_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("POST", "/api/v1/files/upload", contentLength = 12L * mib)
        )
        assertEquals(
            120_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("POST", "/api/v1/files/uploads/up_1/complete", contentLength = 64L)
        )
        assertEquals(
            25_000L,
            CatLinkNativeHelpers.computeLanRequestReadTimeoutMs("POST", "/api/v1/messages", contentLength = 512L)
        )

        // 3. Timeout chain detector catches direct & wrapped SocketTimeoutException / TimeoutException
        assertTrue(CatLinkNativeHelpers.isTimeoutExceptionChain(java.net.SocketTimeoutException("timeout")))
        assertTrue(
            CatLinkNativeHelpers.isTimeoutExceptionChain(
                RuntimeException("wrapper", java.util.concurrent.TimeoutException("rpc timeout"))
            )
        )
        assertFalse(CatLinkNativeHelpers.isTimeoutExceptionChain(java.io.IOException("connection reset")))
        assertFalse(CatLinkNativeHelpers.isTimeoutExceptionChain(null))
    }
}
