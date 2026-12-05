package io.github.jurybu.catlink

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.util.Base64
import java.util.Locale
import java.util.zip.GZIPOutputStream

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

    @Test
    fun cbinV1HeaderAndMultiChunkStreamRoundtrip() {
        val clusterSecret = "demo-catlink-golden-secret-32-bytes-000000"
        val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, "P_owner")
        val baseNonce = CatLinkRelayCrypto.fromHex("00112233445566778899aabb")
        val bundleId = "cb_test_multi_001"

        // 1. Verify exact 30-byte CBIN-V1 header byte layout
        val plainTotalBytes = 700L * 1024L // 716,800 bytes = 256 KiB + 256 KiB + 188 KiB (3 chunks)
        val header = CatLinkRelayCrypto.encodeCbinHeader(
            chunkPlainSize = 262_144,
            plainTotalBytes = plainTotalBytes,
            baseNonce = baseNonce,
        )
        assertEquals(30, header.size)
        assertEquals(
            "4342494e01" + "00" + "00040000" + "00000000000af000" + "00112233445566778899aabb",
            CatLinkRelayCrypto.toHex(header),
        )
        val decodedHeader = CatLinkRelayCrypto.decodeCbinHeader(header)
        assertEquals(0, decodedHeader.flags)
        assertEquals(262_144, decodedHeader.chunkPlainSize)
        assertEquals(plainTotalBytes, decodedHeader.plainTotalBytes)
        assertArrayEquals(baseNonce, decodedHeader.baseNonce)

        // 2. Verify chunk nonce derivation (XOR tail UInt32BE with chunk index) & AAD format
        assertEquals("00112233445566778899aabb", CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 0)))
        assertEquals("00112233445566778899aaba", CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 1)))
        assertEquals("00112233445566778899aab9", CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 2)))
        assertEquals(
            "0011223344556677888bfc8d",
            CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 0x00125636)),
        )
        assertEquals(
            "catlink-bin-v1|cb_test_multi_001|0|0",
            String(CatLinkRelayCrypto.buildCbinChunkAad(bundleId, 0, isLast = false), Charsets.UTF_8),
        )
        assertEquals(
            "catlink-bin-v1|cb_test_multi_001|2|1",
            String(CatLinkRelayCrypto.buildCbinChunkAad(bundleId, 2, isLast = true), Charsets.UTF_8),
        )

        // 3. Multi-chunk 700 KiB streaming encrypt & decrypt roundtrip
        val plaintext = ByteArray(plainTotalBytes.toInt()) { idx -> ((idx * 31 + 17) and 0xff).toByte() }
        val expectedPlainSha = CatLinkRelayCrypto.sha256Hex(plaintext)

        val encryptedOut = ByteArrayOutputStream()
        val encStats = CatLinkRelayCrypto.encryptCbinStream(
            input = ByteArrayInputStream(plaintext),
            output = encryptedOut,
            key = key,
            bundleId = bundleId,
            plainTotalBytes = plainTotalBytes,
            chunkPlainSize = 262_144,
            baseNonce = baseNonce,
        )
        val encryptedBytes = encryptedOut.toByteArray()
        assertEquals(3, encStats.chunkCount)
        assertEquals(30L + 3L * 4L + plainTotalBytes + 3L * 16L, encStats.totalEncryptedBytes)
        assertEquals(encryptedBytes.size.toLong(), encStats.totalEncryptedBytes)
        assertEquals(expectedPlainSha, encStats.plainSha256)
        assertEquals(
            "00add5e9d1f2eddb5d4c8491dea35b6e55755bea7d3215bbef2fc5a0bbcb3998",
            encStats.plainSha256,
        )
        assertEquals(CatLinkRelayCrypto.sha256Hex(encryptedBytes), encStats.bundleSha256)
        // Cross-language Node 24 OpenSSL ChaCha20-Poly1305 golden bundle_sha256 verification
        assertEquals(
            "4e547c5dc03411f25790b9799f32a9e935427a7d1cd67cbaaa7609e9ed1ff149",
            encStats.bundleSha256,
        )

        val decryptedOut = ByteArrayOutputStream()
        val decStats = CatLinkRelayCrypto.decryptCbinStream(
            input = ByteArrayInputStream(encryptedBytes),
            output = decryptedOut,
            key = key,
            bundleId = bundleId,
            expectedPlainSha256 = expectedPlainSha,
        )
        assertEquals(plainTotalBytes, decStats.plainTotalBytes)
        assertEquals(3, decStats.chunkCount)
        assertEquals(encStats.totalEncryptedBytes, decStats.totalEncryptedBytes)
        assertEquals(expectedPlainSha, decStats.plainSha256)
        assertArrayEquals(plaintext, decryptedOut.toByteArray())

        // 4. Verify pure-Kotlin fallback matches public (JCA-accelerated on API 28+/JDK 17) bit-for-bit
        val samplePlain = plaintext.copyOfRange(0, 4096)
        val sampleAad = CatLinkRelayCrypto.buildCbinChunkAad(bundleId, 0, isLast = false)
        val pureEnc = CatLinkRelayCrypto.chacha20Poly1305EncryptPure(key, baseNonce, samplePlain, sampleAad)
        val pubEnc = CatLinkRelayCrypto.chacha20Poly1305Encrypt(key, baseNonce, samplePlain, sampleAad)
        assertArrayEquals(pureEnc, pubEnc)
        assertArrayEquals(samplePlain, CatLinkRelayCrypto.chacha20Poly1305DecryptPure(key, baseNonce, pubEnc, sampleAad))
    }

    @Test
    fun cbinV1RejectsTamperedCiphertextChunkOrderAndTruncation() {
        val key = CatLinkRelayCrypto.deriveEntityAeadKey("secret-tamper-test", "P_owner")
        val baseNonce = CatLinkRelayCrypto.fromHex("aabbccddeeff001122334455")
        val bundleId = "cb_tamper_001"
        val chunkSize = 8192
        val plainTotal = 20_480L // 8192 + 8192 + 4096 = 3 chunks
        val plaintext = ByteArray(plainTotal.toInt()) { i -> ((i * 73 + 5) and 0xff).toByte() }

        val encOut = ByteArrayOutputStream()
        CatLinkRelayCrypto.encryptCbinStream(
            input = ByteArrayInputStream(plaintext),
            output = encOut,
            key = key,
            bundleId = bundleId,
            plainTotalBytes = plainTotal,
            chunkPlainSize = chunkSize,
            baseNonce = baseNonce,
        )
        val valid = encOut.toByteArray()

        // 1. Flip 1 bit inside chunk 1 ciphertext
        val flippedBody = valid.copyOf()
        val chunk1Start = 30 + (4 + chunkSize + 16)
        flippedBody[chunk1Start + 4 + 100] = (flippedBody[chunk1Start + 4 + 100].toInt() xor 0x01).toByte()
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(flippedBody), ByteArrayOutputStream(), key, bundleId)
        }

        // 2. Flip 1 bit inside final Poly1305 tag
        val flippedTag = valid.copyOf()
        flippedTag[flippedTag.size - 1] = (flippedTag[flippedTag.size - 1].toInt() xor 0x80).toByte()
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(flippedTag), ByteArrayOutputStream(), key, bundleId)
        }

        // 3. Wrong bundleId (AAD mismatch)
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(valid), ByteArrayOutputStream(), key, "cb_other_id")
        }

        // 4. Swap chunk 0 and chunk 1 (chunk index nonce/AAD anti-reorder check)
        val swapped = valid.copyOf()
        val chunkWireLen = 4 + chunkSize + 16
        System.arraycopy(valid, 30 + chunkWireLen, swapped, 30, chunkWireLen)
        System.arraycopy(valid, 30, swapped, 30 + chunkWireLen, chunkWireLen)
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(swapped), ByteArrayOutputStream(), key, bundleId)
        }

        // 5. Truncated stream (missing last byte)
        val truncated = valid.copyOf(valid.size - 1)
        try {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(truncated), ByteArrayOutputStream(), key, bundleId)
            fail("Expected EOFException on truncated CBIN-V1 stream")
        } catch (_: EOFException) {
            // expected
        }

        // 6. Extra trailing byte appended after final chunk
        val trailing = valid + byteArrayOf(0x00)
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(trailing), ByteArrayOutputStream(), key, bundleId)
        }

        // 7. Truncate chunk 2 AND forge header plain_total_bytes=16384 (isLast AAD flag check)
        val forgedHeaderStream = valid.copyOf(30 + 2 * chunkWireLen)
        val forgedHeader = CatLinkRelayCrypto.encodeCbinHeader(chunkSize, 16_384L, baseNonce)
        System.arraycopy(forgedHeader, 0, forgedHeaderStream, 0, 30)
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(ByteArrayInputStream(forgedHeaderStream), ByteArrayOutputStream(), key, bundleId)
        }

        // 8. Mismatched expectedPlainSha256
        assertThrowsSecurity {
            CatLinkRelayCrypto.decryptCbinStream(
                ByteArrayInputStream(valid),
                ByteArrayOutputStream(),
                key,
                bundleId,
                expectedPlainSha256 = "0".repeat(64),
            )
        }
    }

    @Test
    fun hybridFramePayloadRoundtripMatchesWireSpec() {
        // 0x21 BUNDLE_CHUNK with sub-slice offset & len
        val hdrObj = JSONObject()
            .put("bundle_id", "cb_hybrid_1")
            .put("offset", 65536L)
        val rawBuf = "XXXhello-binaryYYY".toByteArray(Charsets.UTF_8)
        val payload = CatLinkRelayCrypto.encodeHybridFramePayload(hdrObj, rawBuf, offset = 3, len = 12)

        val expectedHeaderBytes = hdrObj.toString().toByteArray(Charsets.UTF_8)
        val encodedHeaderLen = ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
        assertEquals(expectedHeaderBytes.size, encodedHeaderLen)
        assertEquals(2 + expectedHeaderBytes.size + 12, payload.size)
        assertArrayEquals(expectedHeaderBytes, payload.copyOfRange(2, 2 + encodedHeaderLen))
        assertEquals("hello-binary", String(payload.copyOfRange(2 + encodedHeaderLen, payload.size), Charsets.UTF_8))

        val wireFrame = CatLinkRelayCrypto.encodeWireFrame(0x21, payload)
        assertEquals(0x21.toByte(), wireFrame[0])
        val decoded = CatLinkRelayCrypto.decodeHybridFramePayload(wireFrame.copyOfRange(5, wireFrame.size))
        assertEquals("cb_hybrid_1", decoded.header.getString("bundle_id"))
        assertEquals(65536L, decoded.header.getLong("offset"))
        assertEquals("hello-binary", String(decoded.data, Charsets.UTF_8))

        // 0x24 BUNDLE_DOWNLOAD_RES empty EOF frame
        val dlHdr = JSONObject()
            .put("req_id", "bdl_1")
            .put("bundle_id", "cb_hybrid_1")
            .put("offset", 1024L)
            .put("total_bytes", 1024L)
            .put("eof", true)
        val eofPayload = CatLinkRelayCrypto.encodeHybridFramePayload(dlHdr, ByteArray(0))
        val eofDecoded = CatLinkRelayCrypto.decodeHybridFramePayload(eofPayload)
        assertEquals("bdl_1", eofDecoded.header.getString("req_id"))
        assertTrue(eofDecoded.header.getBoolean("eof"))
        assertEquals(0, eofDecoded.data.size)

        // Truncated hybrid payloads must fail fast
        try {
            CatLinkRelayCrypto.decodeHybridFramePayload(byteArrayOf(0x00))
            fail("Expected IllegalArgumentException for 1-byte hybrid payload")
        } catch (_: IllegalArgumentException) {
            // expected
        }
        try {
            CatLinkRelayCrypto.decodeHybridFramePayload(byteArrayOf(0x00, 0x20, 0x7b, 0x7d))
            fail("Expected IllegalArgumentException for out-of-bounds hybrid header length")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun matchesOfficialFrozenCbinGolden0001VectorBitForBit() {
        val clusterSecret = "demo-catlink-golden-secret-32-bytes-000000"
        val entity = "P_owner"
        val bundleId = "cbin_golden_0001"
        val chunkPlainSize = 4096
        val baseNonce = CatLinkRelayCrypto.fromHex("00112233445566778899aabb")

        val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, entity)
        assertEquals(
            "14550155bbc165c3b9302447e5bb966e8d52448cbc29bde7beec7da678ffa3f6",
            CatLinkRelayCrypto.toHex(key),
        )

        assertEquals(
            "00112233445566778899aabb",
            CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 0)),
        )
        assertEquals(
            "catlink-bin-v1|cbin_golden_0001|0|0",
            String(CatLinkRelayCrypto.buildCbinChunkAad(bundleId, 0, isLast = false), Charsets.UTF_8),
        )
        assertEquals(
            "00112233445566778899aaba",
            CatLinkRelayCrypto.toHex(CatLinkRelayCrypto.deriveChunkNonce(baseNonce, 1)),
        )
        assertEquals(
            "catlink-bin-v1|cbin_golden_0001|1|1",
            String(CatLinkRelayCrypto.buildCbinChunkAad(bundleId, 1, isLast = true), Charsets.UTF_8),
        )

        val pattern = "CatLink-CBIN-V1-Golden-Test-0123".toByteArray(Charsets.UTF_8)
        val plainOut = ByteArrayOutputStream(pattern.size * 129)
        repeat(129) { plainOut.write(pattern) }
        val plaintext = plainOut.toByteArray()
        assertEquals(4128, plaintext.size)

        val expectedHeaderHex = "4342494e010000001000000000000000102000112233445566778899aabb"
        val expectedPlainSha256 = "112af0b7475e0d7112cfbe242b7ab0d8896a49decfc1caa34b640713ec0ed0ca"
        val expectedBundleSha256 = "3ebc7068f04de29502f2dd0e5115c48570bec7aed756547aeb21b997f6a7e2b3"
        val expectedChunk0PrefixHex = "000010109db55b6a8035011ba8272bcaf8fe9ddce6e7d1364714625c772039b6018352b6"
        val expectedChunk1Hex = "000000305c087bb12bac9fcd6aa32ecf4b19cd790ad0147f1a3f3af4fdc0c1cbcf1b954fb39aca4b11dacce0e005340657a03a02"
        val expectedCbinB64 =
            "Q0JJTgEAAAAQAAAAAAAAABAgABEiM0RVZneImaq7AAAQEJ21W2qANQEbqCcryvj+ndzm59E2RxRiXHcgObYBg1K28MxvMO04kxtATaGf2uQC/mSltygMuLrfnaL5C0Bt96F6hY6uYDfGmGhe5IqoRMaj40FlSMZmpGFM+fsV6lFfSxbvcPMlHpt/i+7u1Jy4TrOq2vgPg9xV7QsMfVXpsHfzjKRKWuqWOtbP4t2fghxqBb+epxICiOh/Oy5Qacog3mE40x7MKzaVQ1xMMsAE/iruth+yzP07grJGvSZO0ZCbuTw02uGw4WPXMSgYa8EHX3+V6qC46yQtSJPL80uAkqbPoOd4mr9zRbi+c9jDt3tCb1MuijMlmz7tF9LDsdR0jJZUeh4EZA4b7GCFDzb/yMN02tHUDUbxu39+oZA8E3egR+CsYZYdj4+xsBS+wTiVZvGBoKKCcninTwHlc07pI8diGIvpd9CDRtzjXTe6gRyTINpmziNvh+QTisPzfq5rJjkLA8PGKERBQQPGxzsciM9GaAamwQ5Ekvy1eBKOF0YPmtlvO3vDdU3jQLU9d6KrdXl09ibzPrqvtnynyCy8+z31kSpctoztweBril3NltZwYur/MaOiE/8IKWD9Hph7IvFobH6x+6d8Jh/D0TjegdsnzM9HGHdH2qEhgxIraaut2iMe9QtnYnDIMKCSA25X0+FkxwMB09xC2fnl9N2jax3RUpIiqWYG7KKOhgE/nOeVvtPxoOvAbadxKjz6XztXED01T/c6j6zXAHHHDjg07d2J2cPmOrToQ0/kkAJ/mE0F9E7qFsLa+QOhj4XrFvMGyvjOnsLjLaB0vT5f9ZmjkW+/wepr+0R/zlapiV2eV4mU0OUd4ajNZu2GhOxrznkPJq3YmRgsNrFbHZ10vJfHDaJ23o2h8B1O6RkUrmYqy0modMmXbWvIuWMhkVSI5U3yQ7pRO8UKJVJmn2gDY4ld5tiO5d5ItW5wXQ2fJhoh6SkByYSE7BTHDWezC2ShpAp60t/X3cyUApsL2HxyAV9Xu8VnsVkj30XccNcAWcfqnwvnbPm43IUFS3w4Zkx3BMDBhz+uYu1xX3kCDeWh19TLNBOefDTi7zUB8Clztj80zo7jAWevVjlpsyPubQGuHtk7C+j57S8SnqCrby3eLMi4eAzOOwVrzMJJXSxHqP+sO8g45+t8QeYFBauzrni5iWdzh3vTLL41cq6BDz3CI2K/MVWBFZtH2YIlEBxtjXu2DWGOj3T+VPcETev6TPlC+lZfLarOedluEKJ/2ZTtxUBnXuS2au6DHjLaYvwxzQiisTUi93o8BnDb3b/ezd3MM+8DAbE3LiR3KeYlDjSdcjLzA9S2TYjvhPxLqbKr0GKX+jy6EjxnP6qvXuaa5JlCfv+sl3XwVbNxgm1OUoPrnK5IE6MgSm6ZRvQULSCe8R5rycSYUjDFz5qmDp8KxHl+N9QVRPBuBU10+v3WJZg+hngl6MSmAx/PAqOnvPaNhuV6cOWrGzanjeeQRl0hi6b4PL4tFfYs6gqVoJfy8KRftzb29d9doAu4tGVMxI34mFPK052WuUio1ggTZ6EeKUmHRQe4j8O2K2TvdIaabQ2UQL2ro3oGwiGlmlZych+9HuLAvMhluCpUWqL4qBhTvs+1PLk0NTog/EKSOz64NA6MdT840t8be0EjNEucn15DFaOWkJGWwcpvAqlsp6tUoGoB6KLA4zb5+lwABRuYOhH0X3RGtRzmtPkvi+VEuY3wcAAtnz+NJTwoh/D2JfmGc0Gni9GFCLqt+bjUYXLyl91MfBy/Mw95BoGjbe8PcFbWSfot0AibwaXB8W6ce6VuTbdire1RxyRWODxZ2Z2d99rhpVfDKwPbjfTUlNbtwvNA247GkYcDmFFRzOHnh76ivMeW1YSuf5hkCIjmAewItSGUBKa1xPb3ggnW8kd1AMIfjr/4rfRq1vtUJ3wL5/emfGnTMSRGz0/emEeEM9L+9AvNz+fhct2VLiODd8JmgDdyWR/lVUaStNkOgArsJ3bSg0ln5X+dqsjF2V/jRlPaO5log7GlfjdmyNcoK8rQvII83bX57RjTAyGlhtOVPptK3j8UgyWAO9gxYJe49AERuehyadNMWA6FHKbRDDoVfqiPUECfd+t2m07Sc8i/KHAGGcrs81wYKVgnN/xOEgkNLe+HT+8+ngBnWTA6niXD6/NfVRIP8aOYsL2hYfXFlhlDowB3qoQ1+9s9hz7CEX21I5VuFajr9Ht29p5yUy+7BgN3yEJhoX4uPqV9U7iaY4ngr9t6y0+WnM8JTmzw5o7r2xoQD7IF1MmEnS53ySOHreUOfWXDyjOVyjCG8RMm2pD2qudAs3ng4vcKe2uZsfCWP6yDIk3qrsbZxBWRNFJxUArPqrM5H78rWuLuCG4p/JdI7+9T/pipEHayxzx77l0tAUzgtiw7fgUD/tG9Hu03Rkobp/7T3czOzIRHIKhXvUFO/ZFj1e1z/bJLf5p0vyFg1yJtg6rxFRRJZYFkb86B436R7Ydf2FHtfTtNo405wRf7rvaCsuo9Wa+dlBsr7A4x9r78XbHohJ6kgA1h1KGvgRxAyEJbU0B4OyxKWVCNrBlrSmuTlaw7SFq/udOIOrzKkrDgS3XSPxMjkDEHXugQTUfVFpE2HiwUMhOGnPB8q9rI/5jJEAS8WrFq8nxLgQRW8KMacpTuuLwScl/vHcevzEoQ83KLia92bHXIrtXA69fO13iQccYzWy0GFGDxSKVdBQGutskzklT5ZoCBwC3rA3dX/MT9nb0M5iUqTiMqkU7c5gcJTDOPI+LGca/3p+lzJPAYOtWcLFlPMg/gHtnhumnf26Qya0VDcL8OzJPlg05k2pnUbWsvvH2qdethIADBaURXEIEdAhYw7KfngFthEFW8VVVJVFS1ahUxs/mY06uniFDOkIIiuMnDB59ldHQL7tt6/AxfACLZt5ER5sQPCHimzRfqpOzytZa+ZNOcZpCtd0uAqQVgb2He1mQnDuBfU9ob65rwTq25ZTmKtyznQKP4nZzVekEXN24KCBsLG2wjracmqUkPG5MsBXZmtblSyFSXJY8RCccWN0S2YexO6RxhwMuY0W+6jBgBnPnJdUKk3Espxt9sOUsQ1yNrEh9mZEFM19O4eC/JvucVaQ6CEcP3PAmxHWG58tB0a8LNNFGGOlE8lZrm7ER880TKmE5VuDwTzdMaxICUb5cnTBWR6Z7ehYpqycBKxjYsL0y7Vg6Q0dq6fMc4jrIMBtZmBp7XsPXtv0TP12Ph6FrJCk5nJz+tXmLVCq3wWpRt2nxnIIiaARnXsbHEc9ujUjcThubFCwbCJYZOO+OjB6q8zVq82h8gVfpipwsMjv2eXLvMYmkbyei/RiOTAVop7uJ5rQVJE7OdQLVe0cBti31Gee8grV5QK9BG/JIDJv+zUHKLbe6qo3ac8C6lTa43+7d/QK6dEIAIrPXto2CyBd64QhKH4SUa97ZRIx4O8+IL3Ibuc9ws4Ndn6a6JgRkbqvf1xdXNo+AzBE3DiVMv9SheFT5JixiEpGMvDfwcJOBwfZmcbGzpm1OC5s8GYVLSUM0gwHCSGwLSVVCnnPll/Y6VAdOnNdnLSdeGKMQu5viZ7xvJTP2gSxlo92EGYSwF94nPRLrO6SSTEtVtwsmgKeN9GmSr2bnQlpOnx0cnZT5dptze4JpzLEhyrRKk1aOz5S2VN6IspsDbuE92+8qxCveN0aGX1vcZPzUAcIMn8Di6EG8e9JBbQSC5RllxbF1bZ3X6AMTMjyZhhnvmsoN0bNBVegoknUnRLHHd0xBBhwbjcOuThh148gpc58ek4JpkTTJtDogb6dM7Vdx2rFhV+hjbbVGOcJIClcyd2lLXIpUZEV8a3Q9fXuMrBreHPanSwGZ3+ULnF655otwiYRV4NDf5zMb63Aiqyw0BUMqEgJhJC4+UFMdU6aE9uB58kpAJRL+rdOmybbcaQH0WrFCoYwsL2E6qPcW0tkLf67lpyCSYoLJTF0QlOeBAiKfFbrYnKrv0vl8QgHtHUqBCPSvodNaZN9afi/+4i8ajFsl8CITIvQH9EVmOJ2ro+RTkFEX8RwrNedFYixoR4Fxyx22KcGsDVbSq0VZltHIhEddUeVKfuJEaQC1AM9OpM5FcfmEgRkw3DJesXfY4DlWp1gRowaVzKsI2TjfHyiZa1mD3yKPQ0ajdNEl/VsRg2z6jvcrQ5mnllCR0neVrOLVVHrhS/YtzYs0DZZuB0C4wXOyWjtL6JyUa4r0XpIBQxtlszibdDwxo4W3EgmG5C3wlKoZiEWMEr3lb3UMc8FDTuJHETiNGzIFEKpzkGhtgFKgqnPUEOWdz6OsP5wW86Nl9fgQSvljMB6ketea7oIAMcqSbA5tXljw0rYK3ZAjCzV7lBs/9U6ve6cSfvzFvZWlaRu0UJ5qE53k2VVUxWcLh+RoP7/7vRuPYhwd3qFvvrKkWEjkPYldVH2gPHQVXWAL/n4BpA7hQg823HUbvVXllMv6Hi7CQFm1Gg1wq5f2qC2LR9hPLtCmHeBboB4Mx/bOzOG/ks6ovGHOs5F9GHaB6NQYHEx4+fQ+Tjpmtw5zC0fF4tMDeMiwRzg3aQMuW5sWh/IUHXUDCxzCQ6+eNQkt/r/WBOeFX/gnhoMBu+8uGTl3Gr+bJWmJKsL4jM5eF/ctoM0i6McgCN/4jHNjq99jaROCbWTbaDojw7uFdhQziDg5/hNJ8BsnDSnQ8mEOfcmWpelHYKxVLwArust8n2A8MbYZuce3S+F7igMm4AIJb43CK7Wp9nw1iCoowkxvdhmFwuA9vSNr4O5GnQa+0wBNhrXjHiYPsbBf9ZYo9zZkV4OPsFRb0/U35l73S8uXAa56Mip7jK3ovUHHMEV1VShs/zSdUEpDS+q7+00IkqD4QIkNcNB9xuEhWCjCefA5Fymo3gFSnreGB6LwnIF7tSNRO/U6azJaKx4L+zPvpSc+4Y6Wm6AlST9RcnfuUfjjW/j6xIdE1lmf/S8gY2yxVvvAZoBdVQCIeZGS/9tP/DQP4H5dNJ2yUh5l/V+d8aXf/a6ioCuHG9IcUn6zDLPVxPrhlPvK1W2YcVlzuvNUC7pmbE2hVKKUcyxPkGBmzL85joW9nFBgxlgoTPuA1UcX+NyJBfhPnfY0ZTbRUyDyD7rbfgZrg2U5xvGehbfrr0JluB4ZmU4hy97OqhojdRA76Syed7Pl4Hm4jVWUsMBCstjrvXvU0qF2TRr72rVza09jQeFU86lO2nsGyIMgdgrILATpolKWWP8RnA7chcVdylffG3L0rEvQqgenEJKKgOfUCN0RWtoQ/9EksOWx4Bla5SNIAkI3wRjuoCX9ffc9gsy2GbghT2vUdKwgJ/+oEIiBi4jEDG4OEIParBraXT1+vD3rqoClgtO4bISBX5VEqh/fzEnPJE4A5XgbxoUbmkEsEVNyEkrm1zStSbmWk6vQCSri8AdyF+5rz+pM3C/kjIr0700yCg2/sFpYCruDVGLuPQFu3busTAAAAMFwIe7ErrJ/NaqMuz0sZzXkK0BR/Gj869P3AwcvPG5VPs5rKSxHazODgBTQGV6A6Ag=="

        val encOut = ByteArrayOutputStream()
        val encStats = CatLinkRelayCrypto.encryptCbinStream(
            input = ByteArrayInputStream(plaintext),
            output = encOut,
            key = key,
            bundleId = bundleId,
            plainTotalBytes = plaintext.size.toLong(),
            chunkPlainSize = chunkPlainSize,
            baseNonce = baseNonce,
        )
        val encrypted = encOut.toByteArray()

        assertEquals(2, encStats.chunkCount)
        assertEquals(4198L, encStats.totalEncryptedBytes)
        assertEquals(4198, encrypted.size)
        assertEquals(expectedHeaderHex, CatLinkRelayCrypto.toHex(encrypted.copyOfRange(0, 30)))
        assertEquals(
            expectedChunk0PrefixHex,
            CatLinkRelayCrypto.toHex(encrypted.copyOfRange(30, 30 + expectedChunk0PrefixHex.length / 2)),
        )
        val chunk1Start = 30 + 4 + 4096 + 16
        assertEquals(expectedChunk1Hex, CatLinkRelayCrypto.toHex(encrypted.copyOfRange(chunk1Start, encrypted.size)))
        assertEquals(expectedPlainSha256, encStats.plainSha256)
        assertEquals(expectedBundleSha256, encStats.bundleSha256)
        assertEquals(expectedCbinB64, Base64.getEncoder().encodeToString(encrypted))

        val officialBytes = Base64.getDecoder().decode(expectedCbinB64)
        assertArrayEquals(encrypted, officialBytes)

        val decOut = ByteArrayOutputStream()
        val decStats = CatLinkRelayCrypto.decryptCbinStream(
            input = ByteArrayInputStream(officialBytes),
            output = decOut,
            key = key,
            bundleId = bundleId,
            expectedPlainSha256 = expectedPlainSha256,
        )
        assertEquals(4128L, decStats.plainTotalBytes)
        assertEquals(2, decStats.chunkCount)
        assertEquals(4198L, decStats.totalEncryptedBytes)
        assertEquals(expectedPlainSha256, decStats.plainSha256)
        assertArrayEquals(plaintext, decOut.toByteArray())
    }

    @Test
    fun syncProofV2AndConstantTimeHexEqualsMatchNodeReference() {
        val authToken = "demo-catlink-app-token-00000000"

        // 1. catlink_read_sync v1 & v2
        assertEquals(
            "9fe4c9a1cce81d4f5700c9dee4299732217eeac4ec08fe989949d43f4555ec3b",
            CatLinkRelayCrypto.computeSyncProof(authToken, "catlink_read_sync", "conv:demo_1", "42"),
        )
        assertEquals(
            "d14f6d0c0ac00347f756750f13945a254f97d1d8c6dab82bd02ef5d60dd17723",
            CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = "catlink_read_sync",
                entityId = "conv:demo_1",
                versionToken = "42",
                payloadFields = mapOf("read_cursor_seq" to 42L),
            ),
        )

        // 2. catlink_pref_sync v1 & v2
        assertEquals(
            "051344f478f4e2da0d3fd2e4e1b63bdcc3d3c72d95541143e88649b78f244c4e",
            CatLinkRelayCrypto.computeSyncProof(authToken, "catlink_pref_sync", "conv:demo_1", "1796390400000"),
        )
        assertEquals(
            "e2c13473aaf9fd8439870136741aa69f9b412fcf2d532c211b2e70c9f6fec1b1",
            CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = "catlink_pref_sync",
                entityId = "conv:demo_1",
                versionToken = "1796390400000",
                payloadFields = mapOf("pinned" to false, "muted" to true),
            ),
        )

        // 3. catlink_profile_sync v2 with nested JSONObject (unordered keys must canonicalize identically to Node)
        val profileJson = JSONObject(
            """{"theme_mode":"auto","pinned_entities":["conv:b","conv:a"],"owner_display_name":"主人","font_scale":1.0,"entity_aliases":{"conv:z":"尾巴","conv:a":"小猫"}}"""
        )
        val expectedProfileProof = "176557f9b6901e049779077bcf4aca1f202deb3535e5082f1f6a6a2ee6624d98"
        val actualProfileProof = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = "catlink_profile_sync",
            entityId = "profile",
            versionToken = "1796390400000",
            payloadFields = mapOf(
                "profile" to profileJson,
                "replace" to true,
            ),
        )
        assertEquals(expectedProfileProof, actualProfileProof)

        // Tampering with replace flag must produce a distinct digest
        val tamperedProfileProof = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = "catlink_profile_sync",
            entityId = "profile",
            versionToken = "1796390400000",
            payloadFields = mapOf(
                "profile" to profileJson,
                "replace" to false,
            ),
        )
        assertEquals("40318e4956e08aea1156ec25ad447423496b37ab8ac87089c55bdc9ff4ba4a48", tamperedProfileProof)
        assertFalse(CatLinkRelayCrypto.constantTimeHexEquals(actualProfileProof, tamperedProfileProof))

        // 4. constantTimeHexEquals case-insensitivity, whitespace, null/empty/length checks
        assertTrue(CatLinkRelayCrypto.constantTimeHexEquals(expectedProfileProof, expectedProfileProof.uppercase(Locale.ROOT)))
        assertTrue(CatLinkRelayCrypto.constantTimeHexEquals("  $expectedProfileProof  ", expectedProfileProof))
        assertFalse(CatLinkRelayCrypto.constantTimeHexEquals("", ""))
        assertFalse(CatLinkRelayCrypto.constantTimeHexEquals(null, expectedProfileProof))
        assertFalse(CatLinkRelayCrypto.constantTimeHexEquals(expectedProfileProof, expectedProfileProof.dropLast(1)))
    }

    @Test
    fun gunzipBoundedDecompressesAndEnforcesCap() {
        val original = "CatLink 5G inline thumbnail test payload! ".repeat(200).toByteArray(Charsets.UTF_8)
        val gzOut = ByteArrayOutputStream()
        GZIPOutputStream(gzOut).use { it.write(original) }
        val gzBytes = gzOut.toByteArray()

        val restored = CatLinkRelayCrypto.gunzipBounded(gzBytes, maxOutputBytes = 64 * 1024)
        assertArrayEquals(original, restored)

        assertThrowsSecurity {
            CatLinkRelayCrypto.gunzipBounded(gzBytes, maxOutputBytes = 128)
        }
        assertFalse(restored.isEmpty())
    }

    private fun assertThrowsSecurity(block: () -> Unit) {
        try {
            block()
            fail("Expected SecurityException")
        } catch (_: SecurityException) {
            // expected
        }
    }
}
