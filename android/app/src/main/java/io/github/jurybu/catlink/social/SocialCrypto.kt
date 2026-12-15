package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.CatLinkRelayCrypto
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.math.ec.rfc7748.X25519
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet6Address
import java.net.InetAddress
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale

data class SocialRelayEndpoint(
    val nodeId: String,
    val host: String,
    val port: Int,
    val certSha256: String,
    val sni: String = SocialCrypto.DEFAULT_RELAY_SNI,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("node_id", nodeId)
        .put("host", host)
        .put("port", port)
        .put("cert_sha256", certSha256.lowercase(Locale.ROOT))
        .put("sni", sni.ifBlank { SocialCrypto.DEFAULT_RELAY_SNI })

    companion object {
        fun fromJson(obj: JSONObject): SocialRelayEndpoint? {
            val nodeId = obj.optString("node_id", "").trim()
            val host = obj.optString("host", "").trim()
            val port = obj.optInt("port", 443)
            val cert = obj.optString("cert_sha256", "").trim().replace(":", "").lowercase(Locale.ROOT)
            val sni = obj.optString("sni", "").trim().ifBlank {
                obj.optString("servername", "").trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
            }
            if (nodeId.isEmpty() || host.isEmpty() || port !in 1..65535 || cert.length != 64) {
                return null
            }
            return SocialRelayEndpoint(
                nodeId = nodeId,
                host = host,
                port = port,
                certSha256 = cert,
                sni = sni,
            )
        }
    }
}

data class AccountIdentity(
    val masterSeed: ByteArray,
    val recoveryCode: String,
    val uid: String,
    val safetyCode: String,
    val ed25519Seed: ByteArray,
    val ed25519Pk: ByteArray,
    val ed25519PkHex: String,
    val x25519Sk: ByteArray,
    val x25519Pk: ByteArray,
    val x25519PkHex: String,
    val accountSyncKey: ByteArray,
    val localStoreKey: ByteArray,
)

data class ClusterAuthorityKeys(
    val topologyEdSeed: ByteArray,
    val topologyEdPk: ByteArray,
    val topologyEdPkHex: String,
    val issuerEdSeed: ByteArray,
    val issuerEdPk: ByteArray,
    val issuerEdPkHex: String,
)

data class DeviceCert(
    val v: Int = 2,
    val uid: String,
    val deviceId: String,
    val deviceEd25519Pk: String,
    val accountEd25519Pk: String,
    val accountX25519Pk: String,
    val label: String,
    val platform: String,
    val issuedAtMs: Long,
    val sigHex: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("v", v)
        .put("uid", uid)
        .put("device_id", deviceId)
        .put("device_ed25519_pk", deviceEd25519Pk)
        .put("account_ed25519_pk", accountEd25519Pk)
        .put("account_x25519_pk", accountX25519Pk)
        .put("label", label)
        .put("platform", platform)
        .put("issued_at_ms", issuedAtMs)
        .put("sig_hex", sigHex)

    companion object {
        fun fromJson(obj: JSONObject): DeviceCert? {
            val v = obj.optInt("v", 0)
            val uid = obj.optString("uid", "").trim()
            val deviceId = obj.optString("device_id", "").trim()
            val devPk = obj.optString("device_ed25519_pk", "").trim().lowercase(Locale.ROOT)
            val acctEdPk = obj.optString("account_ed25519_pk", "").trim().lowercase(Locale.ROOT)
            val acctXPk = obj.optString("account_x25519_pk", "").trim().lowercase(Locale.ROOT)
            val label = obj.optString("label", "")
            val platform = obj.optString("platform", "")
            val issuedAtMs = obj.optLong("issued_at_ms", 0L)
            val sigHex = obj.optString("sig_hex", "").trim().lowercase(Locale.ROOT)
            if (v != 2 || uid.isEmpty() || deviceId.isEmpty() || devPk.length != 64 ||
                acctEdPk.length != 64 || acctXPk.length != 64 || sigHex.length != 128
            ) {
                return null
            }
            return DeviceCert(
                v = v,
                uid = uid,
                deviceId = deviceId,
                deviceEd25519Pk = devPk,
                accountEd25519Pk = acctEdPk,
                accountX25519Pk = acctXPk,
                label = label,
                platform = platform,
                issuedAtMs = issuedAtMs,
                sigHex = sigHex,
            )
        }
    }
}

data class DeviceRevocationNotice(
    val v: Int = 2,
    val uid: String,
    val deviceId: String,
    val revokedAtMs: Long,
    val ownerSigHex: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("v", v)
        .put("uid", uid)
        .put("device_id", deviceId)
        .put("revoked_at_ms", revokedAtMs)
        .put("owner_sig_hex", ownerSigHex)

    companion object {
        fun fromJson(obj: JSONObject): DeviceRevocationNotice? {
            val v = obj.optInt("v", 2)
            val uid = obj.optString("uid", "").trim()
            val deviceId = obj.optString("device_id", "").trim()
            val revokedAtMs = obj.optLong("revoked_at_ms", 0L)
            val ownerSigHex = obj.optString("owner_sig_hex", "").trim().lowercase(Locale.ROOT)
            if (v != 2 || uid.isEmpty() || deviceId.isEmpty() || ownerSigHex.length != 128) {
                return null
            }
            return DeviceRevocationNotice(
                v = v,
                uid = uid,
                deviceId = deviceId,
                revokedAtMs = revokedAtMs,
                ownerSigHex = ownerSigHex,
            )
        }
    }
}

data class EncryptedSocialEnvelopeResult(
    val envelope: JSONObject,
    val msgKey: ByteArray,
    val aad: ByteArray,
    val cipherSha256: String,
    val sigDigest: ByteArray,
)

data class KeyWrapV2(
    val v: Int = 2,
    val roomId: String,
    val newEpoch: Long,
    val senderUid: String,
    val recipientUid: String,
    val ephX25519Pk: String,
    val nonceHex: String,
    val wrappedKeyB64: String,
    val wrapSigHex: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("v", v)
        .put("room_id", roomId)
        .put("new_epoch", newEpoch)
        .put("sender_uid", senderUid)
        .put("recipient_uid", recipientUid)
        .put("eph_x25519_pk", ephX25519Pk)
        .put("nonce_hex", nonceHex)
        .put("wrapped_key_b64", wrappedKeyB64)
        .put("wrap_sig_hex", wrapSigHex)

    companion object {
        fun fromJson(obj: JSONObject): KeyWrapV2? {
            val v = obj.optInt("v", 0)
            val roomId = obj.optString("room_id", "").trim()
            val newEpoch = obj.optLong("new_epoch", 0L)
            val senderUid = obj.optString("sender_uid", "").trim()
            val recipientUid = obj.optString("recipient_uid", "").trim()
            val ephPk = obj.optString("eph_x25519_pk", "").trim().lowercase(Locale.ROOT)
            val nonceHex = obj.optString("nonce_hex", "").trim().lowercase(Locale.ROOT)
            val wrappedB64 = obj.optString("wrapped_key_b64", "").trim()
            val sigHex = obj.optString("wrap_sig_hex", "").trim().lowercase(Locale.ROOT)
            if (v != 2 || roomId.isEmpty() || newEpoch <= 0L || senderUid.isEmpty() || recipientUid.isEmpty() ||
                ephPk.length != 64 || nonceHex.length != 24 || wrappedB64.isEmpty() || sigHex.length != 128
            ) {
                return null
            }
            return KeyWrapV2(
                v = v,
                roomId = roomId,
                newEpoch = newEpoch,
                senderUid = senderUid,
                recipientUid = recipientUid,
                ephX25519Pk = ephPk,
                nonceHex = nonceHex,
                wrappedKeyB64 = wrappedB64,
                wrapSigHex = sigHex,
            )
        }
    }
}

data class CbinV2Header(
    val flags: Int,
    val chunkPlainSize: Int,
    val plainTotalBytes: Long,
    val baseNonce: ByteArray,
)

data class CbinV2EncryptStats(
    val totalEncryptedBytes: Long,
    val headerHex: String,
    val plainSha256: String,
    val bundleSha256: String,
    val plainTotalBytes: Long,
    val chunkCount: Int,
)

data class CbinV2DecryptStats(
    val plainTotalBytes: Long,
    val plainSha256: String,
    val bundleSha256: String,
    val totalEncryptedBytes: Long,
    val chunkCount: Int,
)

data class CbinV2BufferResult(
    val cbinBytes: ByteArray,
    val headerHex: String,
    val plainSha256: String,
    val bundleSha256: String,
    val numChunks: Int,
)

data class AdmissionTicketInput(
    val tidRaw8: ByteArray,
    val issuerNodeId: String,
    val expSec: Long,
    val maxUses: Int,
    val ownerEd25519Seed: ByteArray,
)

data class DecodedAdmissionTicket(
    val v: Int,
    val tid: String,
    val issuerNodeId: String,
    val expSec: Long,
    val maxUses: Int,
    val admSigHex: String,
    val admSigVerified: Boolean?,
    val rawAdmBodyHex: String,
)

data class EncodedFriendCardF1(
    val uri: String,
    val rawBytes: ByteArray,
    val cardSigHex: String,
    val admSigHex: String?,
)

data class DecodedFriendCardF1(
    val v: Int,
    val flags: Int,
    val reusable: Boolean,
    val uid: String,
    val safetyCode: String,
    val accountEd25519Pk: String,
    val accountX25519Pk: String,
    val cardVer: Long,
    val cid: String,
    val cardExpSec: Long,
    val displayName: String,
    val homeRelays: List<SocialRelayEndpoint>,
    val admission: DecodedAdmissionTicket?,
    val cardSigHex: String,
)

data class EncodedDeviceMigrationD1(
    val uri: String,
    val rawBytes: ByteArray,
    val confirm6: String,
    val d1KeyHex: String,
    val d1AadHex: String,
)

data class DecodedDeviceMigrationD1(
    val v: Int,
    val flags: Int,
    val uid: String,
    val accountEd25519Pk: String,
    val transferKeyHex: String,
    val nonceHex: String,
    val expSec: Long,
    val deviceEnrollToken: String,
    val confirm6: String,
    val accountMasterSeedHex: String,
    val homeRelays: List<SocialRelayEndpoint>,
)

/**
 * Pure JVM + BouncyCastle lightweight cryptography engine for CatLink v2.0.0 / v0.7.0 social domain.
 *
 * Uses BouncyCastle lightweight primitives directly (`Ed25519Signer`, `rfc7748.X25519`,
 * `HKDFBytesGenerator`) plus [CatLinkRelayCrypto] RFC 8439 ChaCha20-Poly1305 AEAD, avoiding
 * JCA SPI reflection so Android 8-15 and R8 release minification remain 100% deterministic.
 */
object SocialCrypto {

    val WIRE_PREFACE_V2: ByteArray = byteArrayOf(0x43, 0x52, 0x4c, 0x59, 0x02) // "CRLY\x02"
    val CBIN_V2_MAGIC: ByteArray = byteArrayOf(0x43, 0x42, 0x49, 0x4e, 0x02) // "CBIN\x02"
    const val CBIN_V2_HEADER_BYTES: Int = 30
    const val CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE: Int = 262_144
    const val CBIN_V2_MIN_CHUNK_PLAIN_SIZE: Int = 4_096
    const val CBIN_V2_MAX_CHUNK_PLAIN_SIZE: Int = 1_048_576
    const val CBIN_V2_MAX_PLAIN_BYTES: Long = 32L * 1024L * 1024L
    const val CBIN_V2_MAX_WIRE_BYTES: Long = CBIN_V2_MAX_PLAIN_BYTES + 64L * 1024L
    const val CBIN_V2_TAG_BYTES: Int = 16

    const val PROTOCOL_VERSION_V2: String = "CAT-RELAY-V2"
    const val DEFAULT_RELAY_SNI: String = "catrelay-v1.internal"
    const val CROCKFORD_ALPHABET: String = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    const val BUCKET_DURATION_MS: Long = 21_600_000L // 6 hours

    const val SCHEME_DM_E2EE_V2: String = "dm_e2ee_v2"
    const val SCHEME_ACCOUNT_SYNC_V2: String = "account_sync_v2"
    const val SCHEME_ROOM_SK_V2: String = "room_sk_v2"

    private val HEX_REGEX = Regex("^[0-9a-fA-F]+$")
    private val VALID_SOCIAL_UID_REGEX = Regex("^u_[A-Za-z0-9_-]{3,64}$")
    private val IPV4_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    private val CROCKFORD_LOOKUP: IntArray = IntArray(128) { -1 }.apply {
        for (i in CROCKFORD_ALPHABET.indices) {
            this[CROCKFORD_ALPHABET[i].code] = i
        }
    }
    private val secureRandom = SecureRandom()

    fun randomBytes(len: Int): ByteArray = ByteArray(len).also { secureRandom.nextBytes(it) }

    fun toHex(bytes: ByteArray): String = CatLinkRelayCrypto.toHex(bytes)

    fun fromHexExact(hex: String, expectedBytes: Int, field: String): ByteArray {
        val clean = hex.trim()
        if (clean.length != expectedBytes * 2 || !HEX_REGEX.matches(clean)) {
            throw IllegalArgumentException("$field must be ${expectedBytes * 2}-char hex")
        }
        return CatLinkRelayCrypto.fromHex(clean)
    }

    fun isHexExact(hex: String?, expectedBytes: Int): Boolean {
        val clean = hex?.trim().orEmpty()
        return clean.length == expectedBytes * 2 && HEX_REGEX.matches(clean)
    }

    private fun requireBytes(buf: ByteArray, expectedLen: Int, name: String): ByteArray {
        if (buf.size != expectedLen) {
            throw IllegalArgumentException("$name must be $expectedLen bytes, got ${buf.size}")
        }
        return buf
    }

    private fun requireNoPipe(value: String, name: String): String {
        if (value.contains('|')) {
            throw IllegalArgumentException("$name must not contain '|'")
        }
        return value
    }

    fun hkdfSha256(
        ikm: ByteArray,
        salt: ByteArray,
        info: ByteArray,
        length: Int = 32,
    ): ByteArray {
        require(length > 0) { "HKDF length must be positive" }
        val gen = HKDFBytesGenerator(SHA256Digest())
        gen.init(HKDFParameters(ikm, salt, info))
        val out = ByteArray(length)
        gen.generateBytes(out, 0, length)
        return out
    }

    fun hkdfSha256(
        ikm: ByteArray,
        salt: String,
        info: String,
        length: Int = 32,
    ): ByteArray = hkdfSha256(
        ikm = ikm,
        salt = salt.toByteArray(Charsets.UTF_8),
        info = info.toByteArray(Charsets.UTF_8),
        length = length,
    )

    fun clampX25519Scalar(raw32: ByteArray): ByteArray {
        requireBytes(raw32, 32, "x25519_scalar")
        val out = raw32.copyOf()
        out[0] = (out[0].toInt() and 248).toByte()
        out[31] = ((out[31].toInt() and 127) or 64).toByte()
        return out
    }

    fun ed25519PublicFromSeed(seed32: ByteArray): ByteArray {
        requireBytes(seed32, 32, "ed25519_seed")
        return Ed25519PrivateKeyParameters(seed32, 0).generatePublicKey().encoded
    }

    fun ed25519Sign(seed32: ByteArray, message: ByteArray): ByteArray {
        requireBytes(seed32, 32, "ed25519_seed")
        val signer = Ed25519Signer()
        signer.init(true, Ed25519PrivateKeyParameters(seed32, 0))
        signer.update(message, 0, message.size)
        return signer.generateSignature()
    }

    fun ed25519Verify(pub32: ByteArray, message: ByteArray, sig64: ByteArray): Boolean {
        if (pub32.size != 32 || sig64.size != 64) return false
        return try {
            val verifier = Ed25519Signer()
            verifier.init(false, Ed25519PublicKeyParameters(pub32, 0))
            verifier.update(message, 0, message.size)
            verifier.verifySignature(sig64)
        } catch (_: Throwable) {
            false
        }
    }

    fun x25519PublicFromPrivate(priv32: ByteArray): ByteArray {
        val clamped = clampX25519Scalar(priv32)
        val out = ByteArray(X25519.POINT_SIZE)
        X25519.generatePublicKey(clamped, 0, out, 0)
        return out
    }

    fun x25519SharedSecret(priv32: ByteArray, peerPub32: ByteArray): ByteArray {
        val clamped = clampX25519Scalar(priv32)
        requireBytes(peerPub32, 32, "x25519_peer_pub")
        val ss = ByteArray(X25519.POINT_SIZE)
        val ok = X25519.calculateAgreement(clamped, 0, peerPub32, 0, ss, 0)
        var acc = 0
        for (b in ss) {
            acc = acc or (b.toInt() and 0xff)
        }
        if (!ok || acc == 0) {
            throw SecurityException("X25519_LOW_ORDER_POINT: shared secret is all zeros")
        }
        return ss
    }

    // ---- Crockford Base32 & 56-char Offline Recovery Code ----

    fun encodeCrockfordBase32(bytes: ByteArray): String {
        var bits = 0
        var value = 0
        val out = StringBuilder((bytes.size * 8 + 4) / 5)
        for (b in bytes) {
            value = (value shl 8) or (b.toInt() and 0xff)
            bits += 8
            while (bits >= 5) {
                val idx = (value ushr (bits - 5)) and 31
                out.append(CROCKFORD_ALPHABET[idx])
                bits -= 5
            }
        }
        if (bits > 0) {
            val idx = (value shl (5 - bits)) and 31
            out.append(CROCKFORD_ALPHABET[idx])
        }
        return out.toString()
    }

    fun decodeCrockfordBase32(input: String): ByteArray {
        val cleaned = StringBuilder(input.length)
        for (rawCh in input) {
            if (rawCh.isWhitespace() || rawCh == '-') continue
            val upper = rawCh.uppercaseChar()
            val mapped = when (upper) {
                'I', 'L' -> '1'
                'O' -> '0'
                else -> upper
            }
            cleaned.append(mapped)
        }
        if (cleaned.isEmpty()) {
            throw IllegalArgumentException("RECOVERY_CODE_INVALID: empty Crockford Base32 input")
        }
        var bits = 0
        var value = 0
        val out = ByteArrayOutputStream((cleaned.length * 5) / 8 + 1)
        for (i in 0 until cleaned.length) {
            val ch = cleaned[i]
            val code = ch.code
            val v = if (code in 0 until 128) CROCKFORD_LOOKUP[code] else -1
            if (v < 0) {
                throw IllegalArgumentException("RECOVERY_CODE_INVALID: invalid Crockford char '$ch'")
            }
            value = (value shl 5) or v
            bits += 5
            if (bits >= 8) {
                out.write((value ushr (bits - 8)) and 0xff)
                bits -= 8
            }
        }
        if (bits > 0 && (value and ((1 shl bits) - 1)) != 0) {
            throw IllegalArgumentException("RECOVERY_CODE_INVALID: non-zero trailing Crockford bits")
        }
        return out.toByteArray()
    }

    fun encodeRecoveryCode(masterSeed32: ByteArray): String {
        requireBytes(masterSeed32, 32, "account_master_seed")
        val prefix = "CATLINK-REC-V2".toByteArray(Charsets.UTF_8)
        val chk3 = CatLinkRelayCrypto.sha256(prefix + masterSeed32).copyOfRange(0, 3)
        val raw35 = ByteArray(35)
        System.arraycopy(masterSeed32, 0, raw35, 0, 32)
        System.arraycopy(chk3, 0, raw35, 32, 3)
        val b32 = encodeCrockfordBase32(raw35)
        if (b32.length != 56) {
            throw IllegalStateException("Expected 56 Crockford chars, got ${b32.length}")
        }
        val sb = StringBuilder(56 + 13)
        var i = 0
        while (i < 56) {
            if (i > 0) sb.append('-')
            sb.append(b32, i, i + 4)
            i += 4
        }
        return sb.toString()
    }

    fun decodeRecoveryCode(code: String): ByteArray {
        val raw = decodeCrockfordBase32(code)
        if (raw.size != 35) {
            throw IllegalArgumentException("RECOVERY_CODE_INVALID: expected 35 bytes, got ${raw.size}")
        }
        val seed = raw.copyOfRange(0, 32)
        val chk = raw.copyOfRange(32, 35)
        val prefix = "CATLINK-REC-V2".toByteArray(Charsets.UTF_8)
        val expected = CatLinkRelayCrypto.sha256(prefix + seed).copyOfRange(0, 3)
        if (!MessageDigest.isEqual(chk, expected)) {
            throw SecurityException("RECOVERY_CODE_CHECKSUM_MISMATCH: checksum failed")
        }
        return seed
    }

    // ---- Identity & Authority Derivation ----

    fun deriveUidFromEd25519Pk(edPk32: ByteArray): String {
        requireBytes(edPk32, 32, "ed25519_pk")
        return "u_" + CatLinkRelayCrypto.sha256Hex(edPk32).substring(0, 20)
    }

    fun deriveUidFromEd25519PkHex(edPkHex: String): String =
        deriveUidFromEd25519Pk(fromHexExact(edPkHex, 32, "ed25519_pk"))

    fun deriveSafetyCode(edPk32: ByteArray, xPk32: ByteArray): String {
        requireBytes(edPk32, 32, "ed25519_pk")
        requireBytes(xPk32, 32, "x25519_pk")
        val combined = ByteArray(64)
        System.arraycopy(edPk32, 0, combined, 0, 32)
        System.arraycopy(xPk32, 0, combined, 32, 32)
        val h = CatLinkRelayCrypto.sha256Hex(combined).substring(0, 12).uppercase(Locale.ROOT)
        return "${h.substring(0, 4)}-${h.substring(4, 8)}-${h.substring(8, 12)}"
    }

    fun deriveSafetyCodeHex(edPkHex: String, xPkHex: String): String = deriveSafetyCode(
        fromHexExact(edPkHex, 32, "ed25519_pk"),
        fromHexExact(xPkHex, 32, "x25519_pk"),
    )

    fun deriveAccountIdentity(masterSeed32: ByteArray): AccountIdentity {
        val seed = requireBytes(masterSeed32, 32, "account_master_seed").copyOf()
        val salt = "CATLINK-ID-SALT-V2".toByteArray(Charsets.UTF_8)
        val edSeed = hkdfSha256(seed, salt, "CATLINK-ED25519-ID-V2".toByteArray(Charsets.UTF_8), 32)
        val edPk = ed25519PublicFromSeed(edSeed)
        val xSk = clampX25519Scalar(hkdfSha256(seed, salt, "CATLINK-X25519-ID-V2".toByteArray(Charsets.UTF_8), 32))
        val xPk = x25519PublicFromPrivate(xSk)
        val syncKey = hkdfSha256(seed, salt, "CATLINK-ACCOUNT-SYNC-V2".toByteArray(Charsets.UTF_8), 32)
        val storeKey = hkdfSha256(seed, salt, "CATLINK-LOCAL-STORE-V2".toByteArray(Charsets.UTF_8), 32)
        val uid = deriveUidFromEd25519Pk(edPk)
        val safetyCode = deriveSafetyCode(edPk, xPk)
        return AccountIdentity(
            masterSeed = seed,
            recoveryCode = encodeRecoveryCode(seed),
            uid = uid,
            safetyCode = safetyCode,
            ed25519Seed = edSeed,
            ed25519Pk = edPk,
            ed25519PkHex = toHex(edPk),
            x25519Sk = xSk,
            x25519Pk = xPk,
            x25519PkHex = toHex(xPk),
            accountSyncKey = syncKey,
            localStoreKey = storeKey,
        )
    }

    fun deriveClusterAuthorityKeys(clusterSecret: String): ClusterAuthorityKeys {
        val salt = "CATLINK-CLUSTER-SALT-V2".toByteArray(Charsets.UTF_8)
        val ikm = clusterSecret.toByteArray(Charsets.UTF_8)
        val topoSeed = hkdfSha256(ikm, salt, "CATLINK-TOPOLOGY-ED25519-V2".toByteArray(Charsets.UTF_8), 32)
        val topoPk = ed25519PublicFromSeed(topoSeed)
        val issuerSeed = hkdfSha256(ikm, salt, "CATLINK-ISSUER-ED25519-V2".toByteArray(Charsets.UTF_8), 32)
        val issuerPk = ed25519PublicFromSeed(issuerSeed)
        return ClusterAuthorityKeys(
            topologyEdSeed = topoSeed,
            topologyEdPk = topoPk,
            topologyEdPkHex = toHex(topoPk),
            issuerEdSeed = issuerSeed,
            issuerEdPk = issuerPk,
            issuerEdPkHex = toHex(issuerPk),
        )
    }

    fun canonicalDmId(uidA: String, uidB: String): String {
        val a = requireNoPipe(uidA.trim(), "uidA")
        val b = requireNoPipe(uidB.trim(), "uidB")
        if (!VALID_SOCIAL_UID_REGEX.matches(a) || !VALID_SOCIAL_UID_REGEX.matches(b) || a == b) {
            throw IllegalArgumentException("INVALID_DM_PAIR: $a, $b")
        }
        return if (a < b) "dm:$a:$b" else "dm:$b:$a"
    }

    fun isValidCanonicalDmId(dmId: String, expectedPeerUid: String? = null): Boolean {
        val parts = dmId.trim().split(':')
        if (parts.size != 3 || parts[0] != "dm") return false
        val a = parts[1]
        val b = parts[2]
        if (!VALID_SOCIAL_UID_REGEX.matches(a) || !VALID_SOCIAL_UID_REGEX.matches(b)) return false
        if (a >= b) return false
        if (!expectedPeerUid.isNullOrBlank() && a != expectedPeerUid && b != expectedPeerUid) return false
        return true
    }

    fun normalizeUserMailbox(uid: String): String {
        val clean = uid.trim()
        return if (clean.startsWith("u:")) clean else "u:$clean"
    }

    // ---- Device Certificates, Revocation & Handshake Auth v2 ----

    fun signDeviceCert(
        accountIdentity: AccountIdentity,
        deviceId: String,
        deviceEd25519PkHex: String,
        label: String,
        platform: String,
        issuedAtMs: Long,
    ): DeviceCert {
        val cleanDevId = requireNoPipe(deviceId.trim(), "device_id")
        val cleanDevPk = toHex(fromHexExact(deviceEd25519PkHex, 32, "device_ed25519_pk"))
        val body = JSONObject()
            .put("v", 2)
            .put("uid", accountIdentity.uid)
            .put("device_id", cleanDevId)
            .put("device_ed25519_pk", cleanDevPk)
            .put("account_ed25519_pk", accountIdentity.ed25519PkHex)
            .put("account_x25519_pk", accountIdentity.x25519PkHex)
            .put("label", label)
            .put("platform", platform)
            .put("issued_at_ms", issuedAtMs)
        val canonical = CatLinkRelayCrypto.canonicalJson(body)
        val sig = ed25519Sign(accountIdentity.ed25519Seed, "CAT-DEVCERT-V2|$canonical".toByteArray(Charsets.UTF_8))
        return DeviceCert(
            v = 2,
            uid = accountIdentity.uid,
            deviceId = cleanDevId,
            deviceEd25519Pk = cleanDevPk,
            accountEd25519Pk = accountIdentity.ed25519PkHex,
            accountX25519Pk = accountIdentity.x25519PkHex,
            label = label,
            platform = platform,
            issuedAtMs = issuedAtMs,
            sigHex = toHex(sig),
        )
    }

    fun verifyDeviceCert(cert: DeviceCert): Boolean {
        if (cert.v != 2 || cert.deviceId.isBlank() || cert.deviceId.contains('|')) return false
        return try {
            val acctEd = fromHexExact(cert.accountEd25519Pk, 32, "account_ed25519_pk")
            if (cert.uid != deriveUidFromEd25519Pk(acctEd)) return false
            fromHexExact(cert.deviceEd25519Pk, 32, "device_ed25519_pk")
            fromHexExact(cert.accountX25519Pk, 32, "account_x25519_pk")
            val sig = fromHexExact(cert.sigHex, 64, "sig_hex")
            val body = cert.toJson().apply { remove("sig_hex") }
            val canonical = CatLinkRelayCrypto.canonicalJson(body)
            ed25519Verify(acctEd, "CAT-DEVCERT-V2|$canonical".toByteArray(Charsets.UTF_8), sig)
        } catch (_: Throwable) {
            false
        }
    }

    fun verifyDeviceCertJson(certJson: JSONObject): Boolean {
        val cert = DeviceCert.fromJson(certJson) ?: return false
        if (!verifyDeviceCert(cert)) return false
        // Also ensure unknown fields weren't omitted if caller passed extra keys: sign body from raw JSON
        return try {
            val acctEd = fromHexExact(cert.accountEd25519Pk, 32, "account_ed25519_pk")
            val sig = fromHexExact(cert.sigHex, 64, "sig_hex")
            val rawCopy = JSONObject(certJson.toString()).apply { remove("sig_hex") }
            val canonical = CatLinkRelayCrypto.canonicalJson(rawCopy)
            ed25519Verify(acctEd, "CAT-DEVCERT-V2|$canonical".toByteArray(Charsets.UTF_8), sig)
        } catch (_: Throwable) {
            false
        }
    }

    fun signDeviceRevocationNotice(
        accountIdentity: AccountIdentity,
        deviceId: String,
        revokedAtMs: Long,
    ): DeviceRevocationNotice {
        val cleanDevId = requireNoPipe(deviceId.trim(), "device_id")
        val body = JSONObject()
            .put("v", 2)
            .put("uid", accountIdentity.uid)
            .put("device_id", cleanDevId)
            .put("revoked_at_ms", revokedAtMs)
        val canonical = CatLinkRelayCrypto.canonicalJson(body)
        val sig = ed25519Sign(accountIdentity.ed25519Seed, "CAT-DEVREV-V2|$canonical".toByteArray(Charsets.UTF_8))
        return DeviceRevocationNotice(
            v = 2,
            uid = accountIdentity.uid,
            deviceId = cleanDevId,
            revokedAtMs = revokedAtMs,
            ownerSigHex = toHex(sig),
        )
    }

    fun verifyDeviceRevocationNotice(notice: DeviceRevocationNotice, accountEd25519PkHex: String): Boolean {
        if (notice.v != 2) return false
        return try {
            val acctEd = fromHexExact(accountEd25519PkHex, 32, "account_ed25519_pk")
            if (notice.uid != deriveUidFromEd25519Pk(acctEd)) return false
            val sig = fromHexExact(notice.ownerSigHex, 64, "owner_sig_hex")
            val body = notice.toJson().apply { remove("owner_sig_hex") }
            val canonical = CatLinkRelayCrypto.canonicalJson(body)
            ed25519Verify(acctEd, "CAT-DEVREV-V2|$canonical".toByteArray(Charsets.UTF_8), sig)
        } catch (_: Throwable) {
            false
        }
    }

    fun computeAuthV2ClusterHmac(
        clusterSecret: String,
        challenge: String,
        peerId: String,
        machineId: String,
        role: String,
        timestampMs: Long,
    ): String {
        val payload = "CAT-AUTH-V2-CLUSTER|${requireNoPipe(challenge, "challenge")}|" +
            "${requireNoPipe(peerId, "peer_id")}|${requireNoPipe(machineId, "machine_id")}|" +
            "${requireNoPipe(role, "role")}|$timestampMs"
        return CatLinkRelayCrypto.hmacSha256Hex(clusterSecret, payload)
    }

    fun signAuthV2User(
        deviceEd25519Seed: ByteArray,
        challenge: String,
        uid: String,
        deviceId: String,
        timestampMs: Long,
    ): String {
        val payload = "CAT-AUTH-V2-USER|${requireNoPipe(challenge, "challenge")}|" +
            "${requireNoPipe(uid, "uid")}|${requireNoPipe(deviceId, "device_id")}|$timestampMs"
        return toHex(ed25519Sign(deviceEd25519Seed, payload.toByteArray(Charsets.UTF_8)))
    }

    fun verifyAuthV2User(
        deviceEd25519PkHex: String,
        challenge: String,
        uid: String,
        deviceId: String,
        timestampMs: Long,
        sigHex: String,
    ): Boolean {
        return try {
            val payload = "CAT-AUTH-V2-USER|${requireNoPipe(challenge, "challenge")}|" +
                "${requireNoPipe(uid, "uid")}|${requireNoPipe(deviceId, "device_id")}|$timestampMs"
            ed25519Verify(
                fromHexExact(deviceEd25519PkHex, 32, "device_ed25519_pk"),
                payload.toByteArray(Charsets.UTF_8),
                fromHexExact(sigHex, 64, "device_sig_hex"),
            )
        } catch (_: Throwable) {
            false
        }
    }

    fun signRecoveryEnroll(
        accountEd25519Seed: ByteArray,
        challenge: String,
        uid: String,
        deviceId: String,
        timestampMs: Long,
    ): String {
        val payload = "CAT-RECOVERY-ENROLL-V2|${requireNoPipe(challenge, "challenge")}|" +
            "${requireNoPipe(uid, "uid")}|${requireNoPipe(deviceId, "device_id")}|$timestampMs"
        return toHex(ed25519Sign(accountEd25519Seed, payload.toByteArray(Charsets.UTF_8)))
    }

    fun verifyPublicTopology(publicTopology: JSONObject, topologyEd25519PkHex: String): Boolean {
        return try {
            if (!isHexExact(topologyEd25519PkHex, 32)) return false
            val sigHex = publicTopology.optString("topology_sig_hex", "").trim()
            if (!isHexExact(sigHex, 64)) return false
            val nodesArr = publicTopology.optJSONArray("nodes") ?: return false
            if (!publicTopology.has("epoch") || !publicTopology.has("updated_at_ms")) return false
            val body = JSONObject()
                .put("epoch", publicTopology.optLong("epoch", 0L))
                .put("updated_at_ms", publicTopology.optLong("updated_at_ms", 0L))
                .put("nodes", nodesArr)
            val canonical = CatLinkRelayCrypto.canonicalJson(body)
            ed25519Verify(
                fromHexExact(topologyEd25519PkHex, 32, "topology_ed25519_pk"),
                "CAT-PUB-TOPO-V2|$canonical".toByteArray(Charsets.UTF_8),
                fromHexExact(sigHex, 64, "topology_sig_hex"),
            )
        } catch (_: Throwable) {
            false
        }
    }

    // ---- E2EE Keys, Envelopes (dm_e2ee_v2 / account_sync_v2 / room_sk_v2) & key_wrap_v2 ----

    fun deriveDmRootKey(
        selfX25519Sk: ByteArray,
        peerX25519Pk: ByteArray,
        selfUid: String,
        peerUid: String,
        selfX25519Pk: ByteArray,
    ): ByteArray {
        val dmId = canonicalDmId(selfUid, peerUid)
        val ss = x25519SharedSecret(selfX25519Sk, peerX25519Pk)
        val selfHex = toHex(requireBytes(selfX25519Pk, 32, "self_x25519_pk"))
        val peerHex = toHex(requireBytes(peerX25519Pk, 32, "peer_x25519_pk"))
        val info = if (selfUid < peerUid) "$selfHex|$peerHex" else "$peerHex|$selfHex"
        return hkdfSha256(
            ikm = ss,
            salt = "CAT-DM-ROOT-V2|$dmId".toByteArray(Charsets.UTF_8),
            info = info.toByteArray(Charsets.UTF_8),
            length = 32,
        )
    }

    fun deriveDmMessageKey(
        dmEpochKey32: ByteArray,
        msgSalt16: ByteArray,
        dmId: String,
        msgId: String,
        keyEpoch: Long = 1L,
    ): ByteArray = hkdfSha256(
        ikm = requireBytes(dmEpochKey32, 32, "dm_epoch_key"),
        salt = requireBytes(msgSalt16, 16, "msg_salt"),
        info = "CAT-DM-MSG-V2|${requireNoPipe(dmId, "dm_id")}|${requireNoPipe(msgId, "msg_id")}|$keyEpoch"
            .toByteArray(Charsets.UTF_8),
        length = 32,
    )

    fun deriveAccountSyncMessageKey(
        accountSyncKey32: ByteArray,
        msgSalt16: ByteArray,
        uid: String,
        msgId: String,
    ): ByteArray = hkdfSha256(
        ikm = requireBytes(accountSyncKey32, 32, "account_sync_key"),
        salt = requireBytes(msgSalt16, 16, "msg_salt"),
        info = "CAT-ACCT-SYNC-V2|${requireNoPipe(uid, "uid")}|${requireNoPipe(msgId, "msg_id")}"
            .toByteArray(Charsets.UTF_8),
        length = 32,
    )

    fun deriveRoomMessageKey(
        roomEpochKey32: ByteArray,
        msgSalt16: ByteArray,
        roomId: String,
        msgId: String,
        keyEpoch: Long = 1L,
    ): ByteArray = hkdfSha256(
        ikm = requireBytes(roomEpochKey32, 32, "room_epoch_key"),
        salt = requireBytes(msgSalt16, 16, "msg_salt"),
        info = "CAT-ROOM-MSG-V2|${requireNoPipe(roomId, "room_id")}|${requireNoPipe(msgId, "msg_id")}|$keyEpoch"
            .toByteArray(Charsets.UTF_8),
        length = 32,
    )

    fun computeKeyId(epochKey32: ByteArray): String =
        CatLinkRelayCrypto.sha256Hex(requireBytes(epochKey32, 32, "epoch_key")).substring(0, 16)

    fun buildEnvelopeV2Aad(
        encScheme: String,
        keyEpoch: Long,
        keyId: String,
        msgId: String,
        fromUid: String,
        fromPeer: String,
        targetEntity: String,
        originKind: String,
        compression: String = "none",
        createdAtMs: Long,
        msgSaltHex: String,
    ): ByteArray {
        val joined = listOf(
            "CAT-ENV-V2",
            requireNoPipe(encScheme, "enc_scheme"),
            keyEpoch.toString(),
            requireNoPipe(keyId, "key_id"),
            requireNoPipe(msgId, "msg_id"),
            requireNoPipe(fromUid, "from_uid"),
            requireNoPipe(fromPeer, "from_peer"),
            requireNoPipe(targetEntity, "target_entity"),
            requireNoPipe(originKind, "origin_kind"),
            requireNoPipe(compression, "compression"),
            createdAtMs.toString(),
            requireNoPipe(msgSaltHex, "msg_salt_hex"),
        ).joinToString("|")
        return joined.toByteArray(Charsets.UTF_8)
    }

    fun buildEnvelopeV2SignDigest(
        aad: ByteArray,
        nonce12: ByteArray,
        ciphertext: ByteArray,
    ): ByteArray {
        requireBytes(nonce12, 12, "nonce")
        val md = MessageDigest.getInstance("SHA-256")
        md.update("CAT-SIG-V2|".toByteArray(Charsets.UTF_8))
        val lenBe = ByteArray(4)
        writeUInt32BE(lenBe, 0, aad.size.toLong())
        md.update(lenBe)
        md.update(aad)
        md.update(nonce12)
        md.update(ciphertext)
        return md.digest()
    }

    fun encryptSocialEnvelope(
        encScheme: String,
        epochKey32: ByteArray,
        keyEpoch: Long = 1L,
        msgId: String,
        dedupeKey: String,
        fromUid: String,
        fromPeer: String,
        fromMachine: String = "android",
        targetEntity: String,
        originKind: String = "human_peer",
        createdAtMs: Long = System.currentTimeMillis(),
        ttlSec: Long = 1_209_600L,
        compression: String = "none",
        plainPayloadJson: String,
        deviceEd25519Seed: ByteArray,
        senderDeviceCert: DeviceCert? = null,
        msgSalt16: ByteArray = randomBytes(16),
        nonce12: ByteArray = randomBytes(12),
    ): EncryptedSocialEnvelopeResult {
        requireBytes(epochKey32, 32, "epoch_key")
        requireBytes(msgSalt16, 16, "msg_salt")
        requireBytes(nonce12, 12, "nonce")
        val keyId = computeKeyId(epochKey32)
        val msgSaltHex = toHex(msgSalt16)
        val nonceHex = toHex(nonce12)

        val msgKey = when (encScheme) {
            SCHEME_DM_E2EE_V2 -> deriveDmMessageKey(epochKey32, msgSalt16, targetEntity, msgId, keyEpoch)
            SCHEME_ACCOUNT_SYNC_V2 -> deriveAccountSyncMessageKey(epochKey32, msgSalt16, fromUid, msgId)
            SCHEME_ROOM_SK_V2 -> deriveRoomMessageKey(epochKey32, msgSalt16, targetEntity, msgId, keyEpoch)
            else -> throw IllegalArgumentException("UNSUPPORTED_ENC_SCHEME: $encScheme")
        }

        val rawPlain = plainPayloadJson.toByteArray(Charsets.UTF_8)
        val aad = buildEnvelopeV2Aad(
            encScheme = encScheme,
            keyEpoch = keyEpoch,
            keyId = keyId,
            msgId = msgId,
            fromUid = fromUid,
            fromPeer = fromPeer,
            targetEntity = targetEntity,
            originKind = originKind,
            compression = compression,
            createdAtMs = createdAtMs,
            msgSaltHex = msgSaltHex,
        )
        val ciphertext = CatLinkRelayCrypto.chacha20Poly1305Encrypt(msgKey, nonce12, rawPlain, aad)
        val cipherSha256 = CatLinkRelayCrypto.sha256Hex(nonce12 + ciphertext)
        val sigDigest = buildEnvelopeV2SignDigest(aad, nonce12, ciphertext)
        val senderSigHex = toHex(ed25519Sign(deviceEd25519Seed, sigDigest))

        val env = JSONObject()
            .put("msg_id", msgId)
            .put("dedupe_key", dedupeKey)
            .put("from_peer", fromPeer)
            .put("from_uid", fromUid)
            .put("from_machine", fromMachine)
            .put("target_entity", targetEntity)
            .put("origin_kind", originKind)
            .put("enc_scheme", encScheme)
            .put("key_epoch", keyEpoch)
            .put("key_id", keyId)
            .put("msg_salt_hex", msgSaltHex)
            .put("sender_sig_hex", senderSigHex)
            .put("created_at_ms", createdAtMs)
            .put("ttl_sec", ttlSec)
            .put("compression", compression)
            .put("nonce_hex", nonceHex)
            .put("ciphertext_b64", Base64.getEncoder().encodeToString(ciphertext))
            .put("plain_sha256", cipherSha256)
        if (senderDeviceCert != null) {
            env.put("sender_device_cert", senderDeviceCert.toJson())
        }
        return EncryptedSocialEnvelopeResult(
            envelope = env,
            msgKey = msgKey,
            aad = aad,
            cipherSha256 = cipherSha256,
            sigDigest = sigDigest,
        )
    }

    fun decryptSocialEnvelope(
        envelope: JSONObject,
        epochKey32: ByteArray,
        senderDeviceEd25519PkHex: String,
    ): JSONObject {
        val raw = decryptSocialEnvelopeRawString(envelope, epochKey32, senderDeviceEd25519PkHex)
        return JSONObject(raw)
    }

    fun decryptSocialEnvelopeRawString(
        envelope: JSONObject,
        epochKey32: ByteArray,
        senderDeviceEd25519PkHex: String,
    ): String {
        val nonceBuf = fromHexExact(envelope.optString("nonce_hex", ""), 12, "nonce_hex")
        val saltBuf = fromHexExact(envelope.optString("msg_salt_hex", ""), 16, "msg_salt_hex")
        val ctB64 = envelope.optString("ciphertext_b64", "").trim()
        if (ctB64.isEmpty()) throw IllegalArgumentException("INVALID_ENVELOPE: empty ciphertext_b64")
        val ciphertext = Base64.getDecoder().decode(ctB64)
        val expectedCipherHash = CatLinkRelayCrypto.sha256Hex(nonceBuf + ciphertext)
        val declaredHash = envelope.optString("plain_sha256", "")
        if (!CatLinkRelayCrypto.constantTimeHexEquals(expectedCipherHash, declaredHash)) {
            throw SecurityException("CIPHER_HASH_MISMATCH: plain_sha256 != SHA256(nonce||ciphertext)")
        }
        val expectedKeyId = computeKeyId(epochKey32)
        val gotKeyId = envelope.optString("key_id", "").trim().lowercase(Locale.ROOT)
        if (gotKeyId != expectedKeyId) {
            throw SecurityException("KEY_ID_MISMATCH: expected=$expectedKeyId got=$gotKeyId")
        }

        val encScheme = envelope.optString("enc_scheme", "")
        val keyEpoch = envelope.optLong("key_epoch", 1L)
        val msgId = envelope.optString("msg_id", "")
        val fromUid = envelope.optString("from_uid", "")
        val fromPeer = envelope.optString("from_peer", "")
        val targetEntity = envelope.optString("target_entity", "")
        val originKind = envelope.optString("origin_kind", "")
        val compression = envelope.optString("compression", "none").ifBlank { "none" }
        val createdAtMs = envelope.optLong("created_at_ms", 0L)
        val msgSaltHex = envelope.optString("msg_salt_hex", "").lowercase(Locale.ROOT)
        val senderSigHex = envelope.optString("sender_sig_hex", "")

        val aad = buildEnvelopeV2Aad(
            encScheme = encScheme,
            keyEpoch = keyEpoch,
            keyId = gotKeyId,
            msgId = msgId,
            fromUid = fromUid,
            fromPeer = fromPeer,
            targetEntity = targetEntity,
            originKind = originKind,
            compression = compression,
            createdAtMs = createdAtMs,
            msgSaltHex = msgSaltHex,
        )
        val sigDigest = buildEnvelopeV2SignDigest(aad, nonceBuf, ciphertext)
        val sigOk = ed25519Verify(
            fromHexExact(senderDeviceEd25519PkHex, 32, "sender_device_ed25519_pk"),
            sigDigest,
            fromHexExact(senderSigHex, 64, "sender_sig_hex"),
        )
        if (!sigOk) {
            throw SecurityException("SENDER_SIG_INVALID: Ed25519 sender_sig_hex verification failed")
        }

        val msgKey = when (encScheme) {
            SCHEME_DM_E2EE_V2 -> deriveDmMessageKey(epochKey32, saltBuf, targetEntity, msgId, keyEpoch)
            SCHEME_ACCOUNT_SYNC_V2 -> deriveAccountSyncMessageKey(epochKey32, saltBuf, fromUid, msgId)
            SCHEME_ROOM_SK_V2 -> deriveRoomMessageKey(epochKey32, saltBuf, targetEntity, msgId, keyEpoch)
            else -> throw IllegalArgumentException("UNSUPPORTED_ENC_SCHEME: $encScheme")
        }
        val decrypted = CatLinkRelayCrypto.chacha20Poly1305Decrypt(msgKey, nonceBuf, ciphertext, aad)
        val plainBytes = CatLinkRelayCrypto.decompressEnvelopePayload(
            decrypted = decrypted,
            compression = compression,
            expectedPlainSha256 = "",
            maxOutputBytes = 4 * 1024 * 1024,
        )
        return String(plainBytes, Charsets.UTF_8)
    }

    fun wrapEpochKeyV2(
        roomId: String,
        newEpoch: Long,
        senderUid: String,
        recipientUid: String,
        recipientX25519PkHex: String,
        epochKey32: ByteArray,
        senderDeviceEd25519Seed: ByteArray,
        ephX25519Sk: ByteArray = randomBytes(32),
        nonce12: ByteArray = randomBytes(12),
    ): KeyWrapV2 {
        val ephSk = clampX25519Scalar(ephX25519Sk)
        val ephPk = x25519PublicFromPrivate(ephSk)
        val recPk = fromHexExact(recipientX25519PkHex, 32, "recipient_x25519_pk")
        val ss = x25519SharedSecret(ephSk, recPk)
        val salt = ephPk + recPk
        val info = "CAT-KEY-WRAP-V2|${requireNoPipe(roomId, "room_id")}|$newEpoch|" +
            "${requireNoPipe(senderUid, "sender_uid")}|${requireNoPipe(recipientUid, "recipient_uid")}"
        val wrapKey = hkdfSha256(ss, salt, info.toByteArray(Charsets.UTF_8), 32)
        val ephPkHex = toHex(ephPk)
        val aad = "CAT-KEY-WRAP-AAD-V2|$roomId|$newEpoch|$senderUid|$recipientUid|$ephPkHex"
            .toByteArray(Charsets.UTF_8)
        requireBytes(nonce12, 12, "nonce12")
        requireBytes(epochKey32, 32, "epoch_key")
        val ct = CatLinkRelayCrypto.chacha20Poly1305Encrypt(wrapKey, nonce12, epochKey32, aad)
        val sigInput = CatLinkRelayCrypto.sha256(
            "CAT-KEY-WRAP-SIG-V2|".toByteArray(Charsets.UTF_8) + aad + nonce12 + ct
        )
        val wrapSig = ed25519Sign(senderDeviceEd25519Seed, sigInput)
        return KeyWrapV2(
            v = 2,
            roomId = roomId,
            newEpoch = newEpoch,
            senderUid = senderUid,
            recipientUid = recipientUid,
            ephX25519Pk = ephPkHex,
            nonceHex = toHex(nonce12),
            wrappedKeyB64 = Base64.getEncoder().encodeToString(ct),
            wrapSigHex = toHex(wrapSig),
        )
    }

    fun unwrapEpochKeyV2(
        wrapped: KeyWrapV2,
        recipientX25519Sk: ByteArray,
        recipientX25519PkHex: String,
        senderDeviceEd25519PkHex: String,
    ): ByteArray {
        val ephPk = fromHexExact(wrapped.ephX25519Pk, 32, "eph_x25519_pk")
        val recPk = fromHexExact(recipientX25519PkHex, 32, "recipient_x25519_pk")
        val nonceBuf = fromHexExact(wrapped.nonceHex, 12, "nonce_hex")
        val ct = Base64.getDecoder().decode(wrapped.wrappedKeyB64)
        val aad = (
            "CAT-KEY-WRAP-AAD-V2|${requireNoPipe(wrapped.roomId, "room_id")}|${wrapped.newEpoch}|" +
                "${requireNoPipe(wrapped.senderUid, "sender_uid")}|${requireNoPipe(wrapped.recipientUid, "recipient_uid")}|" +
                wrapped.ephX25519Pk.lowercase(Locale.ROOT)
            ).toByteArray(Charsets.UTF_8)
        val sigInput = CatLinkRelayCrypto.sha256(
            "CAT-KEY-WRAP-SIG-V2|".toByteArray(Charsets.UTF_8) + aad + nonceBuf + ct
        )
        val sigOk = ed25519Verify(
            fromHexExact(senderDeviceEd25519PkHex, 32, "sender_device_ed25519_pk"),
            sigInput,
            fromHexExact(wrapped.wrapSigHex, 64, "wrap_sig_hex"),
        )
        if (!sigOk) {
            throw SecurityException("KEY_WRAP_SIG_INVALID: key_wrap_v2 signature invalid")
        }
        val ss = x25519SharedSecret(recipientX25519Sk, ephPk)
        val salt = ephPk + recPk
        val info = "CAT-KEY-WRAP-V2|${wrapped.roomId}|${wrapped.newEpoch}|${wrapped.senderUid}|${wrapped.recipientUid}"
        val wrapKey = hkdfSha256(ss, salt, info.toByteArray(Charsets.UTF_8), 32)
        val plain = CatLinkRelayCrypto.chacha20Poly1305Decrypt(wrapKey, nonceBuf, ct, aad)
        return requireBytes(plain, 32, "unwrapped_epoch_key")
    }

    // ---- CBIN-V2 Streaming Attachment Encryption / Decryption ----

    fun encodeCbinV2Header(
        chunkPlainSize: Int,
        plainTotalBytes: Long,
        baseNonce: ByteArray,
    ): ByteArray {
        require(chunkPlainSize in CBIN_V2_MIN_CHUNK_PLAIN_SIZE..CBIN_V2_MAX_CHUNK_PLAIN_SIZE) {
            "CBIN-V2 chunk_plain_size out of range: $chunkPlainSize"
        }
        require(plainTotalBytes in 1L..CBIN_V2_MAX_PLAIN_BYTES) {
            "CBIN-V2 plain_total_bytes out of range: $plainTotalBytes"
        }
        requireBytes(baseNonce, 12, "base_nonce")
        val out = ByteArray(CBIN_V2_HEADER_BYTES)
        System.arraycopy(CBIN_V2_MAGIC, 0, out, 0, CBIN_V2_MAGIC.size)
        out[5] = 0x00
        writeUInt32BE(out, 6, chunkPlainSize.toLong())
        writeUInt64BE(out, 10, plainTotalBytes)
        System.arraycopy(baseNonce, 0, out, 18, 12)
        return out
    }

    fun decodeCbinV2Header(header: ByteArray): CbinV2Header {
        if (header.size != CBIN_V2_HEADER_BYTES) {
            throw IllegalArgumentException("CBIN-V2 header must be $CBIN_V2_HEADER_BYTES bytes")
        }
        for (i in CBIN_V2_MAGIC.indices) {
            if (header[i] != CBIN_V2_MAGIC[i]) {
                throw SecurityException("CBIN_V2_MAGIC_INVALID: invalid CBIN\\x02 magic header")
            }
        }
        val flags = header[5].toInt() and 0xff
        if (flags != 0x00) {
            throw IllegalArgumentException("CBIN_V2_FLAGS_INVALID: unsupported flags 0x${flags.toString(16)}")
        }
        val chunkPlainSizeLong = readUInt32BE(header, 6)
        if (chunkPlainSizeLong < CBIN_V2_MIN_CHUNK_PLAIN_SIZE.toLong() || chunkPlainSizeLong > CBIN_V2_MAX_CHUNK_PLAIN_SIZE.toLong()) {
            throw IllegalArgumentException("CBIN_V2_HEADER_INVALID: invalid chunk_plain_size $chunkPlainSizeLong")
        }
        val plainTotalBytes = readUInt64BE(header, 10)
        if (plainTotalBytes <= 0L || plainTotalBytes > CBIN_V2_MAX_PLAIN_BYTES) {
            throw IllegalArgumentException("CBIN_V2_HEADER_INVALID: invalid plain_total_bytes $plainTotalBytes")
        }
        return CbinV2Header(
            flags = flags,
            chunkPlainSize = chunkPlainSizeLong.toInt(),
            plainTotalBytes = plainTotalBytes,
            baseNonce = header.copyOfRange(18, 30),
        )
    }

    fun buildCbinV2ChunkAad(bundleId: String, chunkIndex: Int, isLast: Boolean): ByteArray =
        "catlink-bin-v2|${requireNoPipe(bundleId, "bundle_id")}|$chunkIndex|${if (isLast) "1" else "0"}"
            .toByteArray(Charsets.UTF_8)

    fun encryptCbinV2Stream(
        input: InputStream,
        output: OutputStream,
        fileKey32: ByteArray,
        bundleId: String,
        plainTotalBytes: Long,
        chunkPlainSize: Int = CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE,
        baseNonce12: ByteArray = randomBytes(12),
    ): CbinV2EncryptStats {
        requireBytes(fileKey32, 32, "file_key")
        requireBytes(baseNonce12, 12, "base_nonce")
        require(bundleId.isNotBlank()) { "CBIN-V2 bundleId must not be blank" }
        val header = encodeCbinV2Header(chunkPlainSize, plainTotalBytes, baseNonce12)
        val plainDigest = MessageDigest.getInstance("SHA-256")
        val bundleDigest = MessageDigest.getInstance("SHA-256")

        output.write(header)
        bundleDigest.update(header)
        var totalEncryptedBytes = CBIN_V2_HEADER_BYTES.toLong()

        val chunkCount = ((plainTotalBytes + chunkPlainSize.toLong() - 1L) / chunkPlainSize.toLong()).toInt()
        val plainBuf = ByteArray(chunkPlainSize)
        val lenPrefix = ByteArray(4)

        var remaining = plainTotalBytes
        for (i in 0 until chunkCount) {
            val expectedPlainLen = minOf(chunkPlainSize.toLong(), remaining).toInt()
            readFullyStrict(input, plainBuf, expectedPlainLen, "CBIN-V2 plain chunk $i")
            plainDigest.update(plainBuf, 0, expectedPlainLen)

            val slice = if (expectedPlainLen == plainBuf.size) plainBuf else plainBuf.copyOf(expectedPlainLen)
            val isLast = i == chunkCount - 1
            val nonce = CatLinkRelayCrypto.deriveChunkNonce(baseNonce12, i)
            val aad = buildCbinV2ChunkAad(bundleId, i, isLast)
            val ct = CatLinkRelayCrypto.chacha20Poly1305Encrypt(fileKey32, nonce, slice, aad)

            writeUInt32BE(lenPrefix, 0, ct.size.toLong())
            output.write(lenPrefix)
            output.write(ct)
            bundleDigest.update(lenPrefix)
            bundleDigest.update(ct)

            totalEncryptedBytes += 4L + ct.size.toLong()
            remaining -= expectedPlainLen.toLong()
        }
        output.flush()
        return CbinV2EncryptStats(
            totalEncryptedBytes = totalEncryptedBytes,
            headerHex = toHex(header),
            plainSha256 = toHex(plainDigest.digest()),
            bundleSha256 = toHex(bundleDigest.digest()),
            plainTotalBytes = plainTotalBytes,
            chunkCount = chunkCount,
        )
    }

    fun decryptCbinV2Stream(
        input: InputStream,
        output: OutputStream,
        fileKey32: ByteArray,
        bundleId: String,
        expectedBaseNonceHex: String? = null,
        expectedBundleSha256: String? = null,
        expectedPlainSha256: String? = null,
    ): CbinV2DecryptStats {
        requireBytes(fileKey32, 32, "file_key")
        require(bundleId.isNotBlank()) { "CBIN-V2 bundleId must not be blank" }
        val normExpectedNonce = expectedBaseNonceHex?.let {
            val clean = it.trim().lowercase(Locale.ROOT)
            fromHexExact(clean, 12, "expected_base_nonce_hex")
            clean
        }
        val normExpectedBundle = expectedBundleSha256?.let {
            val clean = it.trim().lowercase(Locale.ROOT)
            fromHexExact(clean, 32, "expected_bundle_sha256")
            clean
        }
        val normExpectedPlain = expectedPlainSha256?.let {
            val clean = it.trim().lowercase(Locale.ROOT)
            fromHexExact(clean, 32, "expected_plain_sha256")
            clean
        }
        val bundleDigest = MessageDigest.getInstance("SHA-256")
        val plainDigest = MessageDigest.getInstance("SHA-256")

        val headerBytes = ByteArray(CBIN_V2_HEADER_BYTES)
        readFullyStrict(input, headerBytes, CBIN_V2_HEADER_BYTES, "CBIN-V2 header")
        bundleDigest.update(headerBytes)
        val header = decodeCbinV2Header(headerBytes)

        if (normExpectedNonce != null &&
            !CatLinkRelayCrypto.constantTimeHexEquals(toHex(header.baseNonce), normExpectedNonce)
        ) {
            throw SecurityException("CBIN_V2_NONCE_MISMATCH: header base_nonce does not match expected")
        }

        val chunkCount = ((header.plainTotalBytes + header.chunkPlainSize.toLong() - 1L) / header.chunkPlainSize.toLong()).toInt()
        val lenPrefix = ByteArray(4)
        var remaining = header.plainTotalBytes
        var totalEncryptedBytes = CBIN_V2_HEADER_BYTES.toLong()

        for (i in 0 until chunkCount) {
            readFullyStrict(input, lenPrefix, 4, "CBIN-V2 chunk $i length")
            bundleDigest.update(lenPrefix)
            val declaredCipherLen = readUInt32BE(lenPrefix, 0)
            val expectedPlainLen = minOf(header.chunkPlainSize.toLong(), remaining).toInt()
            val expectedCipherLen = expectedPlainLen + CBIN_V2_TAG_BYTES
            if (declaredCipherLen != expectedCipherLen.toLong()) {
                throw SecurityException(
                    "CBIN_V2_LENGTH_MISMATCH: chunk $i declared=$declaredCipherLen expected=$expectedCipherLen"
                )
            }
            val ct = ByteArray(expectedCipherLen)
            readFullyStrict(input, ct, expectedCipherLen, "CBIN-V2 chunk $i payload")
            bundleDigest.update(ct)

            val isLast = i == chunkCount - 1
            val nonce = CatLinkRelayCrypto.deriveChunkNonce(header.baseNonce, i)
            val aad = buildCbinV2ChunkAad(bundleId, i, isLast)
            val pt = CatLinkRelayCrypto.chacha20Poly1305Decrypt(fileKey32, nonce, ct, aad)
            if (pt.size != expectedPlainLen) {
                throw SecurityException("CBIN_V2_LENGTH_MISMATCH: chunk $i plain size mismatch")
            }
            output.write(pt)
            plainDigest.update(pt)
            totalEncryptedBytes += 4L + expectedCipherLen.toLong()
            remaining -= expectedPlainLen.toLong()
        }

        val trailing = input.read()
        if (trailing != -1) {
            throw SecurityException("CBIN_V2_LENGTH_MISMATCH: unexpected trailing bytes after final chunk")
        }
        output.flush()

        val actualBundleSha = toHex(bundleDigest.digest())
        if (normExpectedBundle != null &&
            !CatLinkRelayCrypto.constantTimeHexEquals(actualBundleSha, normExpectedBundle)
        ) {
            throw SecurityException("CBIN_V2_HASH_MISMATCH: bundle_sha256 mismatch")
        }

        val actualPlainSha = toHex(plainDigest.digest())
        if (normExpectedPlain != null &&
            !CatLinkRelayCrypto.constantTimeHexEquals(actualPlainSha, normExpectedPlain)
        ) {
            throw SecurityException("CBIN_V2_PLAIN_HASH_MISMATCH: plain_sha256 mismatch")
        }

        return CbinV2DecryptStats(
            plainTotalBytes = header.plainTotalBytes,
            plainSha256 = actualPlainSha,
            bundleSha256 = actualBundleSha,
            totalEncryptedBytes = totalEncryptedBytes,
            chunkCount = chunkCount,
        )
    }

    fun encryptCbinV2Buffer(
        plainBytes: ByteArray,
        fileKey32: ByteArray,
        bundleId: String,
        chunkPlainSize: Int = CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE,
        baseNonce12: ByteArray = randomBytes(12),
    ): CbinV2BufferResult {
        val baos = ByteArrayOutputStream(plainBytes.size + CBIN_V2_HEADER_BYTES + 64)
        val stats = encryptCbinV2Stream(
            input = ByteArrayInputStream(plainBytes),
            output = baos,
            fileKey32 = fileKey32,
            bundleId = bundleId,
            plainTotalBytes = plainBytes.size.toLong(),
            chunkPlainSize = chunkPlainSize,
            baseNonce12 = baseNonce12,
        )
        return CbinV2BufferResult(
            cbinBytes = baos.toByteArray(),
            headerHex = stats.headerHex,
            plainSha256 = stats.plainSha256,
            bundleSha256 = stats.bundleSha256,
            numChunks = stats.chunkCount,
        )
    }

    fun decryptCbinV2Buffer(
        cbinBytes: ByteArray,
        fileKey32: ByteArray,
        bundleId: String,
        expectedBaseNonceHex: String? = null,
        expectedBundleSha256: String? = null,
        expectedPlainSha256: String? = null,
    ): ByteArray {
        val normExpectedBundle = expectedBundleSha256?.let {
            val clean = it.trim().lowercase(Locale.ROOT)
            fromHexExact(clean, 32, "expected_bundle_sha256")
            clean
        }
        if (normExpectedBundle != null &&
            !CatLinkRelayCrypto.constantTimeHexEquals(CatLinkRelayCrypto.sha256Hex(cbinBytes), normExpectedBundle)
        ) {
            throw SecurityException("CBIN_V2_HASH_MISMATCH: bundle_sha256 mismatch")
        }
        val baos = ByteArrayOutputStream()
        decryptCbinV2Stream(
            input = ByteArrayInputStream(cbinBytes),
            output = baos,
            fileKey32 = fileKey32,
            bundleId = bundleId,
            expectedBaseNonceHex = expectedBaseNonceHex,
            expectedBundleSha256 = normExpectedBundle,
            expectedPlainSha256 = expectedPlainSha256,
        )
        return baos.toByteArray()
    }

    // ---- Shared Binary Relay List Encoding (used by both catlink://f1# and catlink://d1#) ----

    private fun parseIpv4Bytes(host: String): ByteArray? {
        val m = IPV4_REGEX.matchEntire(host.trim()) ?: return null
        val out = ByteArray(4)
        for (i in 0 until 4) {
            val n = m.groupValues[i + 1].toIntOrNull() ?: return null
            if (n !in 0..255) return null
            out[i] = n.toByte()
        }
        return out
    }

    private fun parseIpv6Bytes(host: String): ByteArray? {
        val clean = host.trim().removePrefix("[").removeSuffix("]")
        if (!clean.contains(':')) return null
        return try {
            val addr = InetAddress.getByName(clean)
            if (addr is Inet6Address && addr.address.size == 16) addr.address else null
        } catch (_: Throwable) {
            null
        }
    }

    fun encodeRelaysBin(relays: List<SocialRelayEndpoint>): ByteArray {
        if (relays.isEmpty() || relays.size > 8) {
            throw IllegalArgumentException("CARD_RELAYS_INVALID: relays must contain 1..8 entries")
        }
        val out = ByteArrayOutputStream()
        out.write(relays.size and 0xff)
        for (r in relays) {
            val idBytes = r.nodeId.toByteArray(Charsets.UTF_8)
            if (idBytes.isEmpty() || idBytes.size > 64) {
                throw IllegalArgumentException("CARD_RELAY_ID_INVALID: bad relay node_id '${r.nodeId}'")
            }
            out.write(idBytes.size and 0xff)
            out.write(idBytes)

            val ipv4 = parseIpv4Bytes(r.host)
            val ipv6 = if (ipv4 == null) parseIpv6Bytes(r.host) else null
            when {
                ipv4 != null -> {
                    out.write(4)
                    out.write(ipv4)
                }
                ipv6 != null -> {
                    out.write(6)
                    out.write(ipv6)
                }
                else -> {
                    val hostBytes = r.host.toByteArray(Charsets.UTF_8)
                    if (hostBytes.isEmpty() || hostBytes.size > 253) {
                        throw IllegalArgumentException("CARD_RELAY_HOST_INVALID: bad relay host")
                    }
                    out.write(1)
                    out.write(hostBytes.size and 0xff)
                    out.write(hostBytes)
                }
            }

            require(r.port in 1..65535) { "CARD_RELAY_PORT_INVALID: ${r.port}" }
            out.write((r.port ushr 8) and 0xff)
            out.write(r.port and 0xff)

            val certBytes = fromHexExact(r.certSha256, 32, "relay.cert_sha256")
            out.write(certBytes)

            val sni = if (r.sni.isNotBlank() && r.sni != DEFAULT_RELAY_SNI) r.sni else ""
            val sniBytes = sni.toByteArray(Charsets.UTF_8)
            if (sniBytes.size > 128) {
                throw IllegalArgumentException("CARD_RELAY_SNI_INVALID: sni too long")
            }
            out.write(sniBytes.size and 0xff)
            if (sniBytes.isNotEmpty()) {
                out.write(sniBytes)
            }
        }
        return out.toByteArray()
    }

    fun decodeRelaysBin(buf: ByteArray, startOffset: Int = 0): Pair<List<SocialRelayEndpoint>, Int> {
        var pos = startOffset
        fun ensure(n: Int) {
            if (pos + n > buf.size) throw IllegalArgumentException("CARD_TRUNCATED: unexpected end of relays_bin")
        }
        ensure(1)
        val cnt = buf[pos++].toInt() and 0xff
        if (cnt == 0 || cnt > 8) {
            throw IllegalArgumentException("CARD_RELAYS_INVALID: invalid relay_cnt $cnt")
        }
        val list = ArrayList<SocialRelayEndpoint>(cnt)
        for (i in 0 until cnt) {
            ensure(1)
            val idLen = buf[pos++].toInt() and 0xff
            ensure(idLen + 1)
            val nodeId = String(buf, pos, idLen, Charsets.UTF_8)
            pos += idLen

            val addrType = buf[pos++].toInt() and 0xff
            val host = when (addrType) {
                4 -> {
                    ensure(4)
                    val h = "${buf[pos].toInt() and 0xff}.${buf[pos + 1].toInt() and 0xff}." +
                        "${buf[pos + 2].toInt() and 0xff}.${buf[pos + 3].toInt() and 0xff}"
                    pos += 4
                    h
                }
                6 -> {
                    ensure(16)
                    val segs = ArrayList<String>(8)
                    for (j in 0 until 8) {
                        val seg = readUInt16BE(buf, pos + j * 2)
                        segs.add(seg.toString(16))
                    }
                    pos += 16
                    segs.joinToString(":")
                }
                1 -> {
                    ensure(1)
                    val hLen = buf[pos++].toInt() and 0xff
                    ensure(hLen)
                    val h = String(buf, pos, hLen, Charsets.UTF_8)
                    pos += hLen
                    h
                }
                else -> throw IllegalArgumentException("CARD_ADDR_TYPE_INVALID: unknown addr_type $addrType")
            }

            ensure(2 + 32 + 1)
            val port = readUInt16BE(buf, pos)
            pos += 2
            val certSha256 = toHex(buf.copyOfRange(pos, pos + 32))
            pos += 32
            val sniLen = buf[pos++].toInt() and 0xff
            ensure(sniLen)
            val sni = if (sniLen == 0) {
                DEFAULT_RELAY_SNI
            } else {
                val s = String(buf, pos, sniLen, Charsets.UTF_8)
                pos += sniLen
                s
            }
            list.add(
                SocialRelayEndpoint(
                    nodeId = nodeId,
                    host = host,
                    port = port,
                    certSha256 = certSha256,
                    sni = sni,
                )
            )
        }
        return list to pos
    }

    // ---- Compact Binary Friend Card: catlink://f1#<base64url> ----

    fun encodeFriendCardF1(
        accountIdentity: AccountIdentity,
        displayName: String,
        cardVer: Long = 1L,
        cidRaw8: ByteArray = randomBytes(8),
        cardExpSec: Long = 0L,
        reusable: Boolean = false,
        homeRelays: List<SocialRelayEndpoint>,
        admission: AdmissionTicketInput? = null,
    ): EncodedFriendCardF1 {
        requireBytes(cidRaw8, 8, "cidRaw8")
        val nameBytes = displayName.toByteArray(Charsets.UTF_8)
        if (nameBytes.size > 64) {
            throw IllegalArgumentException("CARD_NAME_TOO_LONG: displayName > 64 UTF-8 bytes")
        }
        val flags = (if (admission != null) 0x01 else 0x00) or (if (reusable) 0x02 else 0x00)

        val bodyOut = ByteArrayOutputStream()
        bodyOut.write(1)
        bodyOut.write(flags)
        bodyOut.write(accountIdentity.ed25519Pk)
        bodyOut.write(accountIdentity.x25519Pk)
        val u32 = ByteArray(4)
        writeUInt32BE(u32, 0, cardVer)
        bodyOut.write(u32)
        bodyOut.write(cidRaw8)
        writeUInt32BE(u32, 0, cardExpSec)
        bodyOut.write(u32)
        bodyOut.write(nameBytes.size and 0xff)
        bodyOut.write(nameBytes)
        bodyOut.write(encodeRelaysBin(homeRelays))

        var admSigHex: String? = null
        if (admission != null) {
            requireBytes(admission.tidRaw8, 8, "tidRaw8")
            val issuerBytes = admission.issuerNodeId.toByteArray(Charsets.UTF_8)
            if (issuerBytes.isEmpty() || issuerBytes.size > 64) {
                throw IllegalArgumentException("ADM_ISSUER_INVALID: bad issuerNodeId")
            }
            val admBodyOut = ByteArrayOutputStream()
            admBodyOut.write(1) // opt adm v=1
            admBodyOut.write(admission.tidRaw8)
            admBodyOut.write(issuerBytes.size and 0xff)
            admBodyOut.write(issuerBytes)
            writeUInt32BE(u32, 0, admission.expSec)
            admBodyOut.write(u32)
            admBodyOut.write((admission.maxUses ushr 8) and 0xff)
            admBodyOut.write(admission.maxUses and 0xff)
            val admBody = admBodyOut.toByteArray()
            val admSig = ed25519Sign(
                admission.ownerEd25519Seed,
                "CAT-ADM-V2|".toByteArray(Charsets.UTF_8) + admBody,
            )
            admSigHex = toHex(admSig)
            bodyOut.write(admBody)
            bodyOut.write(admSig)
        }

        val bodyBeforeSig = bodyOut.toByteArray()
        val cardSig = ed25519Sign(
            accountIdentity.ed25519Seed,
            "CAT-CARD-V1|".toByteArray(Charsets.UTF_8) + bodyBeforeSig,
        )
        val rawBytes = bodyBeforeSig + cardSig
        val uri = "catlink://f1#${Base64.getUrlEncoder().withoutPadding().encodeToString(rawBytes)}"
        return EncodedFriendCardF1(
            uri = uri,
            rawBytes = rawBytes,
            cardSigHex = toHex(cardSig),
            admSigHex = admSigHex,
        )
    }

    fun decodeFriendCardF1Uri(uri: String, ownerEd25519PkHex: String? = null): Pair<DecodedFriendCardF1, ByteArray> {
        val trimmed = uri.trim()
        val payloadB64 = when {
            trimmed.startsWith("catlink://f1#", ignoreCase = true) -> trimmed.substring("catlink://f1#".length)
            trimmed.startsWith("catlink://friend#", ignoreCase = true) -> trimmed.substring("catlink://friend#".length)
            else -> throw IllegalArgumentException("CARD_URI_INVALID: expected catlink://f1# prefix")
        }
        val rawBytes = try {
            Base64.getUrlDecoder().decode(payloadB64.trim())
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("CARD_URI_INVALID: invalid base64url payload", e)
        }
        return decodeFriendCardF1Bytes(rawBytes, ownerEd25519PkHex) to rawBytes
    }

    fun decodeFriendCardF1Bytes(rawBytes: ByteArray, ownerEd25519PkHex: String? = null): DecodedFriendCardF1 {
        if (rawBytes.size < 83 + 64) {
            throw IllegalArgumentException("CARD_TRUNCATED: f1 payload too short (${rawBytes.size})")
        }
        val bodyBeforeSig = rawBytes.copyOfRange(0, rawBytes.size - 64)
        val cardSig = rawBytes.copyOfRange(rawBytes.size - 64, rawBytes.size)
        val version = bodyBeforeSig[0].toInt() and 0xff
        if (version != 1) {
            throw IllegalArgumentException("CARD_VERSION_UNSUPPORTED: unsupported f1 version $version")
        }
        val flags = bodyBeforeSig[1].toInt() and 0xff
        val hasAdm = (flags and 0x01) != 0
        val reusable = (flags and 0x02) != 0
        val edPk = bodyBeforeSig.copyOfRange(2, 34)
        val xPk = bodyBeforeSig.copyOfRange(34, 66)

        val sigValid = ed25519Verify(
            edPk,
            "CAT-CARD-V1|".toByteArray(Charsets.UTF_8) + bodyBeforeSig,
            cardSig,
        )
        if (!sigValid) {
            throw SecurityException("CARD_SIG_INVALID: f1 card_sig verification failed")
        }

        val cardVer = readUInt32BE(bodyBeforeSig, 66)
        val cid = "cp_" + toHex(bodyBeforeSig.copyOfRange(70, 78))
        val cardExpSec = readUInt32BE(bodyBeforeSig, 78)
        val nameLen = bodyBeforeSig[82].toInt() and 0xff
        var pos = 83
        if (pos + nameLen > bodyBeforeSig.size) {
            throw IllegalArgumentException("CARD_TRUNCATED: truncated display_name")
        }
        val displayName = String(bodyBeforeSig, pos, nameLen, Charsets.UTF_8)
        pos += nameLen

        val (homeRelays, nextPos) = decodeRelaysBin(bodyBeforeSig, pos)
        pos = nextPos

        var admission: DecodedAdmissionTicket? = null
        if (hasAdm) {
            val admStart = pos
            if (pos + 1 + 8 + 1 > bodyBeforeSig.size) {
                throw IllegalArgumentException("CARD_TRUNCATED: truncated admission header")
            }
            val admVer = bodyBeforeSig[pos++].toInt() and 0xff
            if (admVer != 1) {
                throw IllegalArgumentException("ADM_VERSION_UNSUPPORTED: unsupported adm version $admVer")
            }
            val tid = "adm_" + toHex(bodyBeforeSig.copyOfRange(pos, pos + 8))
            pos += 8
            val issuerLen = bodyBeforeSig[pos++].toInt() and 0xff
            if (pos + issuerLen + 4 + 2 + 64 > bodyBeforeSig.size) {
                throw IllegalArgumentException("CARD_TRUNCATED: truncated admission body")
            }
            val issuerNodeId = String(bodyBeforeSig, pos, issuerLen, Charsets.UTF_8)
            pos += issuerLen
            val expSec = readUInt32BE(bodyBeforeSig, pos)
            pos += 4
            val maxUses = readUInt16BE(bodyBeforeSig, pos)
            pos += 2
            val admBody = bodyBeforeSig.copyOfRange(admStart, pos)
            val admSig = bodyBeforeSig.copyOfRange(pos, pos + 64)
            pos += 64

            var admSigVerified: Boolean? = null
            if (!ownerEd25519PkHex.isNullOrBlank()) {
                val ownerPk = fromHexExact(ownerEd25519PkHex, 32, "owner_ed25519_pk")
                val ok = ed25519Verify(
                    ownerPk,
                    "CAT-ADM-V2|".toByteArray(Charsets.UTF_8) + admBody,
                    admSig,
                )
                admSigVerified = ok
                if (!ok) {
                    throw SecurityException("ADM_SIG_INVALID: f1 adm_sig verification failed")
                }
            }
            admission = DecodedAdmissionTicket(
                v = admVer,
                tid = tid,
                issuerNodeId = issuerNodeId,
                expSec = expSec,
                maxUses = maxUses,
                admSigHex = toHex(admSig),
                admSigVerified = admSigVerified,
                rawAdmBodyHex = toHex(admBody),
            )
        }

        if (pos != bodyBeforeSig.size) {
            throw IllegalArgumentException("CARD_TRAILING_BYTES: unexpected trailing bytes in f1 card")
        }

        return DecodedFriendCardF1(
            v = version,
            flags = flags,
            reusable = reusable,
            uid = deriveUidFromEd25519Pk(edPk),
            safetyCode = deriveSafetyCode(edPk, xPk),
            accountEd25519Pk = toHex(edPk),
            accountX25519Pk = toHex(xPk),
            cardVer = cardVer,
            cid = cid,
            cardExpSec = cardExpSec,
            displayName = displayName,
            homeRelays = homeRelays,
            admission = admission,
            cardSigHex = toHex(cardSig),
        )
    }

    // ---- Device Migration QR: catlink://d1#<base64url> ----

    fun computeMigrationConfirm6(transferKey16: ByteArray, enrollTokenUtf8: String): String {
        requireBytes(transferKey16, 16, "transfer_key")
        val tokBytes = enrollTokenUtf8.toByteArray(Charsets.UTF_8)
        val digest = CatLinkRelayCrypto.sha256(
            "CATLINK-D1-CONFIRM-V1|".toByteArray(Charsets.UTF_8) + transferKey16 + tokBytes
        )
        val num = readUInt32BE(digest, 0) % 1_000_000L
        return String.format(Locale.ROOT, "%06d", num)
    }

    fun encodeDeviceMigrationD1(
        accountIdentity: AccountIdentity,
        homeRelays: List<SocialRelayEndpoint>,
        deviceEnrollToken: String,
        expSec: Long,
        transferKey16: ByteArray = randomBytes(16),
        nonce12: ByteArray = randomBytes(12),
    ): EncodedDeviceMigrationD1 {
        requireBytes(transferKey16, 16, "transfer_key")
        requireBytes(nonce12, 12, "nonce_12")
        val tokBytes = deviceEnrollToken.toByteArray(Charsets.UTF_8)
        if (tokBytes.isEmpty() || tokBytes.size > 128) {
            throw IllegalArgumentException("D1_TOKEN_INVALID: deviceEnrollToken length invalid")
        }

        val prefix = ByteArray(1 + 1 + 32 + 16 + 12 + 4 + 1 + tokBytes.size)
        var p = 0
        prefix[p++] = 1
        prefix[p++] = 0x00
        System.arraycopy(accountIdentity.ed25519Pk, 0, prefix, p, 32); p += 32
        System.arraycopy(transferKey16, 0, prefix, p, 16); p += 16
        System.arraycopy(nonce12, 0, prefix, p, 12); p += 12
        writeUInt32BE(prefix, p, expSec); p += 4
        prefix[p++] = (tokBytes.size and 0xff).toByte()
        System.arraycopy(tokBytes, 0, prefix, p, tokBytes.size)

        val d1Key = CatLinkRelayCrypto.sha256("CATLINK-D1-KEY-V1|".toByteArray(Charsets.UTF_8) + transferKey16)
        val d1Aad = "CATLINK-D1-MIGRATE-V1".toByteArray(Charsets.UTF_8) + prefix
        val plain = accountIdentity.masterSeed + encodeRelaysBin(homeRelays)
        val encryptedBox = CatLinkRelayCrypto.chacha20Poly1305Encrypt(d1Key, nonce12, plain, d1Aad)
        require(encryptedBox.size <= 0xffff) { "D1 encrypted box too large" }

        val rawBytes = ByteArray(prefix.size + 2 + encryptedBox.size)
        System.arraycopy(prefix, 0, rawBytes, 0, prefix.size)
        rawBytes[prefix.size] = ((encryptedBox.size ushr 8) and 0xff).toByte()
        rawBytes[prefix.size + 1] = (encryptedBox.size and 0xff).toByte()
        System.arraycopy(encryptedBox, 0, rawBytes, prefix.size + 2, encryptedBox.size)

        return EncodedDeviceMigrationD1(
            uri = "catlink://d1#${Base64.getUrlEncoder().withoutPadding().encodeToString(rawBytes)}",
            rawBytes = rawBytes,
            confirm6 = computeMigrationConfirm6(transferKey16, deviceEnrollToken),
            d1KeyHex = toHex(d1Key),
            d1AadHex = toHex(d1Aad),
        )
    }

    fun decodeDeviceMigrationD1Uri(uri: String): DecodedDeviceMigrationD1 {
        val trimmed = uri.trim()
        if (!trimmed.startsWith("catlink://d1#", ignoreCase = true)) {
            throw IllegalArgumentException("D1_URI_INVALID: expected catlink://d1# prefix")
        }
        val b64Part = trimmed.substring("catlink://d1#".length).trim()
        val rawBytes = try {
            Base64.getUrlDecoder().decode(b64Part)
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("D1_URI_INVALID: invalid base64url payload", e)
        }
        return decodeDeviceMigrationD1Bytes(rawBytes)
    }

    fun decodeDeviceMigrationD1Bytes(buf: ByteArray): DecodedDeviceMigrationD1 {
        if (buf.size < 67 + 2 + 48) {
            throw IllegalArgumentException("D1_TRUNCATED: d1 payload too short (${buf.size})")
        }
        val version = buf[0].toInt() and 0xff
        if (version != 1) {
            throw IllegalArgumentException("D1_VERSION_UNSUPPORTED: unsupported d1 version $version")
        }
        val flags = buf[1].toInt() and 0xff
        val edPk = buf.copyOfRange(2, 34)
        val tk = buf.copyOfRange(34, 50)
        val nonce = buf.copyOfRange(50, 62)
        val expSec = readUInt32BE(buf, 62)
        val tokLen = buf[66].toInt() and 0xff
        val prefixEnd = 67 + tokLen
        if (prefixEnd + 2 > buf.size) {
            throw IllegalArgumentException("D1_TRUNCATED: truncated enroll token")
        }
        val prefix = buf.copyOfRange(0, prefixEnd)
        val enrollToken = String(buf, 67, tokLen, Charsets.UTF_8)
        val ctLen = readUInt16BE(buf, prefixEnd)
        val ctStart = prefixEnd + 2
        if (ctStart + ctLen != buf.size) {
            throw IllegalArgumentException("D1_LENGTH_MISMATCH: d1 ct_len mismatch")
        }
        val encryptedBox = buf.copyOfRange(ctStart, ctStart + ctLen)
        val d1Key = CatLinkRelayCrypto.sha256("CATLINK-D1-KEY-V1|".toByteArray(Charsets.UTF_8) + tk)
        val d1Aad = "CATLINK-D1-MIGRATE-V1".toByteArray(Charsets.UTF_8) + prefix
        val plain = CatLinkRelayCrypto.chacha20Poly1305Decrypt(d1Key, nonce, encryptedBox, d1Aad)
        if (plain.size < 33) {
            throw IllegalArgumentException("D1_PLAIN_TRUNCATED: d1 plain too short")
        }
        val masterSeed = plain.copyOfRange(0, 32)
        val (homeRelays, nextOffset) = decodeRelaysBin(plain, 32)
        if (nextOffset != plain.size) {
            throw IllegalArgumentException("D1_PLAIN_TRAILING: trailing bytes in d1 plain")
        }
        val derived = deriveAccountIdentity(masterSeed)
        if (!MessageDigest.isEqual(derived.ed25519Pk, edPk)) {
            throw SecurityException("D1_IDENTITY_MISMATCH: decrypted seed does not match header account_ed25519_pk")
        }
        return DecodedDeviceMigrationD1(
            v = version,
            flags = flags,
            uid = derived.uid,
            accountEd25519Pk = toHex(edPk),
            transferKeyHex = toHex(tk),
            nonceHex = toHex(nonce),
            expSec = expSec,
            deviceEnrollToken = enrollToken,
            confirm6 = computeMigrationConfirm6(tk, enrollToken),
            accountMasterSeedHex = toHex(masterSeed),
            homeRelays = homeRelays,
        )
    }

    // ---- RangeSync Digest Helpers (100% aligned with relay-server crypto.rs) ----

    fun bucketForTimestamp(createdAtMs: Long): Long =
        if (createdAtMs <= 0L) 0L else createdAtMs / BUCKET_DURATION_MS

    fun computeRangeSyncItemDigest(msgId: String, plainSha256: String): ByteArray =
        CatLinkRelayCrypto.sha256("$msgId|$plainSha256".toByteArray(Charsets.UTF_8))

    fun xorInPlace(acc: ByteArray, item: ByteArray) {
        val len = minOf(acc.size, item.size)
        for (i in 0 until len) {
            acc[i] = (acc[i].toInt() xor item[i].toInt()).toByte()
        }
    }

    // ---- Binary Helpers ----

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

    private fun readUInt16BE(src: ByteArray, offset: Int): Int =
        ((src[offset].toInt() and 0xff) shl 8) or (src[offset + 1].toInt() and 0xff)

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
}
