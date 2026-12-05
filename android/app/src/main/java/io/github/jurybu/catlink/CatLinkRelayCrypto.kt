package io.github.jurybu.catlink

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.math.BigDecimal
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.GeneralSecurityException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.zip.GZIPInputStream
import java.util.zip.Inflater
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

data class CbinHeader(
    val flags: Int,
    val chunkPlainSize: Int,
    val plainTotalBytes: Long,
    val baseNonce: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is CbinHeader) return false
        return flags == other.flags &&
            chunkPlainSize == other.chunkPlainSize &&
            plainTotalBytes == other.plainTotalBytes &&
            baseNonce.contentEquals(other.baseNonce)
    }

    override fun hashCode(): Int {
        var result = flags
        result = 31 * result + chunkPlainSize
        result = 31 * result + plainTotalBytes.hashCode()
        result = 31 * result + baseNonce.contentHashCode()
        return result
    }
}

data class CbinEncryptStats(
    val totalEncryptedBytes: Long,
    val plainSha256: String,
    val bundleSha256: String,
    val plainTotalBytes: Long,
    val chunkCount: Int,
)

data class CbinDecryptStats(
    val plainTotalBytes: Long,
    val plainSha256: String,
    val totalEncryptedBytes: Long,
    val chunkCount: Int,
)

data class HybridFramePayload(
    val header: JSONObject,
    val data: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is HybridFramePayload) return false
        return header.toString() == other.header.toString() && data.contentEquals(other.data)
    }

    override fun hashCode(): Int {
        var result = header.toString().hashCode()
        result = 31 * result + data.contentHashCode()
        return result
    }
}

/**
 * Pure Kotlin wire & cryptography primitives matching mcps/cloud-relay (Node 24 + Rust cat-relay-server).
 * Self-contained RFC 8439 ChaCha20-Poly1305 guarantees 100% compatibility on generic Android API 26+
 * devices (including Android 8/9 where JCA lacks ChaCha20-Poly1305).
 */
object CatLinkRelayCrypto {

    val WIRE_PREFACE: ByteArray = byteArrayOf(0x43, 0x52, 0x4c, 0x59, 0x01) // "CRLY\x01"
    val CBIN_MAGIC: ByteArray = byteArrayOf(0x43, 0x42, 0x49, 0x4e, 0x01) // "CBIN\x01"
    const val CBIN_HEADER_BYTES: Int = 30
    const val CBIN_DEFAULT_CHUNK_PLAIN_SIZE: Int = 262_144
    const val CBIN_MIN_CHUNK_PLAIN_SIZE: Int = 4_096
    const val CBIN_MAX_CHUNK_PLAIN_SIZE: Int = 1_048_576
    const val CBIN_MAX_PLAIN_TOTAL_BYTES: Long = 64L * 1024L * 1024L
    const val CBIN_TAG_BYTES: Int = 16

    private val P_1305: BigInteger = BigInteger.ONE.shiftLeft(130).subtract(BigInteger.valueOf(5))

    private val useJcaChaCha20Poly1305: Boolean by lazy {
        try {
            val testKey = ByteArray(32) { it.toByte() }
            val testNonce = ByteArray(12) { (it + 1).toByte() }
            val testAad = "catlink-jca-selftest".toByteArray(Charsets.UTF_8)
            val testPlain = "hello-chacha20-poly1305".toByteArray(Charsets.UTF_8)

            val expected = chacha20Poly1305EncryptPure(testKey, testNonce, testPlain, testAad)
            val actual = ByteArray(testPlain.size + CBIN_TAG_BYTES)
            val encLen = jcaChaCha20Poly1305EncryptInto(testKey, testNonce, testPlain, 0, testPlain.size, testAad, actual)
            if (encLen != expected.size || !expected.contentEquals(actual)) return@lazy false

            val decOut = ByteArray(testPlain.size)
            val decLen = jcaChaCha20Poly1305DecryptInto(testKey, testNonce, actual, 0, actual.size, testAad, decOut)
            if (decLen != testPlain.size || !testPlain.contentEquals(decOut)) return@lazy false

            val tampered = actual.copyOf()
            tampered[tampered.size - 1] = (tampered[tampered.size - 1].toInt() xor 0x01).toByte()
            val rejected = try {
                jcaChaCha20Poly1305DecryptInto(testKey, testNonce, tampered, 0, tampered.size, testAad, ByteArray(testPlain.size))
                false
            } catch (_: SecurityException) {
                true
            }
            rejected
        } catch (_: Throwable) {
            false
        }
    }

    fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

    fun sha256Hex(data: ByteArray): String = toHex(sha256(data))

    fun constantTimeHexEquals(a: String?, b: String?): Boolean {
        if (a == null || b == null) return false
        val normA = a.trim().lowercase(Locale.ROOT)
        val normB = b.trim().lowercase(Locale.ROOT)
        if (normA.isEmpty() || normA.length != normB.length) return false
        return MessageDigest.isEqual(
            normA.toByteArray(Charsets.UTF_8),
            normB.toByteArray(Charsets.UTF_8),
        )
    }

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
        if (n is BigDecimal) {
            if (n.compareTo(BigDecimal.ZERO) == 0) return "0"
            val stripped = n.stripTrailingZeros()
            return if (stripped.scale() <= 0) stripped.toBigInteger().toString() else stripped.toPlainString()
        }
        if (n is Double) {
            if (!n.isFinite()) return "null"
            if (n == 0.0) return "0"
            val l = n.toLong()
            if (n == l.toDouble()) return l.toString()
        }
        if (n is Float) {
            if (!n.isFinite()) return "null"
            if (n == 0.0f) return "0"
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
                        sb.append(String.format(Locale.ROOT, "\\u%04x", ch.code))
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
        val material = "catlink-rpc-v2|$reqId|$tsMs|${method.uppercase(Locale.ROOT)}|$path|$payloadDigest"
        return hmacSha256Hex(authToken, material)
    }

    fun computeSyncProof(authToken: String, op: String, entityId: String, versionToken: String): String =
        hmacSha256Hex(authToken, "catlink-sync-v1|$op|$entityId|$versionToken")

    fun computeSyncProofV2(
        authToken: String,
        op: String,
        entityId: String,
        versionToken: String,
        payloadFields: Any? = emptyMap<String, Any?>(),
    ): String {
        val canonical = canonicalJson(payloadFields ?: emptyMap<String, Any?>())
        val payloadDigest = sha256Hex(canonical.toByteArray(Charsets.UTF_8))
        return hmacSha256Hex(authToken, "catlink-sync-v2|$op|$entityId|$versionToken|$payloadDigest")
    }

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

    fun gunzipBounded(src: ByteArray, maxOutputBytes: Int = 4 * 1024 * 1024): ByteArray {
        GZIPInputStream(ByteArrayInputStream(src)).use { gzis ->
            val baos = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = gzis.read(buf)
                if (n < 0) break
                if (n > 0) {
                    total += n
                    if (total > maxOutputBytes) {
                        throw SecurityException("Gunzipped payload exceeds ${maxOutputBytes}B cap")
                    }
                    baos.write(buf, 0, n)
                }
            }
            return baos.toByteArray()
        }
    }

    fun decompressEnvelopePayload(
        decrypted: ByteArray,
        compression: String,
        expectedPlainSha256: String = "",
        maxOutputBytes: Int = 4 * 1024 * 1024,
    ): ByteArray {
        val plain = when (compression.lowercase(Locale.ROOT)) {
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
            if (!constantTimeHexEquals(actual, expectedPlainSha256)) {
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

    /**
     * Hybrid wire frame payload encoding matching cloud-relay protocol.rs / protocol.mjs:
     * [2B UInt16BE headerJsonLen][headerJsonUtf8Bytes][rawBinarySlice]
     */
    fun encodeHybridFramePayload(
        headerJson: JSONObject,
        binaryData: ByteArray,
        offset: Int = 0,
        len: Int = binaryData.size,
    ): ByteArray {
        require(offset >= 0 && len >= 0 && offset <= binaryData.size && len <= binaryData.size - offset) {
            "Invalid hybrid binary slice: offset=$offset len=$len size=${binaryData.size}"
        }
        val headerBytes = headerJson.toString().toByteArray(Charsets.UTF_8)
        require(headerBytes.size <= 0xffff) {
            "Hybrid frame header exceeds 65535 bytes: ${headerBytes.size}"
        }
        val out = ByteArray(2 + headerBytes.size + len)
        out[0] = ((headerBytes.size ushr 8) and 0xff).toByte()
        out[1] = (headerBytes.size and 0xff).toByte()
        System.arraycopy(headerBytes, 0, out, 2, headerBytes.size)
        if (len > 0) {
            System.arraycopy(binaryData, offset, out, 2 + headerBytes.size, len)
        }
        return out
    }

    fun decodeHybridFramePayload(payload: ByteArray): HybridFramePayload {
        if (payload.size < 2) {
            throw IllegalArgumentException("Hybrid frame payload shorter than 2-byte header length")
        }
        val headerLen = ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
        if (2 + headerLen > payload.size) {
            throw IllegalArgumentException(
                "Hybrid frame header length ($headerLen) exceeds payload (${payload.size - 2})"
            )
        }
        val header = JSONObject(String(payload, 2, headerLen, Charsets.UTF_8))
        val data = payload.copyOfRange(2 + headerLen, payload.size)
        return HybridFramePayload(header = header, data = data)
    }

    fun deriveChunkNonce(baseNonce: ByteArray, chunkIndex: Int): ByteArray {
        require(baseNonce.size == 12) { "CBIN-V1 base_nonce must be 12 bytes" }
        require(chunkIndex >= 0) { "CBIN-V1 chunkIndex must be >= 0" }
        val out = baseNonce.copyOf()
        val tail = ((out[8].toInt() and 0xff) shl 24) or
            ((out[9].toInt() and 0xff) shl 16) or
            ((out[10].toInt() and 0xff) shl 8) or
            (out[11].toInt() and 0xff)
        val xored = tail xor chunkIndex
        out[8] = ((xored ushr 24) and 0xff).toByte()
        out[9] = ((xored ushr 16) and 0xff).toByte()
        out[10] = ((xored ushr 8) and 0xff).toByte()
        out[11] = (xored and 0xff).toByte()
        return out
    }

    fun buildCbinChunkAad(bundleId: String, chunkIndex: Int, isLast: Boolean): ByteArray =
        "catlink-bin-v1|$bundleId|$chunkIndex|${if (isLast) "1" else "0"}".toByteArray(Charsets.UTF_8)

    /**
     * CBIN-V1 30-byte header:
     * [0..4]   ASCII "CBIN\x01"
     * [5]      flags = 0x00
     * [6..9]   UInt32BE chunk_plain_size (4096..1048576)
     * [10..17] UInt64BE plain_total_bytes (1..67108864)
     * [18..29] 12B base_nonce
     */
    fun encodeCbinHeader(
        chunkPlainSize: Int,
        plainTotalBytes: Long,
        baseNonce: ByteArray,
    ): ByteArray {
        require(chunkPlainSize in CBIN_MIN_CHUNK_PLAIN_SIZE..CBIN_MAX_CHUNK_PLAIN_SIZE) {
            "CBIN-V1 chunk_plain_size out of range: $chunkPlainSize"
        }
        require(plainTotalBytes in 1L..CBIN_MAX_PLAIN_TOTAL_BYTES) {
            "CBIN-V1 plain_total_bytes out of range: $plainTotalBytes"
        }
        require(baseNonce.size == 12) { "CBIN-V1 base_nonce must be 12 bytes" }

        val out = ByteArray(CBIN_HEADER_BYTES)
        System.arraycopy(CBIN_MAGIC, 0, out, 0, CBIN_MAGIC.size)
        out[5] = 0x00
        writeUInt32BE(out, 6, chunkPlainSize.toLong())
        writeUInt64BE(out, 10, plainTotalBytes)
        System.arraycopy(baseNonce, 0, out, 18, 12)
        return out
    }

    fun decodeCbinHeader(header: ByteArray): CbinHeader {
        if (header.size != CBIN_HEADER_BYTES) {
            throw IllegalArgumentException("CBIN-V1 header must be $CBIN_HEADER_BYTES bytes, got ${header.size}")
        }
        for (i in CBIN_MAGIC.indices) {
            if (header[i] != CBIN_MAGIC[i]) {
                throw SecurityException("Invalid CBIN-V1 magic preamble")
            }
        }
        val flags = header[5].toInt() and 0xff
        if (flags != 0x00) {
            throw IllegalArgumentException("Unsupported CBIN-V1 flags: 0x${String.format(Locale.ROOT, "%02x", flags)}")
        }
        val chunkPlainSizeLong = readUInt32BE(header, 6)
        if (chunkPlainSizeLong < CBIN_MIN_CHUNK_PLAIN_SIZE.toLong() ||
            chunkPlainSizeLong > CBIN_MAX_CHUNK_PLAIN_SIZE.toLong()
        ) {
            throw IllegalArgumentException("CBIN-V1 chunk_plain_size out of range: $chunkPlainSizeLong")
        }
        val plainTotalBytes = readUInt64BE(header, 10)
        if (plainTotalBytes < 1L || plainTotalBytes > CBIN_MAX_PLAIN_TOTAL_BYTES) {
            throw IllegalArgumentException("CBIN-V1 plain_total_bytes out of range: $plainTotalBytes")
        }
        val baseNonce = header.copyOfRange(18, 30)
        return CbinHeader(
            flags = flags,
            chunkPlainSize = chunkPlainSizeLong.toInt(),
            plainTotalBytes = plainTotalBytes,
            baseNonce = baseNonce,
        )
    }

    /**
     * Streaming CBIN-V1 chunked ChaCha20-Poly1305 encryption.
     * Constant bounded heap usage (single chunk buffer; never loads whole file into RAM).
     */
    fun encryptCbinStream(
        input: InputStream,
        output: OutputStream,
        key: ByteArray,
        bundleId: String,
        plainTotalBytes: Long,
        chunkPlainSize: Int = CBIN_DEFAULT_CHUNK_PLAIN_SIZE,
        baseNonce: ByteArray = ByteArray(12).also { SecureRandom().nextBytes(it) },
    ): CbinEncryptStats {
        require(key.size == 32) { "CBIN-V1 key must be 32 bytes" }
        require(bundleId.isNotBlank()) { "CBIN-V1 bundleId must not be blank" }
        val header = encodeCbinHeader(chunkPlainSize, plainTotalBytes, baseNonce)

        val plainDigest = MessageDigest.getInstance("SHA-256")
        val bundleDigest = MessageDigest.getInstance("SHA-256")

        output.write(header)
        bundleDigest.update(header)
        var totalEncryptedBytes = CBIN_HEADER_BYTES.toLong()

        val chunkCount = ((plainTotalBytes + chunkPlainSize.toLong() - 1L) / chunkPlainSize.toLong()).toInt()
        val plainBuf = ByteArray(chunkPlainSize)
        val cipherBuf = if (useJcaChaCha20Poly1305) ByteArray(chunkPlainSize + CBIN_TAG_BYTES) else null
        val lenPrefix = ByteArray(4)

        var remaining = plainTotalBytes
        var chunkIndex = 0
        while (chunkIndex < chunkCount) {
            val expectedPlainLen = minOf(chunkPlainSize.toLong(), remaining).toInt()
            readFullyStrict(input, plainBuf, expectedPlainLen, "CBIN-V1 plaintext chunk $chunkIndex")
            plainDigest.update(plainBuf, 0, expectedPlainLen)

            val isLast = chunkIndex == chunkCount - 1
            val chunkNonce = deriveChunkNonce(baseNonce, chunkIndex)
            val chunkAad = buildCbinChunkAad(bundleId, chunkIndex, isLast)

            val cipherLen = expectedPlainLen + CBIN_TAG_BYTES
            writeUInt32BE(lenPrefix, 0, cipherLen.toLong())
            output.write(lenPrefix)
            bundleDigest.update(lenPrefix)

            if (cipherBuf != null) {
                val produced = jcaChaCha20Poly1305EncryptInto(
                    key32 = key,
                    nonce12 = chunkNonce,
                    plain = plainBuf,
                    plainOffset = 0,
                    plainLen = expectedPlainLen,
                    aad = chunkAad,
                    out = cipherBuf,
                )
                if (produced != cipherLen) {
                    throw IllegalStateException("Unexpected CBIN-V1 cipher length: $produced != $cipherLen")
                }
                output.write(cipherBuf, 0, cipherLen)
                bundleDigest.update(cipherBuf, 0, cipherLen)
            } else {
                val slice = if (expectedPlainLen == plainBuf.size) plainBuf else plainBuf.copyOf(expectedPlainLen)
                val encrypted = chacha20Poly1305EncryptPure(key, chunkNonce, slice, chunkAad)
                if (encrypted.size != cipherLen) {
                    throw IllegalStateException("Unexpected CBIN-V1 cipher length: ${encrypted.size} != $cipherLen")
                }
                output.write(encrypted)
                bundleDigest.update(encrypted)
            }

            totalEncryptedBytes += 4L + cipherLen.toLong()
            remaining -= expectedPlainLen.toLong()
            chunkIndex++
        }

        output.flush()
        return CbinEncryptStats(
            totalEncryptedBytes = totalEncryptedBytes,
            plainSha256 = toHex(plainDigest.digest()),
            bundleSha256 = toHex(bundleDigest.digest()),
            plainTotalBytes = plainTotalBytes,
            chunkCount = chunkCount,
        )
    }

    /**
     * Streaming CBIN-V1 chunked ChaCha20-Poly1305 decryption with strict framing,
     * truncation, trailing-byte, AEAD tag, and optional plain_sha256 verification.
     */
    fun decryptCbinStream(
        input: InputStream,
        output: OutputStream,
        key: ByteArray,
        bundleId: String,
        expectedPlainSha256: String? = null,
    ): CbinDecryptStats {
        require(key.size == 32) { "CBIN-V1 key must be 32 bytes" }
        require(bundleId.isNotBlank()) { "CBIN-V1 bundleId must not be blank" }

        val headerBytes = ByteArray(CBIN_HEADER_BYTES)
        readFullyStrict(input, headerBytes, CBIN_HEADER_BYTES, "CBIN-V1 header")
        val header = decodeCbinHeader(headerBytes)

        val chunkCount = ((header.plainTotalBytes + header.chunkPlainSize.toLong() - 1L) / header.chunkPlainSize.toLong()).toInt()
        val plainDigest = MessageDigest.getInstance("SHA-256")
        val lenPrefix = ByteArray(4)
        val cipherBuf = ByteArray(header.chunkPlainSize + CBIN_TAG_BYTES)
        val plainBuf = if (useJcaChaCha20Poly1305) ByteArray(header.chunkPlainSize) else null

        var remaining = header.plainTotalBytes
        var totalEncryptedBytes = CBIN_HEADER_BYTES.toLong()
        var chunkIndex = 0
        while (chunkIndex < chunkCount) {
            readFullyStrict(input, lenPrefix, 4, "CBIN-V1 chunk $chunkIndex length")
            val declaredCipherLen = readUInt32BE(lenPrefix, 0)
            val expectedPlainLen = minOf(header.chunkPlainSize.toLong(), remaining).toInt()
            val expectedCipherLen = expectedPlainLen + CBIN_TAG_BYTES
            if (declaredCipherLen != expectedCipherLen.toLong()) {
                throw SecurityException(
                    "CBIN-V1 chunk $chunkIndex length mismatch: declared=$declaredCipherLen expected=$expectedCipherLen"
                )
            }
            readFullyStrict(input, cipherBuf, expectedCipherLen, "CBIN-V1 ciphertext chunk $chunkIndex")

            val isLast = chunkIndex == chunkCount - 1
            val chunkNonce = deriveChunkNonce(header.baseNonce, chunkIndex)
            val chunkAad = buildCbinChunkAad(bundleId, chunkIndex, isLast)

            if (plainBuf != null) {
                val produced = jcaChaCha20Poly1305DecryptInto(
                    key32 = key,
                    nonce12 = chunkNonce,
                    combined = cipherBuf,
                    combinedOffset = 0,
                    combinedLen = expectedCipherLen,
                    aad = chunkAad,
                    out = plainBuf,
                )
                if (produced != expectedPlainLen) {
                    throw SecurityException("CBIN-V1 decrypted chunk $chunkIndex size mismatch")
                }
                output.write(plainBuf, 0, expectedPlainLen)
                plainDigest.update(plainBuf, 0, expectedPlainLen)
            } else {
                val slice = if (expectedCipherLen == cipherBuf.size) cipherBuf else cipherBuf.copyOf(expectedCipherLen)
                val decrypted = chacha20Poly1305DecryptPure(key, chunkNonce, slice, chunkAad)
                if (decrypted.size != expectedPlainLen) {
                    throw SecurityException("CBIN-V1 decrypted chunk $chunkIndex size mismatch")
                }
                output.write(decrypted)
                plainDigest.update(decrypted)
            }

            totalEncryptedBytes += 4L + expectedCipherLen.toLong()
            remaining -= expectedPlainLen.toLong()
            chunkIndex++
        }

        val trailingByte = input.read()
        if (trailingByte != -1) {
            throw SecurityException("Unexpected trailing bytes after final CBIN-V1 chunk")
        }

        output.flush()
        val actualPlainSha256 = toHex(plainDigest.digest())
        val expectedNorm = expectedPlainSha256?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (expectedNorm.length == 64) {
            if (!constantTimeHexEquals(actualPlainSha256, expectedNorm)) {
                throw SecurityException("CBIN-V1 plain_sha256 mismatch: expected=$expectedNorm actual=$actualPlainSha256")
            }
        }

        return CbinDecryptStats(
            plainTotalBytes = header.plainTotalBytes,
            plainSha256 = actualPlainSha256,
            totalEncryptedBytes = totalEncryptedBytes,
            chunkCount = chunkCount,
        )
    }

    private fun readFullyStrict(input: InputStream, dest: ByteArray, len: Int, label: String) {
        var offset = 0
        while (offset < len) {
            val n = input.read(dest, offset, len - offset)
            if (n < 0) {
                throw EOFException("Unexpected EOF while reading $label (read $offset of $len bytes)")
            }
            offset += n
        }
    }

    private fun writeUInt32BE(dest: ByteArray, offset: Int, value: Long) {
        dest[offset] = ((value ushr 24) and 0xffL).toByte()
        dest[offset + 1] = ((value ushr 16) and 0xffL).toByte()
        dest[offset + 2] = ((value ushr 8) and 0xffL).toByte()
        dest[offset + 3] = (value and 0xffL).toByte()
    }

    private fun readUInt32BE(src: ByteArray, offset: Int): Long =
        ((src[offset].toLong() and 0xffL) shl 24) or
            ((src[offset + 1].toLong() and 0xffL) shl 16) or
            ((src[offset + 2].toLong() and 0xffL) shl 8) or
            (src[offset + 3].toLong() and 0xffL)

    private fun writeUInt64BE(dest: ByteArray, offset: Int, value: Long) {
        dest[offset] = ((value ushr 56) and 0xffL).toByte()
        dest[offset + 1] = ((value ushr 48) and 0xffL).toByte()
        dest[offset + 2] = ((value ushr 40) and 0xffL).toByte()
        dest[offset + 3] = ((value ushr 32) and 0xffL).toByte()
        dest[offset + 4] = ((value ushr 24) and 0xffL).toByte()
        dest[offset + 5] = ((value ushr 16) and 0xffL).toByte()
        dest[offset + 6] = ((value ushr 8) and 0xffL).toByte()
        dest[offset + 7] = (value and 0xffL).toByte()
    }

    private fun readUInt64BE(src: ByteArray, offset: Int): Long =
        ((src[offset].toLong() and 0xffL) shl 56) or
            ((src[offset + 1].toLong() and 0xffL) shl 48) or
            ((src[offset + 2].toLong() and 0xffL) shl 40) or
            ((src[offset + 3].toLong() and 0xffL) shl 32) or
            ((src[offset + 4].toLong() and 0xffL) shl 24) or
            ((src[offset + 5].toLong() and 0xffL) shl 16) or
            ((src[offset + 6].toLong() and 0xffL) shl 8) or
            (src[offset + 7].toLong() and 0xffL)

    private fun jcaChaCha20Poly1305EncryptInto(
        key32: ByteArray,
        nonce12: ByteArray,
        plain: ByteArray,
        plainOffset: Int,
        plainLen: Int,
        aad: ByteArray,
        out: ByteArray,
    ): Int {
        val cipher = Cipher.getInstance("ChaCha20-Poly1305")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key32, "ChaCha20"), IvParameterSpec(nonce12))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(plain, plainOffset, plainLen, out, 0)
    }

    private fun jcaChaCha20Poly1305DecryptInto(
        key32: ByteArray,
        nonce12: ByteArray,
        combined: ByteArray,
        combinedOffset: Int,
        combinedLen: Int,
        aad: ByteArray,
        out: ByteArray,
    ): Int {
        val cipher = Cipher.getInstance("ChaCha20-Poly1305")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key32, "ChaCha20"), IvParameterSpec(nonce12))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return try {
            cipher.doFinal(combined, combinedOffset, combinedLen, out, 0)
        } catch (e: GeneralSecurityException) {
            throw SecurityException("ChaCha20-Poly1305 authentication tag mismatch", e)
        }
    }

    fun chacha20Poly1305Encrypt(
        key32: ByteArray,
        nonce12: ByteArray,
        plaintext: ByteArray,
        aad: ByteArray,
    ): ByteArray {
        require(key32.size == 32) { "ChaCha20 key must be 32 bytes" }
        require(nonce12.size == 12) { "ChaCha20 nonce must be 12 bytes" }
        if (useJcaChaCha20Poly1305) {
            val out = ByteArray(plaintext.size + CBIN_TAG_BYTES)
            jcaChaCha20Poly1305EncryptInto(key32, nonce12, plaintext, 0, plaintext.size, aad, out)
            return out
        }
        return chacha20Poly1305EncryptPure(key32, nonce12, plaintext, aad)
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
        if (useJcaChaCha20Poly1305) {
            val out = ByteArray(combinedCiphertextAndTag.size - CBIN_TAG_BYTES)
            jcaChaCha20Poly1305DecryptInto(
                key32,
                nonce12,
                combinedCiphertextAndTag,
                0,
                combinedCiphertextAndTag.size,
                aad,
                out,
            )
            return out
        }
        return chacha20Poly1305DecryptPure(key32, nonce12, combinedCiphertextAndTag, aad)
    }

    internal fun chacha20Poly1305EncryptPure(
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

    internal fun chacha20Poly1305DecryptPure(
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
            sb.append(String.format(Locale.ROOT, "%02x", b))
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
