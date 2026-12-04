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
}
