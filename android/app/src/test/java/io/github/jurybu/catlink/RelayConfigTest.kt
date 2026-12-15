package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayConfigTest {

    @Test
    fun parsesMultiEndpointAndSingleUrlConfigs() {
        val raw = """
            {
              "endpoints": [
                {
                  "url": "https://198.51.100.10:443/",
                  "sni": "catrelay-v1.internal",
                  "cert_sha256": "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
                  "label": "Cloud Primary"
                }
              ],
              "auth_token": "demo-token-123",
              "muted_entities": ["L_board_quiet"],
              "notifications_enabled": true
            }
        """.trimIndent()
        val parsed = ConnectionConfig.fromJsonString(raw)
        assertEquals(1, parsed.endpoints.size)
        assertEquals("https://198.51.100.10:443", parsed.endpoints[0].url)
        assertEquals("catrelay-v1.internal", parsed.endpoints[0].sni)
        assertEquals(64, parsed.endpoints[0].certSha256.length)
        assertTrue(parsed.mutedEntities.contains("L_board_quiet"))
        assertEquals("demo-token-123", parsed.authToken)
    }

    @Test
    fun verifiesCertificateFingerprintMatching() {
        val sample = "catlink-cert-bytes".toByteArray()
        val digest = PinnedTlsClientFactory.sha256Hex(sample)
        assertEquals(64, digest.length)
        assertTrue(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, digest.uppercase()))
        assertFalse(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, "0".repeat(64)))
        assertFalse(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, "too-short"))
    }

    @Test
    fun preservesTlsSchemeForCloudRpcEndpoints() {
        assertEquals("tls://198.51.100.10:443", ConnectionConfig.normalizeBaseUrl("tls://198.51.100.10:443/"))
        assertEquals("https://192.0.2.5:19843", ConnectionConfig.normalizeBaseUrl("https://192.0.2.5:19843/"))
        assertEquals("http://127.0.0.1:19800", ConnectionConfig.normalizeBaseUrl("http://127.0.0.1:19800/"))
    }

    @Test
    fun persistsEndpointNodeIdAcrossJsonRoundTrip() {
        val raw = """
            {
              "endpoints": [
                {
                  "url": "tls://198.51.100.20:443",
                  "sni": "catrelay-v1.internal",
                  "cert_sha256": "${"a".repeat(64)}",
                  "label": "Cloud Node A",
                  "mode": "cloud_rpc",
                  "node_id": "cloud-sh-1"
                }
              ],
              "auth_token": "demo-token-456",
              "cluster_secret": "demo-secret-789"
            }
        """.trimIndent()
        val parsed = ConnectionConfig.fromJsonString(raw)
        assertEquals(1, parsed.endpoints.size)
        assertEquals("cloud-sh-1", parsed.endpoints[0].nodeId)

        val roundTripped = ConnectionConfig.fromJsonString(parsed.toJsonString())
        assertEquals(1, roundTripped.endpoints.size)
        assertEquals("cloud-sh-1", roundTripped.endpoints[0].nodeId)
        assertEquals("cloud_rpc", roundTripped.endpoints[0].mode)
    }

    @Test
    fun extractsLightNotifyPrefsFromUiJsonWithSafeDefaults() {
        val uiJson = """
            {
              "global_notify_mode": "dnd",
              "sound_enabled": false,
              "show_notif_preview": false,
              "entity_notify_modes": {
                "L_board_alpha": "quiet",
                "P_agent_beta": "notify"
              },
              "custom_wallpaper_data_url": "data:image/png;base64,AAAA"
            }
        """.trimIndent()
        val prefs = RelayConfigStore.extractLightNotifyPrefsFromUiJson(uiJson)
        assertEquals("dnd", prefs.globalNotifyMode)
        assertFalse(prefs.soundEnabled)
        assertFalse(prefs.showPreview)
        assertEquals("quiet", prefs.entityNotifyModeFor("L_board_alpha"))
        assertEquals("notify", prefs.entityNotifyModeFor("P_agent_beta"))
        assertEquals("notify", prefs.entityNotifyModeFor("P_unknown"))

        val defaults = RelayConfigStore.extractLightNotifyPrefsFromUiJson("{not-valid-json")
        assertEquals("normal", defaults.globalNotifyMode)
        assertTrue(defaults.soundEnabled)
        assertTrue(defaults.showPreview)
        assertEquals("notify", defaults.entityNotifyModeFor("L_any"))
    }

    @Test
    fun detectsV3SecretlessTransportConfigChanges() {
        val base = ConnectionConfig(
            endpoints = listOf(
                RelayEndpoint(
                    url = "tls://198.51.100.10:443",
                    sni = "catrelay-v1.internal",
                    certSha256 = "a".repeat(64),
                    mode = "cloud_rpc",
                    nodeId = "node-sh-1",
                )
            ),
            authToken = "tok-v3",
            clusterSecret = "",
            protocolVersion = 3,
            domainId = "dom_10ba682c8ad13513",
            tenantUid = "u_d387d82e37c076211137",
            bridgePeerId = "P_alice_catlink_bridge",
        )
        assertFalse(base.hasTransportConfigChanged(base.copy()))
        assertTrue(base.hasTransportConfigChanged(base.copy(protocolVersion = 2)))
        assertTrue(base.hasTransportConfigChanged(base.copy(domainId = "dom_0000000000000001")))
        assertTrue(base.hasTransportConfigChanged(base.copy(tenantUid = "u_00000000000000000001")))
        assertTrue(base.hasTransportConfigChanged(base.copy(bridgePeerId = "P_bob_catlink_bridge")))
        // Non-transport fields must not trigger unnecessary reconnect
        assertFalse(base.hasTransportConfigChanged(base.copy(notificationsEnabled = false, mutedEntities = setOf("L_quiet"))))
    }
}
