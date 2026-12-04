package io.github.jurybu.catlink

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.zip.Inflater
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Pure Kotlin wire & cryptography primitives matching mcps/cloud-relay (Node 24 + Rust cat-relay-server).
 * Self-contained RFC 8439 ChaCha20-Poly1305 guarantees 100% compatibility on generic Android API 26+
 * devices (including Android 8/9 where JCA lacks ChaCha20-Poly1305).
 */
object CatLinkRelayCrypto {

    val WIRE_PREFACE: ByteArray = byteArrayOf(0x43, 0x52, 0x4c, 0x59, 0x01) // "CRLY\x01"

    private val P_1305: BigInteger = BigInteger.ONE.shiftLeft(130).subtract(BigInteger.valueOf(5))

    fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

    fun sha256Hex(data: ByteArray): String = toHex(sha256(data))

    fun hmacSha256Hex(secret: String, message: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return toHex(mac.doFinal(message.toByteArray(Charsets.UTF_8)))
    }

    fun computeAuthHmac(
        clusterSecret: String,
        challenge: String,
        peerId: String,
        machineId: String,
        role: String,
        timestampMs: Long,
    ): String {
        val payload = "CAT-AUTH-V1|$challenge|$peerId|$machineId|$role|$timestampMs"
        return hmacSha256Hex(clusterSecret, payload)
    }

    fun computeRpcTokenProof(authToken: String, reqId: String): String =
        hmacSha256Hex(authToken, "catlink-rpc-v1|$reqId")

    fun canonicalJson(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is Boolean -> if (value) "true" else "false"
        is Number -> formatCanonicalNumber(value)
        is String -> escapeJsonString(value)
        is JSONObject -> {
            val keys = ArrayList<String>()
            val it = value.keys()
            while (it.hasNext()) keys.add(it.next())
            keys.sort()
            val sb = StringBuilder("{")
            var first = true
            for (k in keys) {
                val v = value.opt(k)
                if (!first) sb.append(',')
                first = false
                sb.append(escapeJsonString(k)).append(':').append(canonicalJson(v))
            }
            sb.append('}').toString()
        }
        is Map<*, *> -> {
            val entries = value.entries
                .filter { it.key != null }
                .sortedBy { it.key.toString() }
            val sb = StringBuilder("{")
            var first = true
            for ((k, v) in entries) {
                if (!first) sb.append(',')
                first = false
                sb.append(escapeJsonString(k.toString())).append(':').append(canonicalJson(v))
            }
            sb.append('}').toString()
        }
        is JSONArray -> {
            val sb = StringBuilder("[")
            for (i in 0 until value.length()) {
                if (i > 0) sb.append(',')
                sb.append(canonicalJson(value.opt(i)))
            }
            sb.append(']').toString()
        }
        is List<*> -> {
            val sb = StringBuilder("[")
            for (i in value.indices) {
                if (i > 0) sb.append(',')
                sb.append(canonicalJson(value[i]))
            }
            sb.append(']').toString()
        }
        else -> escapeJsonString(value.toString())
    }

    private fun formatCanonicalNumber(n: Number): String {
        if (n is Double) {
            if (!n.isFinite()) return "null"
            val l = n.toLong()
            if (n == l.toDouble()) return l.toString()
        }
        if (n is Float) {
            if (!n.isFinite()) return "null"
            val l = n.toLong()
            if (n == l.toFloat()) return l.toString()
        }
        return n.toString()
    }

    private fun escapeJsonString(s: String): String {
        val sb = StringBuilder(s.length + 2)
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append(String.format("\\u%04x", ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    fun computeRpcTokenProofV2(
        authToken: String,
        reqId: String,
        tsMs: Long,
        method: String,
        path: String,
        query: Map<String, Any?> = emptyMap(),
        body: Any? = null,
        replyEntity: String = "P_owner",
    ): String {
        val payloadCanonical = canonicalJson(
            mapOf(
                "body" to body,
                "query" to query,
                "reply_entity" to replyEntity.ifBlank { "P_owner" },
            )
        )
        val payloadDigest = sha256Hex(payloadCanonical.toByteArray(Charsets.UTF_8))
        val material = "catlink-rpc-v2|$reqId|$tsMs|${method.uppercase()}|$path|$payloadDigest"
        return hmacSha256Hex(authToken, material)
    }

    fun computeSyncProof(authToken: String, op: String, entityId: String, versionToken: String): String =
        hmacSha256Hex(authToken, "catlink-sync-v1|$op|$entityId|$versionToken")

    /**
     * Pure-Kotlin standard LZ4 block decoder with 4-byte little-endian uncompressed size prefix,
     * wire-compatible with cloud-relay Node (crypto.mjs) and Rust lz4_flex::block::decompress_size_prepended.
     */
    fun lz4DecompressSizePrepended(src: ByteArray, maxOutputBytes: Int = 4 * 1024 * 1024): ByteArray {
        if (src.size < 4) throw IllegalArgumentException("LZ4 payload shorter than 4-byte size prefix")
        val uncompressedSizeLong = (src[0].toLong() and 0xffL) or
            ((src[1].toLong() and 0xffL) shl 8) or
            ((src[2].toLong() and 0xffL) shl 16) or
            ((src[3].toLong() and 0xffL) shl 24)
        if (uncompressedSizeLong > maxOutputBytes.toLong()) {
            throw IllegalArgumentException("Declared LZ4 size ($uncompressedSizeLong) exceeds limit ($maxOutputBytes)")
        }
        val uncompressedSize = uncompressedSizeLong.toInt()
        if (uncompressedSize == 0) {
            if (src.size != 4) throw IllegalArgumentException("Unexpected trailing bytes in empty LZ4 payload")
            return ByteArray(0)
        }

        val out = ByteArray(uncompressedSize)
        var ip = 4
        var op = 0
        val srcLen = src.size

        while (ip < srcLen) {
            val token = src[ip++].toInt() and 0xff
            var litLen = token ushr 4
            if (litLen == 15) {
                while (true) {
                    if (ip >= srcLen) throw IllegalArgumentException("Truncated LZ4 literal length")
                    val add = src[ip++].toInt() and 0xff
                    litLen += add
                    if (add != 255) break
                    if (litLen > uncompressedSize) throw IllegalArgumentException("LZ4 literal length overflow")
                }
            }
            if (ip + litLen > srcLen) throw IllegalArgumentException("LZ4 literals past end of input")
            if (op + litLen > uncompressedSize) throw IllegalArgumentException("LZ4 literals overflow output")
            if (litLen > 0) {
                System.arraycopy(src, ip, out, op, litLen)
                ip += litLen
                op += litLen
            }
            if (ip == srcLen) break

            if (ip + 2 > srcLen) throw IllegalArgumentException("Truncated LZ4 match offset")
            val offset = (src[ip].toInt() and 0xff) or ((src[ip + 1].toInt() and 0xff) shl 8)
            ip += 2
            if (offset == 0 || offset > op) throw IllegalArgumentException("Invalid LZ4 match offset: $offset")

            var matchLen = (token and 0x0f) + 4
            if ((token and 0x0f) == 15) {
                while (true) {
                    if (ip >= srcLen) throw IllegalArgumentException("Truncated LZ4 match length")
                    val add = src[ip++].toInt() and 0xff
                    matchLen += add
                    if (add != 255) break
                    if (op + matchLen > uncompressedSize) throw IllegalArgumentException("LZ4 match overflow")
                }
            }
            if (op + matchLen > uncompressedSize) throw IllegalArgumentException("LZ4 match exceeds output")
            var matchPos = op - offset
            for (i in 0 until matchLen) {
                out[op++] = out[matchPos++]
            }
        }
        if (op != uncompressedSize) {
            throw IllegalArgumentException("LZ4 decoded size ($op) != declared ($uncompressedSize)")
        }
        return out
    }

    fun inflateBounded(src: ByteArray, nowrap: Boolean, maxOutputBytes: Int = 2 * 1024 * 1024): ByteArray {
        val inflater = Inflater(nowrap)
        try {
            inflater.setInput(src)
            val baos = ByteArrayOutputStream()
            val buf = ByteArray(4096)
            var total = 0
            while (!inflater.finished()) {
                val n = inflater.inflate(buf)
                if (n > 0) {
                    total += n
                    if (total > maxOutputBytes) {
                        throw SecurityException("Inflated payload exceeds ${maxOutputBytes}B cap")
                    }
                    baos.write(buf, 0, n)
                } else if (inflater.needsInput() || inflater.needsDictionary()) {
                    break
                }
            }
            return baos.toByteArray()
        } finally {
            inflater.end()
        }
    }

    fun decompressEnvelopePayload(
        decrypted: ByteArray,
        compression: String,
        expectedPlainSha256: String = "",
        maxOutputBytes: Int = 4 * 1024 * 1024,
    ): ByteArray {
        val plain = when (compression.lowercase()) {
            "", "none" -> {
                if (decrypted.size > maxOutputBytes) throw SecurityException("Payload exceeds limit")
                decrypted
            }
            "lz4" -> lz4DecompressSizePrepended(decrypted, maxOutputBytes)
            "deflate" -> inflateBounded(decrypted, nowrap = true, maxOutputBytes = maxOutputBytes)
            else -> throw IllegalArgumentException("Unsupported envelope compression: $compression")
        }
        if (expectedPlainSha256.length == 64) {
            val actual = sha256Hex(plain)
            if (!MessageDigest.isEqual(actual.lowercase().toByteArray(), expectedPlainSha256.lowercase().toByteArray())) {
                throw SecurityException("Envelope plain_sha256 mismatch")
            }
        }
        return plain
    }

    fun deriveEntityAeadKey(clusterSecret: String, targetEntity: String): ByteArray =
        sha256("CAT-AEAD-KEY-V1|$clusterSecret|$targetEntity".toByteArray(Charsets.UTF_8))

    fun buildEnvelopeAad(
        msgId: String,
        fromPeer: String,
        targetEntity: String,
        originKind: String,
        createdAtMs: Long,
    ): ByteArray =
        "CAT-ENV-V1|$msgId|$fromPeer|$targetEntity|$originKind|$createdAtMs".toByteArray(Charsets.UTF_8)

    fun encodeWireFrame(frameType: Int, payload: ByteArray): ByteArray {
        val out = ByteArray(5 + payload.size)
        out[0] = (frameType and 0xff).toByte()
        val len = payload.size
        out[1] = ((len ushr 24) and 0xff).toByte()
        out[2] = ((len ushr 16) and 0xff).toByte()
        out[3] = ((len ushr 8) and 0xff).toByte()
        out[4] = (len and 0xff).toByte()
        System.arraycopy(payload, 0, out, 5, payload.size)
        return out
    }

    fun chacha20Poly1305Encrypt(
        key32: ByteArray,
        nonce12: ByteArray,
        plaintext: ByteArray,
        aad: ByteArray,
    ): ByteArray {
        require(key32.size == 32) { "ChaCha20 key must be 32 bytes" }
        require(nonce12.size == 12) { "ChaCha20 nonce must be 12 bytes" }
        val otk = chacha20Block(key32, 0, nonce12).copyOfRange(0, 32)
        val ciphertext = chacha20Xor(key32, 1, nonce12, plaintext)
        val macData = buildAeadMacData(aad, ciphertext)
        val tag = poly1305Mac(otk, macData)
        return ciphertext + tag
    }

    fun chacha20Poly1305Decrypt(
        key32: ByteArray,
        nonce12: ByteArray,
        combinedCiphertextAndTag: ByteArray,
        aad: ByteArray,
    ): ByteArray {
        require(key32.size == 32) { "ChaCha20 key must be 32 bytes" }
        require(nonce12.size == 12) { "ChaCha20 nonce must be 12 bytes" }
        require(combinedCiphertextAndTag.size >= 16) { "Ciphertext shorter than 16-byte tag" }
        val split = combinedCiphertextAndTag.size - 16
        val ciphertext = combinedCiphertextAndTag.copyOfRange(0, split)
        val tag = combinedCiphertextAndTag.copyOfRange(split, combinedCiphertextAndTag.size)

        val otk = chacha20Block(key32, 0, nonce12).copyOfRange(0, 32)
        val expectedTag = poly1305Mac(otk, buildAeadMacData(aad, ciphertext))
        if (!MessageDigest.isEqual(expectedTag, tag)) {
            throw SecurityException("ChaCha20-Poly1305 authentication tag mismatch")
        }
        return chacha20Xor(key32, 1, nonce12, ciphertext)
    }

    private fun buildAeadMacData(aad: ByteArray, ciphertext: ByteArray): ByteArray {
        val aadPad = (16 - (aad.size % 16)) % 16
        val ctPad = (16 - (ciphertext.size % 16)) % 16
        val buf = ByteBuffer.allocate(aad.size + aadPad + ciphertext.size + ctPad + 16)
            .order(ByteOrder.LITTLE_ENDIAN)
        buf.put(aad)
        repeat(aadPad) { buf.put(0) }
        buf.put(ciphertext)
        repeat(ctPad) { buf.put(0) }
        buf.putLong(aad.size.toLong())
        buf.putLong(ciphertext.size.toLong())
        return buf.array()
    }

    private fun chacha20Xor(key32: ByteArray, initialCounter: Int, nonce12: ByteArray, input: ByteArray): ByteArray {
        val out = ByteArray(input.size)
        var counter = initialCounter
        var offset = 0
        while (offset < input.size) {
            val block = chacha20Block(key32, counter++, nonce12)
            val take = minOf(64, input.size - offset)
            for (i in 0 until take) {
                out[offset + i] = (input[offset + i].toInt() xor block[i].toInt()).toByte()
            }
            offset += take
        }
        return out
    }

    private fun chacha20Block(key32: ByteArray, counter: Int, nonce12: ByteArray): ByteArray {
        val init = IntArray(16)
        init[0] = 0x61707865
        init[1] = 0x3320646e
        init[2] = 0x79622d32
        init[3] = 0x6b206574
        for (i in 0 until 8) {
            init[4 + i] = leInt(key32, i * 4)
        }
        init[12] = counter
        init[13] = leInt(nonce12, 0)
        init[14] = leInt(nonce12, 4)
        init[15] = leInt(nonce12, 8)

        val w = init.copyOf()
        repeat(10) {
            quarterRound(w, 0, 4, 8, 12)
            quarterRound(w, 1, 5, 9, 13)
            quarterRound(w, 2, 6, 10, 14)
            quarterRound(w, 3, 7, 11, 15)
            quarterRound(w, 0, 5, 10, 15)
            quarterRound(w, 1, 6, 11, 12)
            quarterRound(w, 2, 7, 8, 13)
            quarterRound(w, 3, 4, 9, 14)
        }

        val out = ByteArray(64)
        for (i in 0 until 16) {
            val v = w[i] + init[i]
            val p = i * 4
            out[p] = (v and 0xff).toByte()
            out[p + 1] = ((v ushr 8) and 0xff).toByte()
            out[p + 2] = ((v ushr 16) and 0xff).toByte()
            out[p + 3] = ((v ushr 24) and 0xff).toByte()
        }
        return out
    }

    private fun quarterRound(s: IntArray, a: Int, b: Int, c: Int, d: Int) {
        s[a] += s[b]; s[d] = rotl32(s[d] xor s[a], 16)
        s[c] += s[d]; s[b] = rotl32(s[b] xor s[c], 12)
        s[a] += s[b]; s[d] = rotl32(s[d] xor s[a], 8)
        s[c] += s[d]; s[b] = rotl32(s[b] xor s[c], 7)
    }

    private fun rotl32(v: Int, bits: Int): Int = (v shl bits) or (v ushr (32 - bits))

    private fun leInt(b: ByteArray, offset: Int): Int =
        (b[offset].toInt() and 0xff) or
            ((b[offset + 1].toInt() and 0xff) shl 8) or
            ((b[offset + 2].toInt() and 0xff) shl 16) or
            ((b[offset + 3].toInt() and 0xff) shl 24)

    private fun poly1305Mac(otk32: ByteArray, msg: ByteArray): ByteArray {
        val rBytes = otk32.copyOfRange(0, 16)
        rBytes[3] = (rBytes[3].toInt() and 15).toByte()
        rBytes[7] = (rBytes[7].toInt() and 15).toByte()
        rBytes[11] = (rBytes[11].toInt() and 15).toByte()
        rBytes[15] = (rBytes[15].toInt() and 15).toByte()
        rBytes[4] = (rBytes[4].toInt() and 252).toByte()
        rBytes[8] = (rBytes[8].toInt() and 252).toByte()
        rBytes[12] = (rBytes[12].toInt() and 252).toByte()

        val r = fromLittleEndianUnsigned(rBytes)
        val s = fromLittleEndianUnsigned(otk32.copyOfRange(16, 32))

        var acc = BigInteger.ZERO
        var offset = 0
        while (offset < msg.size) {
            val len = minOf(16, msg.size - offset)
            val block = ByteArray(len + 1)
            System.arraycopy(msg, offset, block, 0, len)
            block[len] = 1
            val n = fromLittleEndianUnsigned(block)
            acc = acc.add(n).multiply(r).mod(P_1305)
            offset += len
        }
        val tagInt = acc.add(s)
        return toLittleEndian16(tagInt)
    }

    private fun fromLittleEndianUnsigned(bytes: ByteArray): BigInteger {
        val reversed = ByteArray(bytes.size)
        for (i in bytes.indices) {
            reversed[bytes.size - 1 - i] = bytes[i]
        }
        return BigInteger(1, reversed)
    }

    private fun toLittleEndian16(v: BigInteger): ByteArray {
        val out = ByteArray(16)
        val raw = v.toByteArray()
        var outIdx = 0
        var rawIdx = raw.size - 1
        while (outIdx < 16 && rawIdx >= 0) {
            out[outIdx++] = raw[rawIdx--]
        }
        return out
    }

    fun toHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            sb.append(String.format("%02x", b))
        }
        return sb.toString()
    }

    fun fromHex(hex: String): ByteArray {
        val clean = hex.trim()
        require(clean.length % 2 == 0) { "Hex length must be even" }
        val out = ByteArray(clean.length / 2)
        for (i in out.indices) {
            out[i] = clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
