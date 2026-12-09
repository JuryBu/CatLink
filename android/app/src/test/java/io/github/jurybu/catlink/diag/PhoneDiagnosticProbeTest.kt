package io.github.jurybu.catlink.diag

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

class PhoneDiagnosticProbeTest {

    private fun independentSha256Hex(text: String): String {
        return MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { String.format(Locale.ROOT, "%02x", it.toInt() and 0xFF) }
    }

    private fun independentHmacSha256Hex(secret: String, msg: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(msg.toByteArray(Charsets.UTF_8))
            .joinToString("") { String.format(Locale.ROOT, "%02x", it.toInt() and 0xFF) }
    }

    private fun buildSignedDiagMeta(
        authToken: String,
        requestId: String,
        fromMachine: String,
        dnsHosts: List<String>,
        requestedAtMs: Long,
        useLegacyFieldOnly: Boolean = false,
        explicitNullV2: Boolean = false,
    ): JSONObject {
        val hostsJson = dnsHosts.joinToString(",", prefix = "[", postfix = "]") { h ->
            "\"${h.replace("\\", "\\\\").replace("\"", "\\\"")}\""
        }
        val canonical = """{"dns_hosts":$hostsJson,"from_machine":"$fromMachine","requested_at_ms":$requestedAtMs}"""
        val digest = independentSha256Hex(canonical)
        val proof = independentHmacSha256Hex(
            authToken,
            "catlink-sync-v2|catlink_phone_diag_request|phone_diag|$requestId|$digest",
        )
        val hostsArr = JSONArray()
        for (h in dnsHosts) hostsArr.put(h)
        val meta = JSONObject()
            .put("request_id", requestId)
            .put("from_machine", fromMachine)
            .put("dns_hosts", hostsArr)
            .put("requested_at_ms", requestedAtMs)
        if (useLegacyFieldOnly) {
            if (explicitNullV2) meta.put("sync_proof_v2", JSONObject.NULL)
            meta.put("sync_proof", proof)
        } else {
            meta.put("sync_proof_v2", proof)
            meta.put("sync_proof", proof)
        }
        return meta
    }

    @Test
    fun verifyDiagRequestProofAcceptsValidProofIncludingEmptyDnsHostsAndRejectsTampering() {
        val token = "test_diag_auth_token_0123456789abcdef"
        val reqId = "pdiag_2026_abcd1234"
        val ts = 1_765_000_000_000L

        // Positive case 1: custom dns_hosts list
        val validMeta = buildSignedDiagMeta(
            authToken = token,
            requestId = reqId,
            fromMachine = "development",
            dnsHosts = listOf("dns.alidns.com", "github.com"),
            requestedAtMs = ts,
        )
        assertTrue(PhoneDiagnosticProbe.verifyDiagRequestProof(token, validMeta))

        // Positive case 2: empty dns_hosts list must NOT silently inject DEFAULT_DNS_HOSTS before verification
        val emptyHostsMeta = buildSignedDiagMeta(
            authToken = token,
            requestId = "pdiag_empty_hosts",
            fromMachine = "training",
            dnsHosts = emptyList(),
            requestedAtMs = ts,
        )
        assertTrue(PhoneDiagnosticProbe.verifyDiagRequestProof(token, emptyHostsMeta))

        // Positive case 3: fallback to sync_proof when sync_proof_v2 is absent or explicit JSON null
        val legacyFieldMeta = buildSignedDiagMeta(
            authToken = token,
            requestId = "pdiag_legacy_field",
            fromMachine = "development",
            dnsHosts = listOf("example.com"),
            requestedAtMs = ts,
            useLegacyFieldOnly = true,
            explicitNullV2 = true,
        )
        assertTrue(PhoneDiagnosticProbe.verifyDiagRequestProof(token, legacyFieldMeta))

        // Negative case 0: oversized dns_hosts array (> 32 entries) must be rejected upfront
        val hugeHosts = JSONArray()
        for (i in 0 until 40) hugeHosts.put("h$i.example.com")
        val hugeMeta = JSONObject()
            .put("request_id", "pdiag_huge")
            .put("from_machine", "development")
            .put("dns_hosts", hugeHosts)
            .put("requested_at_ms", ts)
        assertNull(PhoneDiagnosticProbe.parseDiagRequest(hugeMeta))

        // Negative case 1: tampered dns_hosts
        val tamperedHosts = JSONObject(validMeta.toString())
            .put("dns_hosts", JSONArray().put("dns.alidns.com").put("evil.example"))
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof(token, tamperedHosts))

        // Negative case 2: injected illegal host into dns_hosts must still fail verification
        val injectedHosts = JSONObject(validMeta.toString())
            .put("dns_hosts", JSONArray().put("dns.alidns.com").put("github.com").put("bad;host"))
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof(token, injectedHosts))

        // Negative case 3: tampered from_machine
        val tamperedMachine = JSONObject(validMeta.toString()).put("from_machine", "training")
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof(token, tamperedMachine))

        // Negative case 4: tampered request_id
        val tamperedReqId = JSONObject(validMeta.toString()).put("request_id", "pdiag_tampered")
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof(token, tamperedReqId))

        // Negative case 5: tampered requested_at_ms
        val tamperedTs = JSONObject(validMeta.toString()).put("requested_at_ms", ts + 1L)
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof(token, tamperedTs))

        // Negative case 6: wrong or blank authToken
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof("wrong_token", validMeta))
        assertFalse(PhoneDiagnosticProbe.verifyDiagRequestProof("", validMeta))

        // Missing request_id returns null in parseDiagRequest
        assertNull(PhoneDiagnosticProbe.parseDiagRequest(JSONObject().put("from_machine", "dev")))
    }

    @Test
    fun sanitizeDnsHostsNormalizesDeduplicatesCapsAt16AndRejectsInjection() {
        // Empty input preserves empty list (never injects defaults)
        assertTrue(PhoneDiagnosticProbe.sanitizeDnsHosts(emptyList()).isEmpty())

        val noisy = listOf(
            "  DNS.AliDNS.com ",
            "github.com",
            "dns.alidns.com", // duplicate after lowercase
            "bad host with space",
            "evil.com;rm -rf /",
            "https://github.com/path",
            "host\nnewline.com",
            "a".repeat(254), // exceeds 253 char limit
            "valid_sub-1.example.org",
            "",
        )
        val sanitized = PhoneDiagnosticProbe.sanitizeDnsHosts(noisy)
        assertEquals(listOf("dns.alidns.com", "github.com", "valid_sub-1.example.org"), sanitized)

        // Cap at 16 unique valid entries
        val twentyHosts = (1..20).map { "node-$it.example.test" }
        val capped = PhoneDiagnosticProbe.sanitizeDnsHosts(twentyHosts)
        assertEquals(16, capped.size)
        assertEquals("node-1.example.test", capped.first())
        assertEquals("node-16.example.test", capped.last())
    }

    @Test
    fun buildProbeUploadBodyJsonSetsRequiredFieldsFallbacksAndRedactsSecrets() {
        val probe = JSONObject()
            .put("collected_at_ms", 1_765_000_000_123L)
            .put("network", JSONObject().put("has_wifi", true))

        val rawLogs = buildString {
            appendLine("[INFO] Authorization: Bearer test_secret_bearer_token_1234567890")
            appendLine("[INFO] pairing catlink://p2?token=test_pair_secret_9876543210")
            appendLine("[INFO] auth_token=test_inline_secret_value normal_line")
        }

        val withReqIdStr = PhoneDiagnosticProbe.buildProbeUploadBodyJson(
            deviceId = "and_test123456",
            appVersion = "0.5.5",
            versionCode = 26,
            sdkInt = 35,
            model = "TestPhone",
            requestId = "pdiag_req_42",
            probe = probe,
            recentLogsTail = rawLogs,
        )
        val obj = JSONObject(withReqIdStr)
        assertEquals("pdiag_req_42", obj.getString("request_id"))
        assertEquals("and_test123456", obj.getString("device_id"))
        assertEquals("android", obj.getString("platform"))
        assertEquals("0.5.5", obj.getString("app_version"))
        assertEquals(26, obj.getInt("version_code"))
        assertEquals(35, obj.getInt("sdk"))
        assertEquals("TestPhone", obj.getString("model"))
        assertEquals("phone_diag_pdiag_req_42", obj.getString("reason"))
        assertNotNull(obj.optJSONObject("probe"))
        assertTrue(obj.getJSONObject("probe").getJSONObject("network").getBoolean("has_wifi"))

        val logs = obj.getString("logs")
        assertFalse("Bearer token must be redacted", logs.contains("test_secret_bearer_token_1234567890"))
        assertFalse("Pairing URI secret must be redacted", logs.contains("test_pair_secret_9876543210"))
        assertFalse("auth_token must be redacted", logs.contains("test_inline_secret_value"))
        assertTrue("Redacted marker expected", logs.contains("[REDACTED]"))

        // Empty requestId & empty logs fallback
        val selfBody = JSONObject(
            PhoneDiagnosticProbe.buildProbeUploadBodyJson(
                deviceId = "and_test123456",
                appVersion = "0.5.5",
                versionCode = 26,
                sdkInt = 35,
                model = "TestPhone",
                requestId = "   ",
                probe = probe,
                recentLogsTail = "   \n ",
            )
        )
        assertEquals("", selfBody.getString("request_id"))
        assertEquals("phone_diag_self", selfBody.getString("reason"))
        assertEquals("(phone diagnostic probe)", selfBody.getString("logs"))
    }
}
