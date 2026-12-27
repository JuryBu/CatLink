package io.github.jurybu.catlink.adb

import io.github.jurybu.catlink.CatLinkRelayCrypto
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

class AdbAuthorizationStateTest {

    private fun independentHmacSha256Hex(secret: String, msg: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(msg.toByteArray(Charsets.UTF_8))
            .joinToString("") { String.format(Locale.ROOT, "%02x", it.toInt() and 0xFF) }
    }

    private fun independentSha256Hex(text: String): String {
        return MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { String.format(Locale.ROOT, "%02x", it.toInt() and 0xFF) }
    }

    private fun sampleAuthMeta(
        authToken: String,
        sessionId: String = "adb_m9z1_a1b2c3d4e5f6",
        requesterMachine: String = "development",
        purpose: String = "Debug layout issue",
        mode: String = "connect",
        durationSec: Int = 900,
        requestedAtMs: Long = 1_765_000_000_000L,
        expiresAtMs: Long = 1_765_000_180_000L,
    ): JSONObject {
        // Independently build canonical JSON matching remote-adb.mjs:581-593 sorted key order
        val canonical = """{"duration_sec":$durationSec,"mode":"$mode","purpose":"$purpose","requested_at_ms":$requestedAtMs,"requester_machine":"$requesterMachine"}"""
        val digest = independentSha256Hex(canonical)
        val proof = independentHmacSha256Hex(
            authToken,
            "catlink-sync-v2|catlink_adb_auth_request|adb|$sessionId|$digest",
        )
        val pin = "ab".repeat(32)
        val node = JSONObject()
            .put("node_id", "relay-a")
            .put("host", "203.0.113.10")
            .put("port", 443)
            .put("sni", "catremote-v1.internal")
            .put("cert_sha256", pin)
            .put("priority", 10)
        return JSONObject()
            .put("session_id", sessionId)
            .put("requester_machine", requesterMachine)
            .put("purpose", purpose)
            .put("mode", mode)
            .put("duration_sec", durationSec)
            .put("requested_at_ms", requestedAtMs)
            .put("expires_at_ms", expiresAtMs)
            .put("ticket", "signed.host.ticket")
            .put(
                "relay",
                JSONObject()
                    .put("sni", "catremote-v1.internal")
                    .put("nodes", JSONArray().put(node)),
            )
            .put("sync_proof_v2", proof)
            .put("sync_proof", proof)
    }

    @Test
    fun verifyAuthRequestProofAndRevokedProofMatchNodeRemoteAdbFormulaByteForByte() {
        val token = "test_adb_auth_token_abcdef0123456789"
        val validMeta = sampleAuthMeta(token)

        // Independent formula must match CatLinkRelayCrypto and verifyAuthRequestProof
        assertTrue(AdbAuthProtocol.verifyAuthRequestProof(token, validMeta))

        // Tamper each signed field individually -> all must fail
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("requester_machine", "training"),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("purpose", "Tampered"),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("mode", "pair"),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("duration_sec", 3600),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("requested_at_ms", 1_765_000_000_001L),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyAuthRequestProof(
                token,
                JSONObject(validMeta.toString()).put("session_id", "adb_other_123456"),
            )
        )
        assertFalse(AdbAuthProtocol.verifyAuthRequestProof("wrong_token", validMeta))
        assertFalse(AdbAuthProtocol.verifyAuthRequestProof("", validMeta))

        // Revoked proof matching remote-adb.mjs:359-368
        val sid = "adb_m9z1_a1b2c3d4e5f6"
        val reason = "duration_expired"
        val revokedAtMs = 1_765_000_900_000L
        val revokeCanonical = """{"reason":"$reason","revoked_at_ms":$revokedAtMs}"""
        val revokeProof = independentHmacSha256Hex(
            token,
            "catlink-sync-v2|catlink_adb_revoked|adb|$sid|${independentSha256Hex(revokeCanonical)}",
        )
        val cryptoProof = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = token,
            op = AdbAuthProtocol.OP_ADB_REVOKED,
            entityId = "adb",
            versionToken = sid,
            payloadFields = mapOf("reason" to reason, "revoked_at_ms" to revokedAtMs),
        )
        assertEquals(revokeProof, cryptoProof)

        val revokeMeta = JSONObject()
            .put("session_id", sid)
            .put("reason", reason)
            .put("revoked_at_ms", revokedAtMs)
            .put("sync_proof_v2", revokeProof)
        assertTrue(AdbAuthProtocol.verifyRevokedProof(token, revokeMeta))
        assertFalse(
            AdbAuthProtocol.verifyRevokedProof(
                token,
                JSONObject(revokeMeta.toString()).put("reason", "revoked_by_user"),
            )
        )
        assertFalse(
            AdbAuthProtocol.verifyRevokedProof(
                token,
                JSONObject(revokeMeta.toString()).put("revoked_at_ms", revokedAtMs + 10L),
            )
        )
        assertFalse(AdbAuthProtocol.verifyRevokedProof("wrong_token", revokeMeta))
    }

    @Test
    fun parseAuthRequestValidatesNodesClampsDurationAndNormalizesMode() {
        val token = "test_token"
        val meta = sampleAuthMeta(token, mode = "PAIR", durationSec = 99999)
        val parsed = AdbAuthProtocol.parseAuthRequest(meta)
        assertNotNull(parsed)
        assertEquals("pair", parsed!!.mode)
        assertEquals(AdbAuthProtocol.MAX_DURATION_SEC, parsed.durationSec)
        assertEquals(1, parsed.relayNodes.size)

        // Duration below min is clamped to 60
        val shortMeta = sampleAuthMeta(token, mode = "invalid_mode", durationSec = 5)
        val parsedShort = AdbAuthProtocol.parseAuthRequest(shortMeta)
        assertNotNull(parsedShort)
        assertEquals("connect", parsedShort!!.mode)
        assertEquals(AdbAuthProtocol.MIN_DURATION_SEC, parsedShort.durationSec)

        // Relay with only unpinned / malformed nodes must be rejected
        val noValidNodes = JSONObject(meta.toString())
        noValidNodes.getJSONObject("relay").put(
            "nodes",
            JSONArray().put(
                JSONObject()
                    .put("node_id", "bad")
                    .put("host", "203.0.113.10")
                    .put("port", 443)
                    .put("sni", "catremote-v1.internal")
                    .put("cert_sha256", "short_pin")
            ),
        )
        assertNull(AdbAuthProtocol.parseAuthRequest(noValidNodes))
    }

    @Test
    fun stateMachinePreventsApprovalBypassEnforcesExpiryAndCleansUpOnRevoke() {
        val sm = AdbSessionStateMachine()
        val baseNow = 1_765_000_000_000L
        val req = AdbAuthProtocol.parseAuthRequest(
            sampleAuthMeta(
                authToken = "test_token",
                requestedAtMs = baseNow,
                expiresAtMs = baseNow + 180_000L,
            )
        )!!

        // Cannot bypass PENDING_APPROVAL directly from IDLE
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())
        val bypassApprove = sm.beginApproval(req.sessionId, nowMs = baseNow + 1_000L)
        assertFalse(bypassApprove.first.ok)
        assertNull(bypassApprove.second)
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())

        // Cannot jump directly to ACTIVE from IDLE
        val directActive = sm.markActive(
            ActiveAdbSession(
                sessionId = req.sessionId,
                requesterMachine = req.requesterMachine,
                purpose = req.purpose,
                mode = req.mode,
                adbPort = 5555,
                adbPairPort = null,
                relayNodeId = "relay-a",
                connectedAtMs = baseNow,
                expiresAtMs = baseNow + 900_000L,
            ),
            nowMs = baseNow,
        )
        assertFalse(directActive.ok)
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())

        // Incoming request enters PENDING_APPROVAL; duplicate delivery is deduplicated
        val incoming = sm.onIncomingRequest(req, nowMs = baseNow + 100L)
        assertTrue(incoming.ok)
        assertEquals(AdbSessionStatus.PENDING_APPROVAL, sm.currentStatus())
        val dup = sm.onIncomingRequest(req, nowMs = baseNow + 200L)
        assertFalse(dup.ok)
        assertTrue(dup.duplicate)

        // Wrong session_id cannot approve
        assertFalse(sm.beginApproval("adb_wrong_id", nowMs = baseNow + 500L).first.ok)
        assertEquals(AdbSessionStatus.PENDING_APPROVAL, sm.currentStatus())

        // Expired request cannot be approved and transitions back to IDLE
        val expiredAttempt = sm.beginApproval(req.sessionId, nowMs = baseNow + 180_001L)
        assertFalse(expiredAttempt.first.ok)
        assertNull(expiredAttempt.second)
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())
        assertNull(sm.pendingRequest())

        // Replaying the already-expired session_id must be blocked as duplicate
        val expiredReplay = sm.onIncomingRequest(req, nowMs = baseNow + 1_000L)
        assertFalse(expiredReplay.ok)
        assertTrue(expiredReplay.duplicate)

        // Full valid lifecycle with a fresh session_id: IDLE -> PENDING_APPROVAL -> CONNECTING -> ACTIVE -> revoke -> IDLE
        val req2 = req.copy(sessionId = "adb_fsm_02")
        assertTrue(sm.onIncomingRequest(req2, nowMs = baseNow + 1_000L).ok)
        val (beginRes, approvedReq) = sm.beginApproval(req2.sessionId, nowMs = baseNow + 2_000L)
        assertTrue(beginRes.ok)
        assertNotNull(approvedReq)
        assertEquals(AdbSessionStatus.CONNECTING, sm.currentStatus())
        assertNull(sm.pendingRequest())
        assertEquals(req2.sessionId, sm.connectingRequest()?.sessionId)

        val activeObj = ActiveAdbSession(
            sessionId = req2.sessionId,
            requesterMachine = req2.requesterMachine,
            purpose = req2.purpose,
            mode = req2.mode,
            adbPort = 39811,
            adbPairPort = null,
            relayNodeId = "relay-a",
            connectedAtMs = baseNow + 3_000L,
            expiresAtMs = baseNow + 903_000L,
            localPort = 54321,
        )
        assertTrue(sm.markActive(activeObj, nowMs = baseNow + 3_000L).ok)
        assertEquals(AdbSessionStatus.ACTIVE, sm.currentStatus())
        assertEquals(39811, sm.activeSession()?.adbPort)

        // Revoking a mismatched session_id must NOT disturb active session
        assertFalse(sm.revoke("adb_unrelated_id", "test", nowMs = baseNow + 4_000L).ok)
        assertEquals(AdbSessionStatus.ACTIVE, sm.currentStatus())

        // Revoking matching session_id resets completely to IDLE
        assertTrue(sm.revoke(req2.sessionId, "user_revoked", nowMs = baseNow + 5_000L).ok)
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())
        assertNull(sm.activeSession())
        assertNull(sm.pendingRequest())

        // Deny transitions PENDING_APPROVAL cleanly to IDLE
        val req3 = req.copy(sessionId = "adb_fsm_03")
        assertTrue(sm.onIncomingRequest(req3, nowMs = baseNow + 6_000L).ok)
        assertTrue(sm.deny(req3.sessionId, "user_denied", nowMs = baseNow + 6_500L).ok)
        assertEquals(AdbSessionStatus.IDLE, sm.currentStatus())
        assertNull(sm.pendingRequest())
    }

    @Test
    fun wirelessAdbDiscoveryPortPriorityAndLocalAddressFilter() {
        assertFalse(WirelessAdbDiscovery.isValidAdbPort(0))
        assertFalse(WirelessAdbDiscovery.isValidAdbPort(80))
        assertFalse(WirelessAdbDiscovery.isValidAdbPort(1023))
        assertTrue(WirelessAdbDiscovery.isValidAdbPort(1024))
        assertTrue(WirelessAdbDiscovery.isValidAdbPort(5555))
        assertTrue(WirelessAdbDiscovery.isValidAdbPort(41234))
        assertTrue(WirelessAdbDiscovery.isValidAdbPort(65535))
        assertFalse(WirelessAdbDiscovery.isValidAdbPort(65536))

        // Connect port priority: preferred -> discovered mDNS -> 5555 -> null
        assertEquals(
            43210,
            WirelessAdbDiscovery.pickBestAdbConnectPort(
                discoveredConnectPorts = listOf(37891, 39000),
                tcpip5555Open = true,
                preferredPort = 43210,
            ),
        )
        assertEquals(
            37891,
            WirelessAdbDiscovery.pickBestAdbConnectPort(
                discoveredConnectPorts = listOf(80, 37891, 39000),
                tcpip5555Open = true,
                preferredPort = 0,
            ),
        )
        assertEquals(
            5555,
            WirelessAdbDiscovery.pickBestAdbConnectPort(
                discoveredConnectPorts = emptyList(),
                tcpip5555Open = true,
                preferredPort = 0,
            ),
        )
        assertNull(
            WirelessAdbDiscovery.pickBestAdbConnectPort(
                discoveredConnectPorts = emptyList(),
                tcpip5555Open = false,
                preferredPort = 0,
            ),
        )

        // Pair port priority: preferred -> discovered mDNS -> null
        assertEquals(
            41999,
            WirelessAdbDiscovery.pickBestAdbPairPort(listOf(38888), preferredPort = 41999),
        )
        assertEquals(
            38888,
            WirelessAdbDiscovery.pickBestAdbPairPort(listOf(100, 38888), preferredPort = 0),
        )
        assertNull(WirelessAdbDiscovery.pickBestAdbPairPort(emptyList(), preferredPort = 0))

        // Local device address filter blocks other phones on the same Wi-Fi LAN
        val localIps = setOf("198.51.100.21", "fe80::1234:5678%wlan0")
        assertTrue(WirelessAdbDiscovery.isLocalDeviceAddress("127.0.0.1", localIps))
        assertTrue(WirelessAdbDiscovery.isLocalDeviceAddress("::1", localIps))
        assertTrue(WirelessAdbDiscovery.isLocalDeviceAddress("localhost", localIps))
        assertTrue(WirelessAdbDiscovery.isLocalDeviceAddress("198.51.100.21", localIps))
        assertTrue(WirelessAdbDiscovery.isLocalDeviceAddress("[fe80::1234:5678%wlan0]", localIps))
        assertFalse(WirelessAdbDiscovery.isLocalDeviceAddress("198.51.100.99", localIps))
        assertFalse(WirelessAdbDiscovery.isLocalDeviceAddress("", localIps))
        assertFalse(WirelessAdbDiscovery.isLocalDeviceAddress(null, localIps))
    }

    @Test
    fun syncProofV3VerifiesExpiresTicketAndRelayAndRejectsTampering() {
        val token = "adb_v3_secret_token_0123456789abcdef"
        val meta = sampleAuthMeta(token, sessionId = "adb_v3_test_01")
        val ticket = meta.getString("ticket")
        val ticketSha = independentSha256Hex(ticket)
        val relayCanonical = CatLinkRelayCrypto.canonicalJson(meta.getJSONObject("relay"))
        val canonicalV3 =
            """{"duration_sec":900,"expires_at_ms":1765000180000,"mode":"connect","purpose":"Debug layout issue","relay":$relayCanonical,"requested_at_ms":1765000000000,"requester_machine":"development","ticket_sha256":"$ticketSha"}"""
        val v3Digest = independentSha256Hex(canonicalV3)
        val v3Proof = independentHmacSha256Hex(
            token,
            "catlink-sync-v2|catlink_adb_auth_request|adb|adb_v3_test_01|$v3Digest",
        )
        meta.put("sync_proof_v3", v3Proof)

        assertTrue(AdbAuthProtocol.verifyAuthRequestProof(token, meta))

        // Tampering with ticket must fail v3 proof
        val tamperedTicket = JSONObject(meta.toString()).put("ticket", "attacker_ticket_999")
        assertFalse(AdbAuthProtocol.verifyAuthRequestProof(token, tamperedTicket))

        // Tampering with expires_at_ms must fail v3 proof
        val tamperedExpiry = JSONObject(meta.toString()).put("expires_at_ms", 1_765_099_999_000L)
        assertFalse(AdbAuthProtocol.verifyAuthRequestProof(token, tamperedExpiry))

        // Tampering with relay host IP must fail v3 proof
        val tamperedRelay = JSONObject(meta.toString())
        tamperedRelay.getJSONObject("relay").getJSONArray("nodes").getJSONObject(0).put("host", "198.51.100.66")
        assertFalse(AdbAuthProtocol.verifyAuthRequestProof(token, tamperedRelay))
    }

    @Test
    fun stateMachineBlocksReplayedTerminalSessionsBypassActiveAndSanitizesWebViewState() {
        val token = "adb_replay_secret_token_9876543210"
        val now = 1_765_000_010_000L
        val req = AdbAuthProtocol.parseAuthRequest(
            sampleAuthMeta(token, sessionId = "adb_replay_01", requestedAtMs = now - 2_000L, expiresAtMs = now + 178_000L)
        )!!
        val fsm = AdbSessionStateMachine()
        assertTrue(fsm.onIncomingRequest(req, nowMs = now).ok)

        // Bypass attempt: cannot jump from PENDING_APPROVAL directly to ACTIVE
        val fakeActive = ActiveAdbSession(
            sessionId = req.sessionId,
            requesterMachine = req.requesterMachine,
            purpose = req.purpose,
            mode = req.mode,
            adbPort = 38475,
            adbPairPort = null,
            relayNodeId = "relay-a",
            connectedAtMs = now,
            expiresAtMs = now + 900_000L,
        )
        assertFalse(fsm.markActive(fakeActive, nowMs = now).ok)
        assertEquals(AdbSessionStatus.PENDING_APPROVAL, fsm.currentStatus())

        // Verify sanitized state JSON never leaks ticket, host IP, or cert_sha256
        val sanitized = AdbAuthProtocol.buildSanitizedStateJson(
            status = fsm.currentStatus(),
            pending = fsm.pendingRequest(),
            active = fsm.activeSession(),
            discoveryJson = JSONObject(),
            lastError = null,
            updatedAtMs = now,
            tunnelAlive = false,
        )
        assertFalse("Sanitized JSON must never contain ticket", sanitized.contains(req.ticket))
        assertFalse("Sanitized JSON must never contain relay host IP", sanitized.contains("203.0.113.10"))
        assertFalse("Sanitized JSON must never contain cert_sha256", sanitized.contains("ab".repeat(32)))
        assertTrue(sanitized.contains("relay-a"))

        // After user denies, replaying same session_id (e.g. delayed 5G fanout) must be rejected as duplicate
        assertTrue(fsm.deny(req.sessionId, "user_denied", nowMs = now + 500L).ok)
        val replay = fsm.onIncomingRequest(req, nowMs = now + 1_000L)
        assertFalse(replay.ok)
        assertTrue(replay.duplicate)
        assertEquals(AdbSessionStatus.IDLE, fsm.currentStatus())

        // Stale requested_at_ms (> 5 min old) must be rejected even if expires_at_ms is extended
        val staleReq = AdbAuthProtocol.parseAuthRequest(
            sampleAuthMeta(
                token,
                sessionId = "adb_stale_02",
                requestedAtMs = now - 6 * 60 * 1000L,
                expiresAtMs = now + 60_000L,
            )
        )!!
        assertFalse(fsm.onIncomingRequest(staleReq, nowMs = now).ok)
    }

    @Test
    fun v0925PairAssistArmingUpgradeToPairAndTimeoutHelpers() {
        // 1. Pair code strict 6-digit normalization
        assertEquals("123456", WirelessAdbDiscovery.normalizePairCode("123456"))
        assertEquals("009876", WirelessAdbDiscovery.normalizePairCode(" 009-876 "))
        assertEquals("654321", WirelessAdbDiscovery.normalizePairCode("654 321"))
        assertNull(WirelessAdbDiscovery.normalizePairCode("12345"))
        assertNull(WirelessAdbDiscovery.normalizePairCode("1234567"))
        assertNull(WirelessAdbDiscovery.normalizePairCode("12a456"))
        assertNull(WirelessAdbDiscovery.normalizePairCode(""))
        assertNull(WirelessAdbDiscovery.normalizePairCode(null))

        // 2. Android 7-day adb_allowed_connection_time read-only classifier
        assertFalse(WirelessAdbDiscovery.isAdbAuthTimeoutEnabled(null))
        assertFalse(WirelessAdbDiscovery.isAdbAuthTimeoutEnabled(0L))
        assertTrue(WirelessAdbDiscovery.isAdbAuthTimeoutEnabled(604_800_000L))
        assertEquals(7, WirelessAdbDiscovery.formatAdbAuthTimeoutDays(604_800_000L))
        assertEquals(1, WirelessAdbDiscovery.formatAdbAuthTimeoutDays(86_400_000L))
        assertNull(WirelessAdbDiscovery.formatAdbAuthTimeoutDays(0L))

        // 3. State machine: foreground arming strictly requires pending pair session,
        //    and active connect session can atomically upgrade to a pending pair session
        val token = "adb_v0925_test_token_0123456789"
        val now = 1_765_000_050_000L
        val fsm = AdbSessionStateMachine()
        val connReq = AdbAuthProtocol.parseAuthRequest(
            sampleAuthMeta(
                token,
                sessionId = "adb_conn_exp_01",
                mode = "connect",
                requestedAtMs = now - 1_000L,
                expiresAtMs = now + 179_000L,
            )
        )!!
        assertTrue(fsm.onIncomingRequest(connReq, nowMs = now).ok)
        // Cannot arm pair assist for a connect-mode session
        assertFalse(fsm.armPairAssist(connReq.sessionId, nowMs = now).ok)
        assertFalse(fsm.isPairAssistArmed())

        // Transition connect session to ACTIVE with keyExpiredNeedPair = true
        assertTrue(fsm.beginApproval(connReq.sessionId, nowMs = now + 100L).first.ok)
        val activeExpired = ActiveAdbSession(
            sessionId = connReq.sessionId,
            requesterMachine = connReq.requesterMachine,
            purpose = connReq.purpose,
            mode = "connect",
            adbPort = 38361,
            adbPairPort = null,
            relayNodeId = "relay-a",
            connectedAtMs = now + 500L,
            expiresAtMs = now + 900_500L,
            localPort = 62671,
            autoConnected = false,
            keyExpiredNeedPair = true,
            statusHint = "旧无线调试授权已过期",
        )
        assertTrue(fsm.markActive(activeExpired, nowMs = now + 500L).ok)

        val activeJson = JSONObject(
            AdbAuthProtocol.buildSanitizedStateJson(
                status = fsm.currentStatus(),
                pending = fsm.pendingRequest(),
                active = fsm.activeSession(),
                discoveryJson = JSONObject().put("adb_auth_timeout_ms", 604_800_000L),
                lastError = null,
                updatedAtMs = now + 500L,
                tunnelAlive = true,
                pairAssistActive = fsm.isPairAssistArmed(),
            )
        )
        assertTrue(activeJson.getJSONObject("active_session").getBoolean("key_expired_need_pair"))
        assertFalse(activeJson.getJSONObject("active_session").getBoolean("auto_connected"))
        assertFalse(activeJson.getBoolean("pair_assist_active"))

        // Upgrade active connect session -> pending pair session atomically
        val pairReq = AdbAuthProtocol.parseAuthRequest(
            sampleAuthMeta(
                token,
                sessionId = "adb_pair_upg_02",
                mode = "pair",
                requestedAtMs = now + 1_000L,
                expiresAtMs = now + 181_000L,
            )
        )!!
        // Reject same sessionId & stale requestedAtMs & clamp overly long expiresAtMs on upgrade
        val sameIdPairReq = pairReq.copy(sessionId = connReq.sessionId)
        assertFalse(fsm.replaceActiveWithUpgradedRequest(connReq.sessionId, sameIdPairReq, nowMs = now + 1_200L).ok)
        val stalePairReq = pairReq.copy(sessionId = "adb_pair_stale", requestedAtMs = now - 6 * 60 * 1000L)
        assertFalse(fsm.replaceActiveWithUpgradedRequest(connReq.sessionId, stalePairReq, nowMs = now + 1_200L).ok)

        val longTtlPairReq = pairReq.copy(expiresAtMs = now + 60 * 60 * 1000L)
        assertFalse(fsm.replaceActiveWithUpgradedRequest("adb_wrong_id", longTtlPairReq, nowMs = now + 1_200L).ok)
        assertTrue(fsm.replaceActiveWithUpgradedRequest(connReq.sessionId, longTtlPairReq, nowMs = now + 1_200L).ok)
        assertEquals(AdbSessionStatus.PENDING_APPROVAL, fsm.currentStatus())
        assertEquals("pair", fsm.pendingRequest()?.mode)
        assertTrue((fsm.pendingRequest()?.expiresAtMs ?: Long.MAX_VALUE) <= longTtlPairReq.requestedAtMs + 10 * 60 * 1000L)
        assertNull(fsm.activeSession())

        // Old connect session id is now terminal and cannot be replayed
        assertFalse(fsm.onIncomingRequest(connReq, nowMs = now + 1_300L).ok)

        // Arm foreground pair assist for the upgraded pair session
        assertTrue(fsm.armPairAssist(pairReq.sessionId, nowMs = now + 1_500L).ok)
        assertTrue(fsm.isPairAssistArmed())
        assertTrue(fsm.isPairAssistArmedFor(pairReq.sessionId))
        assertFalse(fsm.isPairAssistArmedFor("adb_other"))

        // Beginning approval clears armed state automatically
        assertTrue(fsm.beginApproval(pairReq.sessionId, nowMs = now + 2_000L).first.ok)
        assertFalse(fsm.isPairAssistArmed())
        assertFalse(fsm.isPairAssistArmedFor(pairReq.sessionId))
    }
}
