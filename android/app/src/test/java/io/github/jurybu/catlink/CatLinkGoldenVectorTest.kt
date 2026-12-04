package io.github.jurybu.catlink

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Base64

/**
 * Bit-for-bit interoperability verification against frozen backend Golden Vectors
 * (mcps/cloud-relay/docs/catlink-golden-vectors.json, schema: catlink-relay-golden-v1).
 */
class CatLinkGoldenVectorTest {

    @Test
    fun matchesFrozenGoldenVectorsBitForBit() {
        val clusterSecret = "demo-catlink-golden-secret-32-bytes-000000"
        val authToken = "demo-catlink-app-token-00000000"

        // 1. Wire preface CRLY\x01
        assertEquals("43524c5901", CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.WIRE_PREFACE))

        // 2. Handshake HMAC-SHA256
        val authHmac = CatLinkRelayCrypto.computeAuthHmac(
            clusterSecret = clusterSecret,
            challenge = "0123456789abcdef0123456789abcdef",
            peerId = "P_owner_mobile_demo",
            machineId = "android_demo",
            role = "client",
            timestampMs = 1796390400000L,
        )
        assertEquals(
            "a0688980959afffed41ad997ad31f8378f327f3cb98e5f62ec45798f930b866a",
            authHmac
        )

        // 3. AEAD ChaCha20-Poly1305 (RFC 8439, pure Kotlin API 26+)
        val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, "P_owner")
        assertEquals(
            "14550155bbc165c3b9302447e5bb966e8d52448cbc29bde7beec7da678ffa3f6",
            CatLinkRelayCrypto.toHex(key)
        )

        val aad = CatLinkRelayCrypto.buildEnvelopeAad(
            msgId = "msg_golden_0001",
            fromPeer = "P_owner_mobile_demo",
            targetEntity = "P_owner",
            originKind = "human_owner",
            createdAtMs = 1796390400000L,
        )
        assertEquals(
            "CAT-ENV-V1|msg_golden_0001|P_owner_mobile_demo|P_owner|human_owner|1796390400000",
            String(aad, Charsets.UTF_8)
        )

        val plaintextJson =
            """{"op":"message","body":"你好猫猫连线 CatLink 🐾","sender_display":{"title":"主人","host":"catlink_android","machine_id":"android_demo"}}"""
        val plaintextBytes = plaintextJson.toByteArray(Charsets.UTF_8)
        assertEquals(
            "dafadaf44466bfece679c3a2a7df66684716248e3c0922f88cabea5b195193d9",
            CatLinkRelayCrypto.sha256Hex(plaintextBytes)
        )

        val nonce = CatLinkRelayCrypto.fromHex("00112233445566778899aabb")
        val encrypted = CatLinkRelayCrypto.chacha20Poly1305Encrypt(key, nonce, plaintextBytes, aad)
        val expectedB64 =
            "pfZAVsthSFuOFhHlss2O3YPq0jZbWHUq9u7tfpQPhwkYSpfXbOlm0bmwyJKWxn+6TaH7vPZGKanU8/5DHjig4GaAk5F5NczMCSbW5vF7g+LBDDMOR7Ay0ZMwrRT4CAILIaw+nS8RhD6hwszF0IAb7ILc8EnKkBXYDRdgFrzeLKTt/xx37ZwjlOXEy7XKJzQKhYyi7MenDPFfPedCkzLAn1Fe"
        assertEquals(expectedB64, Base64.getEncoder().encodeToString(encrypted))

        val decrypted = CatLinkRelayCrypto.chacha20Poly1305Decrypt(key, nonce, encrypted, aad)
        assertArrayEquals(plaintextBytes, decrypted)

        // 4. 5-byte wire frame encoding (PING)
        val pingFrame = CatLinkRelayCrypto.encodeWireFrame(
            6,
            """{"ts_ms":1796390400000}""".toByteArray(Charsets.UTF_8)
        )
        assertEquals(
            "06000000177b2274735f6d73223a313739363339303430303030307d",
            CatLinkRelayCrypto.toHex(pingFrame)
        )

        // 5. 5G catlink_rpc token_proof v1 (legacy) & v2 (anti-replay hardened)
        assertEquals(
            "b0a13a09d848a32e7e2bc1ff60606d8addd8645705ccbf0811ec4da9069e0322",
            CatLinkRelayCrypto.computeRpcTokenProof(authToken, "rpc_golden_0001")
        )
        assertEquals(
            "704cf87050db4d783c7b17ac0ce1866384d4c4b3bbb79dd33575cbbe7315e980",
            CatLinkRelayCrypto.computeRpcTokenProofV2(
                authToken = authToken,
                reqId = "rpc_golden_0001",
                tsMs = 1796390400000L,
                method = "GET",
                path = "/api/v1/directory",
                query = mapOf("refresh" to "1"),
                body = null,
                replyEntity = "P_owner",
            )
        )
    }

    @Test
    fun decompressesLz4SizePrependedWithOverlappingRleAndVerifiesSha256() {
        // Plaintext: "ABCD" + 16 copies of "ABCD" (20 bytes total) encoded as 1 LZ4 sequence:
        // header LE 20 = [0x14, 0, 0, 0]; token = (4 << 4) | (16 - 4) = 0x4C; literals "ABCD"; offset LE 4 = [0x04, 0x00]
        val expected = "ABCDABCDABCDABCDABCD".toByteArray(Charsets.UTF_8)
        val lz4 = byteArrayOf(
            0x14, 0x00, 0x00, 0x00,
            0x4c,
            'A'.code.toByte(), 'B'.code.toByte(), 'C'.code.toByte(), 'D'.code.toByte(),
            0x04, 0x00,
        )
        val decoded = CatLinkRelayCrypto.decompressEnvelopePayload(
            decrypted = lz4,
            compression = "lz4",
            expectedPlainSha256 = CatLinkRelayCrypto.sha256Hex(expected),
        )
        assertArrayEquals(expected, decoded)
    }
}
