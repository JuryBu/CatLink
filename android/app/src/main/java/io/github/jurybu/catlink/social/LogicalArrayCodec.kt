package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.CatLinkRelayCrypto
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.math.BigDecimal
import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale

/**
 * Structured protocol error carrying a canonical CatLink v3 error code.
 */
class LogicalArrayError(
    val code: String,
    override val message: String,
    cause: Throwable? = null,
) : RuntimeException("[$code] $message", cause)

data class AdminDelegationCert(
    val v: Int = 1,
    val delegationId: String,
    val domainId: String,
    val delegatorRootPk: String,
    val delegateePk: String,
    val kind: String,
    val label: String = "",
    val scopeNodes: List<String> = listOf("*"),
    val permMask: Int,
    val permissions: List<String>,
    val issuedAtSec: Long,
    val expSec: Long,
    val rootSigHex: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("v", v)
        .put("delegation_id", delegationId)
        .put("domain_id", domainId)
        .put("delegator_root_pk", delegatorRootPk.lowercase(Locale.ROOT))
        .put("delegatee_pk", delegateePk.lowercase(Locale.ROOT))
        .put("kind", kind)
        .put("label", label)
        .put("scope_nodes", JSONArray().apply { scopeNodes.forEach { put(it) } })
        .put("perm_mask", permMask)
        .put("permissions", JSONArray().apply { permissions.forEach { put(it) } })
        .put("issued_at_sec", issuedAtSec)
        .put("exp_sec", expSec)
        .put("root_sig_hex", rootSigHex.lowercase(Locale.ROOT))

    companion object {
        fun fromJson(obj: JSONObject?): AdminDelegationCert? {
            if (obj == null) return null
            val v = obj.optInt("v", 0)
            val delegationId = LogicalArrayCodec.optCleanString(obj, "delegation_id")
            val domainId = LogicalArrayCodec.optCleanString(obj, "domain_id")
            val delegatorRootPk = LogicalArrayCodec.optCleanString(obj, "delegator_root_pk").lowercase(Locale.ROOT)
            val delegateePk = LogicalArrayCodec.optCleanString(obj, "delegatee_pk").lowercase(Locale.ROOT)
            val kind = LogicalArrayCodec.optCleanString(obj, "kind")
            val label = LogicalArrayCodec.optCleanString(obj, "label")
            val scopeArr = obj.optJSONArray("scope_nodes") ?: return null
            val scopeNodes = ArrayList<String>(scopeArr.length())
            for (i in 0 until scopeArr.length()) {
                val item = if (scopeArr.isNull(i)) "" else scopeArr.optString(i, "").trim()
                if (item.isNotEmpty()) scopeNodes.add(item)
            }
            val permMask = if (obj.has("perm_mask") && !obj.isNull("perm_mask")) obj.optInt("perm_mask", -1) else -1
            val permsArr = obj.optJSONArray("permissions")
            val perms = ArrayList<String>()
            if (permsArr != null) {
                for (i in 0 until permsArr.length()) {
                    val p = if (permsArr.isNull(i)) "" else permsArr.optString(i, "").trim()
                    if (p.isNotEmpty()) perms.add(p)
                }
            }
            val issuedAtSec = obj.optLong("issued_at_sec", -1L)
            val expSec = obj.optLong("exp_sec", -1L)
            val rootSigHex = LogicalArrayCodec.optCleanString(obj, "root_sig_hex").lowercase(Locale.ROOT)
            if (v != 1 || delegationId.isEmpty() || domainId.isEmpty() ||
                delegatorRootPk.length != 64 || delegateePk.length != 64 ||
                kind.isEmpty() || scopeNodes.isEmpty() || permMask <= 0 ||
                perms.isEmpty() ||
                issuedAtSec <= 0L || expSec <= 0L || rootSigHex.length != 128
            ) {
                return null
            }
            return AdminDelegationCert(
                v = v,
                delegationId = delegationId,
                domainId = domainId,
                delegatorRootPk = delegatorRootPk,
                delegateePk = delegateePk,
                kind = kind,
                label = label,
                scopeNodes = scopeNodes,
                permMask = permMask,
                permissions = perms,
                issuedAtSec = issuedAtSec,
                expSec = expSec,
                rootSigHex = rootSigHex,
            )
        }
    }
}

data class DelegationVerifyResult(
    val ok: Boolean,
    val reason: String? = null,
    val permissions: List<String> = emptyList(),
    val scopeNodes: List<String> = emptyList(),
)

data class EncodedArrayAccessPassA1(
    val uri: String,
    val b64: String,
    val rawBytes: ByteArray,
    val passId: String,
    val domainId: String,
    val domainSafetyCode: String,
    val passSigHex: String,
    val byteLength: Int,
    val charLength: Int,
)

data class DecodedArrayAccessPassA1(
    val v: Int,
    val flags: Int,
    val domainId: String,
    val domainRootPk: String,
    val domainSafetyCode: String,
    val passId: String,
    val issuedAtSec: Long,
    val expSec: Long,
    val maxUses: Int,
    val quotaMb: Long,
    val scope: String,
    val allowFullTenant: Boolean,
    val allowRemoteRelay: Boolean,
    val boundUid: String?,
    val label: String,
    val domainName: String,
    val signedByOperator: Boolean,
    val operatorCert: AdminDelegationCert?,
    val bootstrapNodes: List<SocialRelayEndpoint>,
    val passSigHex: String,
) {
    fun quotaBytes(defaultQuotaBytes: Long = LogicalArrayCodec.DEFAULT_TENANT_QUOTA_BYTES): Long =
        if (quotaMb > 0L) quotaMb * 1024L * 1024L else defaultQuotaBytes

    fun toInspectJson(
        valid: Boolean = true,
        errorCode: String? = null,
        errorMessage: String? = null,
    ): JSONObject {
        val obj = JSONObject()
            .put("valid", valid)
            .put("domain_id", domainId)
            .put("domain_root_pk", domainRootPk)
            .put("domain_safety_code", domainSafetyCode)
            .put("display_name", domainName.ifBlank { "逻辑阵列 ${domainId.removePrefix("dom_").take(6)}" })
            .put("domain_name", domainName)
            .put("pass_id", passId)
            .put("scope", scope)
            .put("allow_full_tenant", allowFullTenant)
            .put("allow_remote_relay", allowRemoteRelay)
            .put("quota_mb", quotaMb)
            .put("quota_bytes", if (quotaMb > 0L) quotaMb * 1024L * 1024L else 0L)
            .put("max_uses", maxUses)
            .put("bound_uid", boundUid ?: JSONObject.NULL)
            .put("label", label)
            .put("issued_at_sec", issuedAtSec)
            .put("exp_sec", expSec)
            .put("issued_at_ms", issuedAtSec * 1000L)
            .put("expires_at_ms", expSec * 1000L)
            .put("signed_by_operator", signedByOperator)
            .put("bootstrap_nodes_count", bootstrapNodes.size)
            .put("bootstrap_nodes", JSONArray().apply { bootstrapNodes.forEach { put(it.toJson()) } })
        if (!errorCode.isNullOrBlank()) obj.put("error_code", errorCode)
        if (!errorMessage.isNullOrBlank()) obj.put("error_message", errorMessage)
        return obj
    }
}

data class EncryptedTenantEnvelopeV3(
    val encScheme: String = LogicalArrayCodec.SCHEME_V3_TENANT_AEAD,
    val msgSaltHex: String,
    val nonceHex: String,
    val ciphertextB64: String,
    val plainSha256: String,
    val senderSigHex: String,
)

data class SealedWebhookEnvelopeV3(
    val encScheme: String = LogicalArrayCodec.SCHEME_V3_WEBHOOK_SEALED,
    val ephX25519Pk: String,
    val msgSaltHex: String,
    val nonceHex: String,
    val ciphertextB64: String,
    val plainSha256: String,
)

data class AuthV3SignParams(
    val challenge: String,
    val nodeId: String,
    val certSha256: String,
    val domainId: String,
    val uid: String,
    val deviceId: String,
    val authMode: String,
    val passOrGrantId: String = "",
    val enrollTokenSha256: String = "",
    val timestampMs: Long,
)

data class PairingQrV3Payload(
    val v: Int = 3,
    val domainId: String,
    val uid: String,
    val authToken: String,
    val ownerEntity: String = "P_owner",
    val sni: String = SocialCrypto.DEFAULT_RELAY_SNI,
    val lanEndpoints: List<Triple<String, Int, String>> = emptyList(),
    val cloudNodes: List<SocialRelayEndpoint> = emptyList(),
    val bridgePeerId: String = "",
)

/**
 * Pure JVM + BouncyCastle lightweight cryptographic codec for CatLink v3.0 Phase 1
 * logical array multi-tenant delegation and zero-knowledge envelopes.
 *
 * Byte-exact compatible with `mcps/cloud-relay` (`domain-crypto.mjs` & `domain_crypto.rs`)
 * and `docs/catlink-v3-golden-vectors.json`. Zero Android Framework dependencies so every
 * primitive runs deterministically under plain JVM unit tests and R8 release builds.
 */
object LogicalArrayCodec {

    const val DOMAIN_MAX_JSON_DEPTH: Int = 8
    const val DOMAIN_CONTROL_TIMESTAMP_WINDOW_MS: Long = 60_000L
    const val REVOKED_DEVICE_HISTORY_SKEW_MS: Long = 60_000L
    const val MAX_SAFE_INT: Long = 9_007_199_254_740_991L
    const val MIN_SAFE_INT: Long = -9_007_199_254_740_991L
    const val MAX_TOPOLOGY_JSON_BYTES: Int = 65_536
    const val DEFAULT_TENANT_QUOTA_BYTES: Long = 268_435_456L

    const val PERM_ISSUE_PASS: Int = 0x0001
    const val PERM_REVOKE_PASS: Int = 0x0002
    const val PERM_SET_QUOTA: Int = 0x0004
    const val PERM_KICK_TENANT: Int = 0x0008
    const val PERM_MANAGE_NODES: Int = 0x0010
    const val PERM_MANAGE_FEDERATION: Int = 0x0020
    const val PERM_MANAGE_DELEGATIONS: Int = 0x0040
    const val PERM_VALID_MASK: Int = 0x007F
    const val PERM_UNKNOWN_MASK: Int = 0xFF80
    const val DEFAULT_OPERATOR_PERM_MASK: Int = 0x000F

    val DEFAULT_OPERATOR_PERMS: List<String> = listOf(
        "issue_pass",
        "kick_tenant",
        "revoke_pass",
        "set_quota",
    )

    private val PERM_NAME_TO_BIT: Map<String, Int> = linkedMapOf(
        "issue_pass" to PERM_ISSUE_PASS,
        "revoke_pass" to PERM_REVOKE_PASS,
        "set_quota" to PERM_SET_QUOTA,
        "kick_tenant" to PERM_KICK_TENANT,
        "manage_nodes" to PERM_MANAGE_NODES,
        "manage_federation" to PERM_MANAGE_FEDERATION,
        "manage_delegations" to PERM_MANAGE_DELEGATIONS,
    )

    const val A1_FLAG_HAS_BOUND_UID: Int = 0x01
    const val A1_FLAG_ALLOW_FULL_TENANT: Int = 0x02
    const val A1_FLAG_ALLOW_REMOTE_RELAY: Int = 0x04
    const val A1_FLAG_HAS_LABEL: Int = 0x08
    const val A1_FLAG_SIGNED_BY_OPERATOR: Int = 0x10
    const val A1_FLAG_HAS_DOMAIN_NAME: Int = 0x20
    const val A1_FLAG_RESERVED_MASK: Int = 0xC0

    const val A1_OPEN_MAX_TTL_SEC: Long = 86_400L
    const val A1_BOUND_MAX_TTL_SEC: Long = 365L * 86_400L
    const val DELEGATION_KIND_OPERATOR: Int = 1
    const val DELEGATION_KIND_CROSS_DOMAIN: Int = 2
    const val OPERATOR_CORE_BYTES: Int = 52
    const val OPERATOR_COMPACT_BYTES: Int = 116

    const val SCHEME_V3_TENANT_AEAD: String = "v3_tenant_aead"
    const val SCHEME_V3_WEBHOOK_SEALED: String = "v3_webhook_sealed"

    private val STRICT_B64URL_RE = Regex("^[A-Za-z0-9_-]+$")
    private val UID_RE = Regex("^u_[a-f0-9]{20}$")
    private val GRANT_ID_RE = Regex("^tg_[a-f0-9]{16,64}$")
    private val LOWER_HEX_16_RE = Regex("^[a-f0-9]{16}$")
    private val LOWER_HEX_32_RE = Regex("^[a-f0-9]{32}$")
    private val LOWER_HEX_64_RE = Regex("^[a-f0-9]{64}$")
    private val LOWER_HEX_128_RE = Regex("^[a-f0-9]{128}$")
    private val IPV4_PART_RE = Regex("^\\d{1,3}$")
    private val IPV6_GROUP_RE = Regex("^[0-9a-f]{1,4}$")
    private val IPV6_TRAILING_IPV4_RE = Regex(":(\\d+\\.\\d+\\.\\d+\\.\\d+)$")

    internal fun optCleanString(obj: JSONObject?, key: String): String {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
        return obj.optString(key, "").trim()
    }

    fun assertNoPipe(value: String, field: String): String {
        if (value.contains('|') || value.contains('\u0000')) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "$field must not contain '|' or NUL")
        }
        return value
    }

    fun assertLowerHexBytes(hexStr: String?, expectedBytes: Int, field: String): ByteArray {
        val s = hexStr ?: ""
        if (s.length != expectedBytes * 2) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "$field must be ${expectedBytes * 2}-char lowercase hex")
        }
        for (i in 0 until s.length) {
            val ch = s[i]
            val ok = (ch in '0'..'9') || (ch in 'a'..'f')
            if (!ok) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "$field must be ${expectedBytes * 2}-char lowercase hex")
            }
        }
        return CatLinkRelayCrypto.fromHex(s)
    }

    private fun assertExactBytes(buf: ByteArray, expectedLen: Int, field: String): ByteArray {
        if (buf.size != expectedLen) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "$field must be $expectedLen bytes, got ${buf.size}")
        }
        return buf
    }

    fun decodeStrictBase64Url(input: String, field: String = "base64url", errorCode: String = "A1_INVALID"): ByteArray {
        if (input.isEmpty() || !STRICT_B64URL_RE.matches(input) || input.length % 4 == 1) {
            throw LogicalArrayError(errorCode, "Invalid strict unpadded base64url for $field")
        }
        val decoded = try {
            Base64.getUrlDecoder().decode(input)
        } catch (e: IllegalArgumentException) {
            throw LogicalArrayError(errorCode, "Invalid base64url encoding for $field", e)
        }
        val reEncoded = Base64.getUrlEncoder().withoutPadding().encodeToString(decoded)
        if (reEncoded != input) {
            throw LogicalArrayError(errorCode, "Non-canonical base64url encoding for $field")
        }
        return decoded
    }

    // ---- JCS-Lite Canonical JSON Serialization & Strict Raw JSON Parser ----

    fun canonicalJsonString(value: Any?, depth: Int = 0): String {
        if (depth > DOMAIN_MAX_JSON_DEPTH) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "JSON nesting exceeds max depth $DOMAIN_MAX_JSON_DEPTH")
        }
        return when (value) {
            null, JSONObject.NULL -> "null"
            is Boolean -> if (value) "true" else "false"
            is Byte, is Short, is Int -> value.toString()
            is Long -> {
                if (value < MIN_SAFE_INT || value > MAX_SAFE_INT) {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Out-of-range JSON integer: $value")
                }
                value.toString()
            }
            is BigInteger -> {
                if (value < BigInteger.valueOf(MIN_SAFE_INT) || value > BigInteger.valueOf(MAX_SAFE_INT)) {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Out-of-range JSON integer: $value")
                }
                value.toString()
            }
            is Float, is Double, is BigDecimal -> {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Non-integer floating-point number not permitted in JCS-Lite: $value")
            }
            is String -> escapeJsonString(value)
            is JSONArray -> {
                val sb = StringBuilder("[")
                for (i in 0 until value.length()) {
                    if (i > 0) sb.append(',')
                    sb.append(canonicalJsonString(value.opt(i), depth + 1))
                }
                sb.append(']').toString()
            }
            is List<*> -> {
                val sb = StringBuilder("[")
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    sb.append(canonicalJsonString(value[i], depth + 1))
                }
                sb.append(']').toString()
            }
            is JSONObject -> {
                val keys = ArrayList<String>(value.length())
                val it = value.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    assertValidAsciiJsonKey(k)
                    keys.add(k)
                }
                keys.sort()
                val sb = StringBuilder("{")
                var first = true
                for (k in keys) {
                    val v = value.opt(k)
                    if (!first) sb.append(',')
                    first = false
                    sb.append(escapeJsonString(k)).append(':').append(canonicalJsonString(v, depth + 1))
                }
                sb.append('}').toString()
            }
            is Map<*, *> -> {
                val entries = ArrayList<Pair<String, Any?>>(value.size)
                val seen = HashSet<String>(value.size)
                for ((rawK, v) in value.entries) {
                    if (rawK !is String) {
                        throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Non-string JSON object key not permitted")
                    }
                    assertValidAsciiJsonKey(rawK)
                    if (!seen.add(rawK)) {
                        throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Duplicate JSON key: $rawK")
                    }
                    entries.add(rawK to v)
                }
                entries.sortBy { it.first }
                val sb = StringBuilder("{")
                var first = true
                for ((k, v) in entries) {
                    if (!first) sb.append(',')
                    first = false
                    sb.append(escapeJsonString(k)).append(':').append(canonicalJsonString(v, depth + 1))
                }
                sb.append('}').toString()
            }
            else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unsupported JSON value type: ${value.javaClass.simpleName}")
        }
    }

    fun canonicalJsonBytes(value: Any?): ByteArray =
        canonicalJsonString(value, 0).toByteArray(Charsets.UTF_8)

    /**
     * Strict zero-dependency JSON parser that rejects duplicate object keys, floating-point
     * numbers (including `1.0` / `1e5`), non-ASCII object keys, and nesting > [maxDepth].
     */
    fun parseStrictJson(rawJson: String, maxDepth: Int = DOMAIN_MAX_JSON_DEPTH): Any? {
        val parser = StrictJcsJsonParser(rawJson, maxDepth)
        val parsed = parser.parseValue(0)
        parser.skipWhitespace()
        if (!parser.isAtEnd()) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unexpected trailing characters in JSON input")
        }
        return parsed
    }

    fun parseStrictJsonObject(rawJson: String, maxDepth: Int = DOMAIN_MAX_JSON_DEPTH): JSONObject {
        val parsed = parseStrictJson(rawJson, maxDepth)
        if (parsed !is Map<*, *>) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Expected strict JCS-Lite JSON object")
        }
        return mapToJsonObject(parsed)
    }

    private fun mapToJsonObject(map: Map<*, *>): JSONObject {
        val obj = JSONObject()
        for ((k, v) in map.entries) {
            if (k !is String) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Non-string JSON object key not permitted")
            }
            obj.put(k, toJsonValue(v))
        }
        return obj
    }

    private fun listToJsonArray(list: List<*>): JSONArray {
        val arr = JSONArray()
        for (item in list) {
            arr.put(toJsonValue(item))
        }
        return arr
    }

    private fun toJsonValue(value: Any?): Any = when (value) {
        null -> JSONObject.NULL
        is Map<*, *> -> mapToJsonObject(value)
        is List<*> -> listToJsonArray(value)
        else -> value
    }

    fun canonicalJsonBytesFromRawJson(rawJson: String): ByteArray =
        canonicalJsonBytes(parseStrictJson(rawJson))

    private fun assertValidAsciiJsonKey(key: String) {
        if (key.isEmpty()) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Empty JSON key not permitted in JCS-Lite")
        }
        for (i in 0 until key.length) {
            val code = key[i].code
            if (code < 0x20 || code > 0x7E) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Non-ASCII JSON key not permitted in JCS-Lite: $key")
            }
        }
    }

    private fun escapeJsonString(s: String): String {
        val sb = StringBuilder(s.length + 2)
        sb.append('"')
        for (i in 0 until s.length) {
            val ch = s[i]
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

    private class StrictJcsJsonParser(
        private val src: String,
        private val maxDepth: Int = DOMAIN_MAX_JSON_DEPTH,
    ) {
        private var pos = 0

        fun isAtEnd(): Boolean = pos >= src.length

        fun skipWhitespace() {
            while (pos < src.length) {
                when (src[pos]) {
                    ' ', '\t', '\r', '\n' -> pos++
                    else -> return
                }
            }
        }

        fun parseValue(depth: Int): Any? {
            if (depth > maxDepth) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "JSON nesting exceeds max depth $maxDepth")
            }
            skipWhitespace()
            if (pos >= src.length) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unexpected end of JSON input")
            }
            return when (src[pos]) {
                '{' -> parseObject(depth)
                '[' -> parseArray(depth)
                '"' -> parseString()
                't' -> parseLiteral("true", true)
                'f' -> parseLiteral("false", false)
                'n' -> parseLiteral("null", null)
                '-', in '0'..'9' -> parseStrictInteger()
                else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unexpected JSON token '${src[pos]}' at offset $pos")
            }
        }

        private fun parseLiteral(expected: String, result: Any?): Any? {
            if (!src.startsWith(expected, pos)) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid JSON literal at offset $pos")
            }
            pos += expected.length
            return result
        }

        private fun parseObject(depth: Int): Map<String, Any?> {
            pos++ // '{'
            skipWhitespace()
            val map = LinkedHashMap<String, Any?>()
            if (pos < src.length && src[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (pos >= src.length || src[pos] != '"') {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Expected JSON object key string at offset $pos")
                }
                val key = parseString()
                assertValidAsciiJsonKey(key)
                if (map.containsKey(key)) {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Duplicate JSON object key '$key'")
                }
                skipWhitespace()
                if (pos >= src.length || src[pos] != ':') {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Expected ':' after JSON key at offset $pos")
                }
                pos++
                val value = parseValue(depth + 1)
                map[key] = value
                skipWhitespace()
                if (pos >= src.length) {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unterminated JSON object")
                }
                when (src[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Expected ',' or '}' in JSON object at offset $pos")
                }
            }
        }

        private fun parseArray(depth: Int): List<Any?> {
            pos++ // '['
            skipWhitespace()
            val list = ArrayList<Any?>()
            if (pos < src.length && src[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(parseValue(depth + 1))
                skipWhitespace()
                if (pos >= src.length) {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unterminated JSON array")
                }
                when (src[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Expected ',' or ']' in JSON array at offset $pos")
                }
            }
        }

        private fun parseString(): String {
            pos++ // '"'
            val sb = StringBuilder()
            while (pos < src.length) {
                val ch = src[pos++]
                when {
                    ch == '"' -> return sb.toString()
                    ch == '\\' -> {
                        if (pos >= src.length) {
                            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unterminated string escape")
                        }
                        when (val esc = src[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > src.length) {
                                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Truncated \\u escape")
                                }
                                val hex = src.substring(pos, pos + 4)
                                val cp = hex.toIntOrNull(16)
                                    ?: throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid \\u escape: $hex")
                                sb.append(cp.toChar())
                                pos += 4
                            }
                            else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid JSON escape '\\$esc'")
                        }
                    }
                    ch.code < 0x20 -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unescaped control char in JSON string")
                    else -> sb.append(ch)
                }
            }
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Unterminated JSON string")
        }

        private fun parseStrictInteger(): Long {
            val start = pos
            if (src[pos] == '-') pos++
            if (pos >= src.length || src[pos] !in '0'..'9') {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid JSON number at offset $start")
            }
            if (src[pos] == '0') {
                pos++
                if (pos < src.length && src[pos] in '0'..'9') {
                    throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Leading zeros not permitted in JSON number")
                }
            } else {
                while (pos < src.length && src[pos] in '0'..'9') pos++
            }
            if (pos < src.length && (src[pos] == '.' || src[pos] == 'e' || src[pos] == 'E')) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Floating-point numbers are not permitted in JCS-Lite")
            }
            val token = src.substring(start, pos)
            if (token == "-0") return 0L
            val parsed = token.toLongOrNull()
                ?: throw LogicalArrayError("DOMAIN_FIELD_INVALID", "JSON integer out of safe range: $token")
            if (parsed < MIN_SAFE_INT || parsed > MAX_SAFE_INT) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "JSON integer out of safe range: $token")
            }
            return parsed
        }
    }

    private fun cloneWithoutKey(obj: JSONObject, keyToOmit: String): JSONObject {
        val out = JSONObject()
        val it = obj.keys()
        while (it.hasNext()) {
            val k = it.next()
            if (k == keyToOmit) continue
            out.put(k, obj.opt(k))
        }
        return out
    }

    // ---- Strict Relays Binary Codec (IPv4=4, IPv6=6, Host=1; default SNI -> sni_len=0) ----

    private fun parseIpv4Strict(host: String): ByteArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val out = ByteArray(4)
        for (i in 0 until 4) {
            val p = parts[i]
            if (!IPV4_PART_RE.matches(p)) return null
            if (p.length > 1 && p.startsWith('0')) return null
            val n = p.toIntOrNull() ?: return null
            if (n !in 0..255) return null
            out[i] = n.toByte()
        }
        return out
    }

    private fun parseIpv6Strict(host: String): ByteArray? {
        val clean = host.trim().removePrefix("[").removeSuffix("]").lowercase(Locale.ROOT)
        if (!clean.contains(':') || clean.contains('%')) return null
        var h = clean
        val v4Match = IPV6_TRAILING_IPV4_RE.find(h)
        if (v4Match != null) {
            val v4 = parseIpv4Strict(v4Match.groupValues[1]) ?: return null
            val hi = (((v4[0].toInt() and 0xff) shl 8) or (v4[1].toInt() and 0xff)).toString(16)
            val lo = (((v4[2].toInt() and 0xff) shl 8) or (v4[3].toInt() and 0xff)).toString(16)
            h = h.substring(0, v4Match.range.first) + ":$hi:$lo"
        }
        val halves = h.split("::")
        if (halves.size > 2) return null
        val left = if (halves[0].isNotEmpty()) halves[0].split(':') else emptyList()
        val right = if (halves.size == 2 && halves[1].isNotEmpty()) halves[1].split(':') else emptyList()
        if (left.any { it.isEmpty() } || right.any { it.isEmpty() }) return null
        if (halves.size == 1 && left.size != 8) return null
        val missing = 8 - (left.size + right.size)
        if (missing < 0) return null
        val groups = ArrayList<String>(8)
        groups.addAll(left)
        repeat(missing) { groups.add("0") }
        groups.addAll(right)
        if (groups.size != 8) return null
        val out = ByteArray(16)
        for (i in 0 until 8) {
            val g = groups[i]
            if (!IPV6_GROUP_RE.matches(g)) return null
            val v = g.toInt(16)
            out[i * 2] = ((v ushr 8) and 0xff).toByte()
            out[i * 2 + 1] = (v and 0xff).toByte()
        }
        return out
    }

    private fun formatIpv6Canonical(buf16: ByteArray, offset: Int): String {
        val words = IntArray(8) { i -> readUInt16BE(buf16, offset + i * 2) }
        var bestStart = -1
        var bestLen = 0
        var curStart = -1
        var curLen = 0
        for (i in 0 until 8) {
            if (words[i] == 0) {
                if (curStart == -1) curStart = i
                curLen++
                if (curLen > bestLen) {
                    bestStart = curStart
                    bestLen = curLen
                }
            } else {
                curStart = -1
                curLen = 0
            }
        }
        if (bestLen < 2) {
            return words.joinToString(":") { it.toString(16) }
        }
        val before = (0 until bestStart).joinToString(":") { words[it].toString(16) }
        val after = (bestStart + bestLen until 8).joinToString(":") { words[it].toString(16) }
        return "$before::$after"
    }

    fun encodeRelaysBinV3(relays: List<SocialRelayEndpoint>): ByteArray {
        if (relays.isEmpty() || relays.size > 8) {
            throw LogicalArrayError("A1_INVALID", "bootstrap_nodes must contain 1..8 relay entries")
        }
        val out = ByteArrayOutputStream()
        out.write(relays.size and 0xff)
        for (r in relays) {
            assertNoPipe(r.nodeId, "relay.node_id")
            val idBytes = r.nodeId.toByteArray(Charsets.UTF_8)
            if (idBytes.isEmpty() || idBytes.size > 64) {
                throw LogicalArrayError("A1_INVALID", "relay node_id length must be 1..64")
            }
            val hostStr = assertNoPipe(r.host.trim(), "relay.host")
            if (hostStr.isEmpty()) {
                throw LogicalArrayError("A1_INVALID", "relay host required")
            }
            if (r.port !in 1..65535) {
                throw LogicalArrayError("A1_INVALID", "relay port must be 1..65535, got ${r.port}")
            }
            val certRaw = assertLowerHexBytes(r.certSha256.trim().lowercase(Locale.ROOT), 32, "relay.cert_sha256")
            val rawSni = assertNoPipe(r.sni.trim(), "relay.sni")
            val sniBytes = if (rawSni.isNotEmpty() && rawSni != SocialCrypto.DEFAULT_RELAY_SNI) {
                rawSni.toByteArray(Charsets.UTF_8)
            } else {
                ByteArray(0)
            }
            if (sniBytes.size > 128) {
                throw LogicalArrayError("A1_INVALID", "relay sni length exceeds 128 bytes")
            }

            out.write(idBytes.size and 0xff)
            out.write(idBytes)

            val ipv4 = parseIpv4Strict(hostStr)
            val ipv6 = if (ipv4 == null) parseIpv6Strict(hostStr) else null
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
                    val hostBytes = hostStr.toByteArray(Charsets.UTF_8)
                    if (hostBytes.isEmpty() || hostBytes.size > 128) {
                        throw LogicalArrayError("A1_INVALID", "relay hostname length must be 1..128")
                    }
                    out.write(1)
                    out.write(hostBytes.size and 0xff)
                    out.write(hostBytes)
                }
            }
            out.write((r.port ushr 8) and 0xff)
            out.write(r.port and 0xff)
            out.write(certRaw)
            out.write(sniBytes.size and 0xff)
            if (sniBytes.isNotEmpty()) {
                out.write(sniBytes)
            }
        }
        return out.toByteArray()
    }

    fun decodeRelaysBinV3(buf: ByteArray, startOffset: Int = 0): Pair<List<SocialRelayEndpoint>, Int> {
        var pos = startOffset
        fun need(n: Int) {
            if (n < 0 || pos + n > buf.size) {
                throw LogicalArrayError("A1_INVALID", "Truncated relays_bin payload")
            }
        }
        need(1)
        val count = buf[pos++].toInt() and 0xff
        if (count !in 1..8) {
            throw LogicalArrayError("A1_INVALID", "Invalid relay count $count (expected 1..8)")
        }
        val list = ArrayList<SocialRelayEndpoint>(count)
        for (i in 0 until count) {
            need(1)
            val idLen = buf[pos++].toInt() and 0xff
            if (idLen !in 1..64) {
                throw LogicalArrayError("A1_INVALID", "Invalid relay id_len $idLen")
            }
            need(idLen)
            val nodeId = assertNoPipe(String(buf, pos, idLen, Charsets.UTF_8), "relay.node_id")
            pos += idLen

            need(1)
            val addrType = buf[pos++].toInt() and 0xff
            val host = when (addrType) {
                4 -> {
                    need(4)
                    val h = "${buf[pos].toInt() and 0xff}.${buf[pos + 1].toInt() and 0xff}." +
                        "${buf[pos + 2].toInt() and 0xff}.${buf[pos + 3].toInt() and 0xff}"
                    pos += 4
                    h
                }
                6 -> {
                    need(16)
                    val h = formatIpv6Canonical(buf, pos)
                    pos += 16
                    h
                }
                1 -> {
                    need(1)
                    val hostLen = buf[pos++].toInt() and 0xff
                    if (hostLen !in 1..128) {
                        throw LogicalArrayError("A1_INVALID", "Invalid relay host_len $hostLen")
                    }
                    need(hostLen)
                    val h = assertNoPipe(String(buf, pos, hostLen, Charsets.UTF_8), "relay.host")
                    pos += hostLen
                    h
                }
                else -> throw LogicalArrayError("A1_INVALID", "Unsupported relay addr_type $addrType")
            }

            need(2)
            val port = readUInt16BE(buf, pos)
            pos += 2
            if (port == 0) {
                throw LogicalArrayError("A1_INVALID", "Relay port 0 is invalid")
            }

            need(32)
            val certSha256 = SocialCrypto.toHex(buf.copyOfRange(pos, pos + 32))
            pos += 32

            need(1)
            val sniLen = buf[pos++].toInt() and 0xff
            if (sniLen > 128) {
                throw LogicalArrayError("A1_INVALID", "Invalid relay sni_len $sniLen")
            }
            need(sniLen)
            val sni = if (sniLen == 0) {
                SocialCrypto.DEFAULT_RELAY_SNI
            } else {
                val s = assertNoPipe(String(buf, pos, sniLen, Charsets.UTF_8), "relay.sni")
                pos += sniLen
                s
            }
            list.add(SocialRelayEndpoint(nodeId = nodeId, host = host, port = port, certSha256 = certSha256, sni = sni))
        }
        return list to pos
    }

    // ---- Domain ID, Safety Code & Permissions ----

    fun deriveDomainId(domainRootPkRaw32: ByteArray): String {
        assertExactBytes(domainRootPkRaw32, 32, "domain_root_pk")
        return "dom_${CatLinkRelayCrypto.sha256Hex(domainRootPkRaw32).substring(0, 16)}"
    }

    fun deriveDomainIdHex(domainRootPkHex: String): String =
        deriveDomainId(assertLowerHexBytes(domainRootPkHex.trim().lowercase(Locale.ROOT), 32, "domain_root_pk"))

    fun deriveDomainSafetyCode(domainRootPkRaw32: ByteArray): String {
        assertExactBytes(domainRootPkRaw32, 32, "domain_root_pk")
        val digest = CatLinkRelayCrypto.sha256(
            "CAT-DOMAIN-SAFETY-V3|".toByteArray(Charsets.UTF_8) + domainRootPkRaw32
        )
        val hex12 = SocialCrypto.toHex(digest.copyOfRange(0, 6)).uppercase(Locale.ROOT)
        return "${hex12.substring(0, 4)}-${hex12.substring(4, 8)}-${hex12.substring(8, 12)}"
    }

    fun deriveDomainSafetyCodeHex(domainRootPkHex: String): String =
        deriveDomainSafetyCode(assertLowerHexBytes(domainRootPkHex.trim().lowercase(Locale.ROOT), 32, "domain_root_pk"))

    fun permissionsToMask(permissions: List<String>, kind: String = "domain_operator"): Int {
        if (permissions.isEmpty()) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "permissions must be a non-empty list")
        }
        var mask = 0
        for (p in permissions) {
            val bit = PERM_NAME_TO_BIT[p]
                ?: throw LogicalArrayError("INVALID_PERMISSION_MASK", "Unknown permission: $p")
            mask = mask or bit
        }
        if ((mask and PERM_UNKNOWN_MASK) != 0 || (mask and PERM_VALID_MASK.inv()) != 0) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "Unknown permission bits set: 0x${mask.toString(16)}")
        }
        if (kind == "domain_operator" && (mask and PERM_MANAGE_DELEGATIONS) != 0) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "domain_operator must never hold manage_delegations")
        }
        return mask
    }

    fun maskToPermissions(mask: Int, kind: String = "domain_operator"): List<String> {
        if (mask <= 0 || mask > 0xFFFF || (mask and PERM_UNKNOWN_MASK) != 0 || (mask and PERM_VALID_MASK.inv()) != 0) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "Invalid perm_mask: $mask")
        }
        if (kind == "domain_operator" && (mask and PERM_MANAGE_DELEGATIONS) != 0) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "domain_operator must never hold manage_delegations")
        }
        val out = ArrayList<String>(7)
        for ((name, bit) in PERM_NAME_TO_BIT) {
            if ((mask and bit) != 0) out.add(name)
        }
        out.sort()
        return out
    }

    // ---- AdminDelegationCert (Unified JSON + 116B Compact Operator Block) ----

    fun normalizeScopeNodes(scopeNodes: List<String>): List<String> {
        if (scopeNodes.isEmpty()) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "scope_nodes must be a non-empty list")
        }
        val uniq = LinkedHashSet<String>()
        for (raw in scopeNodes) {
            val s = raw.trim()
            if (s.isNotEmpty()) uniq.add(s)
        }
        if (uniq.isEmpty()) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "scope_nodes empty")
        }
        if (uniq.contains("*")) return listOf("*")
        return uniq.sorted()
    }

    private fun parseDelegationIdRaw8(delegationId: String): ByteArray {
        if (!delegationId.startsWith("dlg_") || !LOWER_HEX_16_RE.matches(delegationId.substring(4))) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid delegation_id: $delegationId")
        }
        return CatLinkRelayCrypto.fromHex(delegationId.substring(4))
    }

    private fun buildOperatorCore52(
        kindCode: Int,
        delegationIdRaw8: ByteArray,
        delegateePkRaw32: ByteArray,
        permMask: Int,
        issuedAtSec: Long,
        expSec: Long,
    ): ByteArray {
        assertExactBytes(delegationIdRaw8, 8, "delegation_id_raw8")
        assertExactBytes(delegateePkRaw32, 32, "delegatee_pk")
        if (permMask !in 1..0xFFFF) {
            throw LogicalArrayError("INVALID_PERMISSION_MASK", "perm_mask out of u16 range: $permMask")
        }
        if (issuedAtSec !in 1L..0xFFFFFFFFL || expSec !in 1L..0xFFFFFFFFL) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "delegation timestamps out of u32 range")
        }
        val buf = ByteArray(OPERATOR_CORE_BYTES)
        buf[0] = 1 // v = 1
        buf[1] = (kindCode and 0xff).toByte()
        System.arraycopy(delegationIdRaw8, 0, buf, 2, 8)
        System.arraycopy(delegateePkRaw32, 0, buf, 10, 32)
        writeUInt16BE(buf, 42, permMask)
        writeUInt32BE(buf, 44, issuedAtSec)
        writeUInt32BE(buf, 48, expSec)
        return buf
    }

    private fun buildDelegationSignMsg(
        domainRootPkRaw32: ByteArray,
        core52: ByteArray,
        scopeNodes: List<String>,
    ): ByteArray {
        val normScope = normalizeScopeNodes(scopeNodes)
        val scopeHash32 = CatLinkRelayCrypto.sha256(canonicalJsonBytes(normScope))
        val prefix = "CAT-DELEGATION-V3|".toByteArray(Charsets.UTF_8)
        assertExactBytes(domainRootPkRaw32, 32, "domain_root_pk")
        assertExactBytes(core52, OPERATOR_CORE_BYTES, "operator_core_52")
        val out = ByteArray(prefix.size + 32 + OPERATOR_CORE_BYTES + 32)
        var p = 0
        System.arraycopy(prefix, 0, out, p, prefix.size); p += prefix.size
        System.arraycopy(domainRootPkRaw32, 0, out, p, 32); p += 32
        System.arraycopy(core52, 0, out, p, OPERATOR_CORE_BYTES); p += OPERATOR_CORE_BYTES
        System.arraycopy(scopeHash32, 0, out, p, 32)
        return out
    }

    fun signDelegationCert(
        domainRootSeed32: ByteArray,
        delegationId: String? = null,
        delegateePkHex: String,
        kind: String = "domain_operator",
        label: String = "",
        scopeNodes: List<String> = listOf("*"),
        permissions: List<String> = DEFAULT_OPERATOR_PERMS,
        issuedAtSec: Long,
        expSec: Long,
    ): AdminDelegationCert {
        assertExactBytes(domainRootSeed32, 32, "domain_root_seed")
        val rootPkRaw = SocialCrypto.ed25519PublicFromSeed(domainRootSeed32)
        val rootPkHex = SocialCrypto.toHex(rootPkRaw)
        val domainId = deriveDomainId(rootPkRaw)
        val kindCode = when (kind) {
            "domain_operator" -> DELEGATION_KIND_OPERATOR
            "cross_domain_delegate" -> DELEGATION_KIND_CROSS_DOMAIN
            else -> throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid delegation kind: $kind")
        }
        val idRaw8 = if (!delegationId.isNullOrBlank()) parseDelegationIdRaw8(delegationId) else SocialCrypto.randomBytes(8)
        val idStr = "dlg_${SocialCrypto.toHex(idRaw8)}"
        val delegateePkNorm = delegateePkHex.trim().lowercase(Locale.ROOT)
        val delegateePkRaw = assertLowerHexBytes(delegateePkNorm, 32, "delegatee_pk")
        val permMask = permissionsToMask(permissions, kind)
        val normPerms = maskToPermissions(permMask, kind)
        val normScope = normalizeScopeNodes(scopeNodes)
        if (issuedAtSec <= 0L || expSec <= issuedAtSec || expSec > 0xFFFFFFFFL) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Invalid delegation issued_at_sec/exp_sec")
        }
        val core52 = buildOperatorCore52(
            kindCode = kindCode,
            delegationIdRaw8 = idRaw8,
            delegateePkRaw32 = delegateePkRaw,
            permMask = permMask,
            issuedAtSec = issuedAtSec,
            expSec = expSec,
        )
        val signMsg = buildDelegationSignMsg(rootPkRaw, core52, normScope)
        val sig64 = SocialCrypto.ed25519Sign(domainRootSeed32, signMsg)
        return AdminDelegationCert(
            v = 1,
            delegationId = idStr,
            domainId = domainId,
            delegatorRootPk = rootPkHex,
            delegateePk = delegateePkNorm,
            kind = kind,
            label = label.take(64),
            scopeNodes = normScope,
            permMask = permMask,
            permissions = normPerms,
            issuedAtSec = issuedAtSec,
            expSec = expSec,
            rootSigHex = SocialCrypto.toHex(sig64),
        )
    }

    fun encodeOperatorCompact116(cert: AdminDelegationCert): ByteArray {
        if (cert.v != 1 || cert.kind != "domain_operator") {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Compact operator block requires v=1 domain_operator cert")
        }
        val normScope = normalizeScopeNodes(cert.scopeNodes)
        if (normScope.size != 1 || normScope[0] != "*") {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "Compact a1# operator cert requires scope_nodes=['*']")
        }
        maskToPermissions(cert.permMask, "domain_operator")
        val core52 = buildOperatorCore52(
            kindCode = DELEGATION_KIND_OPERATOR,
            delegationIdRaw8 = parseDelegationIdRaw8(cert.delegationId),
            delegateePkRaw32 = assertLowerHexBytes(cert.delegateePk.lowercase(Locale.ROOT), 32, "delegatee_pk"),
            permMask = cert.permMask,
            issuedAtSec = cert.issuedAtSec,
            expSec = cert.expSec,
        )
        val sig64 = assertLowerHexBytes(cert.rootSigHex.lowercase(Locale.ROOT), 64, "root_sig_hex")
        return core52 + sig64
    }

    fun decodeOperatorCompact116(buf116: ByteArray, domainRootPkHex: String): AdminDelegationCert {
        assertExactBytes(buf116, OPERATOR_COMPACT_BYTES, "operator_compact_116")
        val rootPkNorm = domainRootPkHex.trim().lowercase(Locale.ROOT)
        val rootPkRaw = assertLowerHexBytes(rootPkNorm, 32, "domain_root_pk")
        val v = buf116[0].toInt() and 0xff
        val kindCode = buf116[1].toInt() and 0xff
        if (v != 1 || kindCode != DELEGATION_KIND_OPERATOR) {
            throw LogicalArrayError("A1_INVALID", "Invalid compact operator header v=$v kind=$kindCode")
        }
        val idRaw8 = buf116.copyOfRange(2, 10)
        val delegateePkRaw = buf116.copyOfRange(10, 42)
        val permMask = readUInt16BE(buf116, 42)
        val issuedAtSec = readUInt32BE(buf116, 44)
        val expSec = readUInt32BE(buf116, 48)
        if (issuedAtSec <= 0L || expSec <= issuedAtSec) {
            throw LogicalArrayError("A1_INVALID", "Invalid compact operator issued_at_sec/exp_sec")
        }
        val sig64 = buf116.copyOfRange(52, 116)
        val perms = maskToPermissions(permMask, "domain_operator")
        return AdminDelegationCert(
            v = 1,
            delegationId = "dlg_${SocialCrypto.toHex(idRaw8)}",
            domainId = deriveDomainId(rootPkRaw),
            delegatorRootPk = rootPkNorm,
            delegateePk = SocialCrypto.toHex(delegateePkRaw),
            kind = "domain_operator",
            label = "",
            scopeNodes = listOf("*"),
            permMask = permMask,
            permissions = perms,
            issuedAtSec = issuedAtSec,
            expSec = expSec,
            rootSigHex = SocialCrypto.toHex(sig64),
        )
    }

    fun verifyDelegationCert(
        cert: AdminDelegationCert,
        expectedDomainRootPkHex: String,
        nowSec: Long? = null,
        requiredPerm: String? = null,
        targetNodeId: String? = null,
    ): DelegationVerifyResult {
        return try {
            if (cert.v != 1) return DelegationVerifyResult(false, "INVALID_VERSION")
            val expectedRootPk = expectedDomainRootPkHex.trim().lowercase(Locale.ROOT)
            if (!LOWER_HEX_64_RE.matches(expectedRootPk) ||
                cert.delegatorRootPk.lowercase(Locale.ROOT) != expectedRootPk
            ) {
                return DelegationVerifyResult(false, "ROOT_PK_MISMATCH")
            }
            val rootPkRaw = CatLinkRelayCrypto.fromHex(expectedRootPk)
            if (cert.domainId != deriveDomainId(rootPkRaw)) {
                return DelegationVerifyResult(false, "DOMAIN_ID_MISMATCH")
            }
            val kindCode = when (cert.kind) {
                "domain_operator" -> DELEGATION_KIND_OPERATOR
                "cross_domain_delegate" -> DELEGATION_KIND_CROSS_DOMAIN
                else -> return DelegationVerifyResult(false, "INVALID_KIND")
            }
            if (cert.issuedAtSec <= 0L || cert.expSec <= cert.issuedAtSec) {
                return DelegationVerifyResult(false, "INVALID_VALIDITY_WINDOW")
            }
            if (nowSec != null && (nowSec > cert.expSec || cert.issuedAtSec > nowSec + 300L)) {
                return DelegationVerifyResult(false, "EXPIRED_OR_FUTURE")
            }
            val normPerms = maskToPermissions(cert.permMask, cert.kind)
            if (cert.permissions.isEmpty() || cert.permissions != normPerms) {
                return DelegationVerifyResult(false, "PERMISSIONS_MASK_MISMATCH")
            }
            if (!requiredPerm.isNullOrBlank() && !normPerms.contains(requiredPerm)) {
                return DelegationVerifyResult(false, "DELEGATION_PERMISSION_DENIED")
            }
            val normScope = normalizeScopeNodes(cert.scopeNodes)
            if (!targetNodeId.isNullOrBlank() && !normScope.contains("*") && !normScope.contains(targetNodeId)) {
                return DelegationVerifyResult(false, "SCOPE_NODE_DENIED")
            }
            val core52 = buildOperatorCore52(
                kindCode = kindCode,
                delegationIdRaw8 = parseDelegationIdRaw8(cert.delegationId),
                delegateePkRaw32 = assertLowerHexBytes(cert.delegateePk.lowercase(Locale.ROOT), 32, "delegatee_pk"),
                permMask = cert.permMask,
                issuedAtSec = cert.issuedAtSec,
                expSec = cert.expSec,
            )
            val signMsg = buildDelegationSignMsg(rootPkRaw, core52, normScope)
            val sig64 = assertLowerHexBytes(cert.rootSigHex.lowercase(Locale.ROOT), 64, "root_sig_hex")
            if (!SocialCrypto.ed25519Verify(rootPkRaw, signMsg, sig64)) {
                return DelegationVerifyResult(false, "INVALID_SIGNATURE")
            }
            DelegationVerifyResult(true, null, normPerms, normScope)
        } catch (err: LogicalArrayError) {
            DelegationVerifyResult(false, err.code)
        } catch (_: Throwable) {
            DelegationVerifyResult(false, "VERIFY_ERROR")
        }
    }

    // ---- Compact Binary Array Access Pass `catlink://a1#` ----

    fun encodeArrayAccessPassA1(
        signerSeed32: ByteArray,
        domainRootPkHex: String? = null,
        operatorCert: AdminDelegationCert? = null,
        passIdRaw16: ByteArray? = null,
        issuedAtSec: Long,
        expSec: Long,
        maxUses: Int = 1,
        quotaMb: Long = 0L,
        allowFullTenant: Boolean = true,
        allowRemoteRelay: Boolean = false,
        boundUid: String? = null,
        label: String = "",
        domainName: String = "",
        bootstrapNodes: List<SocialRelayEndpoint>,
    ): EncodedArrayAccessPassA1 {
        assertExactBytes(signerSeed32, 32, "signer_seed")
        val signedByOp = operatorCert != null
        val rootPkRaw: ByteArray
        val opCompact116: ByteArray?
        if (operatorCert != null) {
            val opRootPkNorm = operatorCert.delegatorRootPk.trim().lowercase(Locale.ROOT)
            rootPkRaw = assertLowerHexBytes(opRootPkNorm, 32, "operatorCert.delegator_root_pk")
            val signerPkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(signerSeed32))
            if (signerPkHex != operatorCert.delegateePk.trim().lowercase(Locale.ROOT)) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "signerSeed does not match operatorCert.delegatee_pk")
            }
            val ver = verifyDelegationCert(operatorCert, opRootPkNorm, requiredPerm = "issue_pass")
            if (!ver.ok) {
                throw LogicalArrayError("DELEGATION_PERMISSION_DENIED", "Invalid operatorCert: ${ver.reason}")
            }
            if (issuedAtSec < operatorCert.issuedAtSec || issuedAtSec > operatorCert.expSec) {
                throw LogicalArrayError(
                    "A1_INVALID",
                    "a1# issued_at_sec must lie within operatorCert validity window",
                )
            }
            opCompact116 = encodeOperatorCompact116(operatorCert)
        } else {
            rootPkRaw = SocialCrypto.ed25519PublicFromSeed(signerSeed32)
            if (!domainRootPkHex.isNullOrBlank() &&
                SocialCrypto.toHex(rootPkRaw) != domainRootPkHex.trim().lowercase(Locale.ROOT)
            ) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "signerSeed does not match domainRootPkHex")
            }
            opCompact116 = null
        }

        val passIdRaw = if (passIdRaw16 != null) assertExactBytes(passIdRaw16, 16, "pass_id_raw16") else SocialCrypto.randomBytes(16)
        val ttl = expSec - issuedAtSec
        if (issuedAtSec <= 0L || expSec <= issuedAtSec || expSec > 0xFFFFFFFFL || ttl <= 0L) {
            throw LogicalArrayError("A1_INVALID", "exp_sec must be strictly greater than issued_at_sec")
        }
        val cleanBoundUid = boundUid?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanBoundUid != null) {
            if (!UID_RE.matches(cleanBoundUid)) {
                throw LogicalArrayError("A1_INVALID", "Invalid bound_uid: $cleanBoundUid")
            }
            if (ttl > A1_BOUND_MAX_TTL_SEC) {
                throw LogicalArrayError("A1_INVALID", "Bound pass TTL exceeds 365 days")
            }
        } else if (ttl > A1_OPEN_MAX_TTL_SEC) {
            throw LogicalArrayError("A1_INVALID", "Unbound open pass TTL exceeds 24 hours")
        }
        if (maxUses !in 1..65535) {
            throw LogicalArrayError("A1_INVALID", "max_uses must be 1..65535, got $maxUses")
        }
        if (quotaMb != 0L && quotaMb !in 32L..8192L) {
            throw LogicalArrayError("A1_INVALID", "quota_mb must be 0 or 32..8192, got $quotaMb")
        }

        val labelBytes = label.trim().takeIf { it.isNotEmpty() }?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        if (labelBytes.size > 64) {
            throw LogicalArrayError("A1_INVALID", "label exceeds 64 UTF-8 bytes")
        }
        val domainNameBytes = domainName.trim().takeIf { it.isNotEmpty() }?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        if (domainNameBytes.size > 64) {
            throw LogicalArrayError("A1_INVALID", "domain_name exceeds 64 UTF-8 bytes")
        }

        var flags = 0
        if (cleanBoundUid != null) flags = flags or A1_FLAG_HAS_BOUND_UID
        if (allowFullTenant) flags = flags or A1_FLAG_ALLOW_FULL_TENANT
        if (allowRemoteRelay) flags = flags or A1_FLAG_ALLOW_REMOTE_RELAY
        if (labelBytes.isNotEmpty()) flags = flags or A1_FLAG_HAS_LABEL
        if (signedByOp) flags = flags or A1_FLAG_SIGNED_BY_OPERATOR
        if (domainNameBytes.isNotEmpty()) flags = flags or A1_FLAG_HAS_DOMAIN_NAME

        val header = ByteArray(64)
        var p = 0
        header[p++] = 1
        header[p++] = (flags and 0xff).toByte()
        System.arraycopy(rootPkRaw, 0, header, p, 32); p += 32
        System.arraycopy(passIdRaw, 0, header, p, 16); p += 16
        writeUInt32BE(header, p, issuedAtSec); p += 4
        writeUInt32BE(header, p, expSec); p += 4
        writeUInt16BE(header, p, maxUses); p += 2
        writeUInt32BE(header, p, quotaMb)

        val bodyOut = ByteArrayOutputStream(256)
        bodyOut.write(header)
        if (cleanBoundUid != null) {
            val uidBytes = cleanBoundUid.toByteArray(Charsets.UTF_8)
            bodyOut.write(uidBytes.size and 0xff)
            bodyOut.write(uidBytes)
        }
        if (labelBytes.isNotEmpty()) {
            bodyOut.write(labelBytes.size and 0xff)
            bodyOut.write(labelBytes)
        }
        if (domainNameBytes.isNotEmpty()) {
            bodyOut.write(domainNameBytes.size and 0xff)
            bodyOut.write(domainNameBytes)
        }
        if (opCompact116 != null) {
            bodyOut.write(opCompact116)
        }
        bodyOut.write(encodeRelaysBinV3(bootstrapNodes))

        val bodyBeforeSig = bodyOut.toByteArray()
        val sigMsg = "CAT-ARRAY-PASS-V3|".toByteArray(Charsets.UTF_8) + bodyBeforeSig
        val passSig64 = SocialCrypto.ed25519Sign(signerSeed32, sigMsg)
        val fullBytes = bodyBeforeSig + passSig64
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(fullBytes)
        val uri = "catlink://a1#$b64"
        return EncodedArrayAccessPassA1(
            uri = uri,
            b64 = b64,
            rawBytes = fullBytes,
            passId = "ap_${SocialCrypto.toHex(passIdRaw)}",
            domainId = deriveDomainId(rootPkRaw),
            domainSafetyCode = deriveDomainSafetyCode(rootPkRaw),
            passSigHex = SocialCrypto.toHex(passSig64),
            byteLength = fullBytes.size,
            charLength = uri.length,
        )
    }

    fun decodeArrayAccessPassA1(
        uriOrB64: String,
        nowSec: Long? = null,
        enforceExpiry: Boolean = false,
    ): DecodedArrayAccessPassA1 {
        val rawStr = uriOrB64.trim()
        val b64 = when {
            rawStr.startsWith("catlink://a1#", ignoreCase = true) -> rawStr.substring("catlink://a1#".length)
            rawStr.contains("://") -> throw LogicalArrayError("A1_INVALID", "Expected catlink://a1# prefix")
            else -> rawStr
        }
        val buf = decodeStrictBase64Url(b64, "catlink://a1#", "A1_INVALID")
        if (buf.size < 64 + 1 + 64) {
            throw LogicalArrayError("A1_INVALID", "Array access pass truncated")
        }
        val bodyEnd = buf.size - 64
        val body = buf.copyOfRange(0, bodyEnd)
        val passSig64 = buf.copyOfRange(bodyEnd, buf.size)

        var pos = 0
        fun need(n: Int) {
            if (n < 0 || pos + n > body.size) {
                throw LogicalArrayError("A1_INVALID", "Array access pass truncated")
            }
        }
        val v = body[pos++].toInt() and 0xff
        if (v != 1) {
            throw LogicalArrayError("A1_INVALID", "Unsupported a1# version $v")
        }
        val flags = body[pos++].toInt() and 0xff
        if ((flags and A1_FLAG_RESERVED_MASK) != 0) {
            throw LogicalArrayError("UNSUPPORTED_A1_FLAGS", "Unsupported reserved a1# flags: 0x${flags.toString(16)}")
        }

        need(32 + 16 + 14)
        val rootPkRaw = body.copyOfRange(pos, pos + 32); pos += 32
        val rootPkHex = SocialCrypto.toHex(rootPkRaw)
        val passIdRaw = body.copyOfRange(pos, pos + 16); pos += 16
        val issuedAtSec = readUInt32BE(body, pos); pos += 4
        val expSec = readUInt32BE(body, pos); pos += 4
        val maxUses = readUInt16BE(body, pos); pos += 2
        val quotaMb = readUInt32BE(body, pos); pos += 4

        if (issuedAtSec <= 0L || expSec <= issuedAtSec) {
            throw LogicalArrayError("A1_INVALID", "Invalid a1# issued_at_sec/exp_sec")
        }
        if (maxUses < 1) {
            throw LogicalArrayError("A1_INVALID", "a1# max_uses must be >= 1")
        }
        if (quotaMb != 0L && quotaMb !in 32L..8192L) {
            throw LogicalArrayError("A1_INVALID", "a1# quota_mb out of range: $quotaMb")
        }

        var boundUid: String? = null
        if ((flags and A1_FLAG_HAS_BOUND_UID) != 0) {
            need(1)
            val uidLen = body[pos++].toInt() and 0xff
            if (uidLen != 22) {
                throw LogicalArrayError("A1_INVALID", "a1# bound_uid length must be 22, got $uidLen")
            }
            need(uidLen)
            boundUid = String(body, pos, uidLen, Charsets.UTF_8)
            pos += uidLen
            if (!UID_RE.matches(boundUid)) {
                throw LogicalArrayError("A1_INVALID", "Invalid a1# bound_uid: $boundUid")
            }
        }
        val ttl = expSec - issuedAtSec
        if (boundUid != null) {
            if (ttl > A1_BOUND_MAX_TTL_SEC) {
                throw LogicalArrayError("A1_INVALID", "Bound a1# TTL exceeds 365 days")
            }
        } else if (ttl > A1_OPEN_MAX_TTL_SEC) {
            throw LogicalArrayError("A1_INVALID", "Unbound open a1# TTL exceeds 24 hours")
        }

        var label = ""
        if ((flags and A1_FLAG_HAS_LABEL) != 0) {
            need(1)
            val labelLen = body[pos++].toInt() and 0xff
            if (labelLen !in 1..64) {
                throw LogicalArrayError("A1_INVALID", "Invalid a1# label_len $labelLen")
            }
            need(labelLen)
            label = String(body, pos, labelLen, Charsets.UTF_8)
            pos += labelLen
        }

        var domainName = ""
        if ((flags and A1_FLAG_HAS_DOMAIN_NAME) != 0) {
            need(1)
            val nameLen = body[pos++].toInt() and 0xff
            if (nameLen !in 1..64) {
                throw LogicalArrayError("A1_INVALID", "Invalid a1# domain_name len $nameLen")
            }
            need(nameLen)
            domainName = String(body, pos, nameLen, Charsets.UTF_8)
            pos += nameLen
        }

        var operatorCert: AdminDelegationCert? = null
        if ((flags and A1_FLAG_SIGNED_BY_OPERATOR) != 0) {
            need(OPERATOR_COMPACT_BYTES)
            operatorCert = decodeOperatorCompact116(body.copyOfRange(pos, pos + OPERATOR_COMPACT_BYTES), rootPkHex)
            pos += OPERATOR_COMPACT_BYTES
        }

        val (relays, nextOffset) = decodeRelaysBinV3(body, pos)
        if (nextOffset != body.size) {
            throw LogicalArrayError("A1_INVALID", "Trailing bytes in a1# payload (${body.size - nextOffset} bytes)")
        }

        val sigMsg = "CAT-ARRAY-PASS-V3|".toByteArray(Charsets.UTF_8) + body
        val sigValid = if (operatorCert != null) {
            val opVer = verifyDelegationCert(operatorCert, rootPkHex, requiredPerm = "issue_pass")
            if (opVer.ok && operatorCert.issuedAtSec <= issuedAtSec && issuedAtSec <= operatorCert.expSec) {
                val opPkRaw = assertLowerHexBytes(operatorCert.delegateePk, 32, "delegatee_pk")
                SocialCrypto.ed25519Verify(opPkRaw, sigMsg, passSig64)
            } else {
                false
            }
        } else {
            SocialCrypto.ed25519Verify(rootPkRaw, sigMsg, passSig64)
        }
        if (!sigValid) {
            throw LogicalArrayError("A1_INVALID", "Array access pass cryptographic signature verification failed")
        }

        if (enforceExpiry && nowSec != null) {
            if (issuedAtSec > nowSec + 300L) {
                throw LogicalArrayError("A1_INVALID", "Array access pass issued_at_sec is in the future")
            }
            if (nowSec > expSec) {
                throw LogicalArrayError("PASS_EXPIRED", "Array access pass has expired")
            }
            if (operatorCert != null && nowSec > operatorCert.expSec) {
                throw LogicalArrayError("PASS_EXPIRED", "Signing operator delegation has expired")
            }
        }

        val allowFullTenant = (flags and A1_FLAG_ALLOW_FULL_TENANT) != 0
        return DecodedArrayAccessPassA1(
            v = v,
            flags = flags,
            domainId = deriveDomainId(rootPkRaw),
            domainRootPk = rootPkHex,
            domainSafetyCode = deriveDomainSafetyCode(rootPkRaw),
            passId = "ap_${SocialCrypto.toHex(passIdRaw)}",
            issuedAtSec = issuedAtSec,
            expSec = expSec,
            maxUses = maxUses,
            quotaMb = quotaMb,
            scope = if (allowFullTenant) "full_tenant" else "chat_only",
            allowFullTenant = allowFullTenant,
            allowRemoteRelay = (flags and A1_FLAG_ALLOW_REMOTE_RELAY) != 0,
            boundUid = boundUid,
            label = label,
            domainName = domainName,
            signedByOperator = operatorCert != null,
            operatorCert = operatorCert,
            bootstrapNodes = relays,
            passSigHex = SocialCrypto.toHex(passSig64),
        )
    }

    // ---- DomainTopology Sign / Verify / Tie-Breaker ----

    fun signDomainTopology(domainRootSeed32: ByteArray, topoWithoutSig: JSONObject): JSONObject {
        assertExactBytes(domainRootSeed32, 32, "domain_root_seed")
        val rootPkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(domainRootSeed32))
        val payload = cloneWithoutKey(topoWithoutSig, "root_sig_hex")
            .put("v", 1)
            .put("domain_root_pk", rootPkHex)
            .put("domain_id", deriveDomainIdHex(rootPkHex))
        val canonical = canonicalJsonBytes(payload)
        val sig = SocialCrypto.ed25519Sign(
            domainRootSeed32,
            "CAT-DOMAIN-TOPO-V3|".toByteArray(Charsets.UTF_8) + canonical,
        )
        return payload.put("root_sig_hex", SocialCrypto.toHex(sig))
    }

    fun verifyDomainTopology(topo: JSONObject?, expectedDomainRootPkHex: String? = null): Boolean {
        if (topo == null) return false
        return try {
            if (topo.toString().toByteArray(Charsets.UTF_8).size > MAX_TOPOLOGY_JSON_BYTES) return false
            if (topo.optInt("v", 0) != 1) return false
            val rootPk = optCleanString(topo, "domain_root_pk")
            if (!LOWER_HEX_64_RE.matches(rootPk)) return false
            if (!expectedDomainRootPkHex.isNullOrBlank() &&
                rootPk != expectedDomainRootPkHex.trim().lowercase(Locale.ROOT)
            ) {
                return false
            }
            if (optCleanString(topo, "domain_id") != deriveDomainIdHex(rootPk)) return false
            val sigHex = optCleanString(topo, "root_sig_hex")
            if (!LOWER_HEX_128_RE.matches(sigHex)) return false
            val canonical = canonicalJsonBytes(cloneWithoutKey(topo, "root_sig_hex"))
            SocialCrypto.ed25519Verify(
                CatLinkRelayCrypto.fromHex(rootPk),
                "CAT-DOMAIN-TOPO-V3|".toByteArray(Charsets.UTF_8) + canonical,
                CatLinkRelayCrypto.fromHex(sigHex),
            )
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Deterministic ordering for DomainTopology convergence:
     * returns >0 if [incoming] supersedes [current], 0 if identical, <0 if stale.
     */
    fun compareDomainTopologyVersion(incoming: JSONObject, current: JSONObject?): Int {
        if (current == null) return 1
        val eIn = incoming.optLong("epoch", 0L)
        val eCur = current.optLong("epoch", 0L)
        if (eIn != eCur) return if (eIn > eCur) 1 else -1
        val tIn = incoming.optLong("updated_at_ms", 0L)
        val tCur = current.optLong("updated_at_ms", 0L)
        if (tIn != tCur) return if (tIn > tCur) 1 else -1
        val hIn = CatLinkRelayCrypto.sha256Hex(canonicalJsonBytes(cloneWithoutKey(incoming, "root_sig_hex")))
        val hCur = CatLinkRelayCrypto.sha256Hex(canonicalJsonBytes(cloneWithoutKey(current, "root_sig_hex")))
        return when {
            hIn > hCur -> 1
            hIn < hCur -> -1
            else -> 0
        }
    }

    fun extractTrustedNodePksFromTopology(topo: JSONObject): Set<String> {
        val compromised = HashSet<String>()
        topo.optJSONArray("compromised_node_pks")?.let { arr ->
            for (i in 0 until arr.length()) {
                val pk = if (arr.isNull(i)) "" else arr.optString(i, "").trim().lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(pk)) compromised.add(pk)
            }
        }
        val trusted = HashSet<String>()
        topo.optJSONArray("nodes")?.let { nodes ->
            for (i in 0 until nodes.length()) {
                val n = nodes.optJSONObject(i) ?: continue
                val pk = optCleanString(n, "node_ed25519_pk").lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(pk) && !compromised.contains(pk)) trusted.add(pk)
                val prevPk = optCleanString(n, "prev_node_ed25519_pk").lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(prevPk) && !compromised.contains(prevPk)) trusted.add(prevPk)
            }
        }
        return trusted
    }

    /**
     * Deterministically selects the preferred TLS endpoint from a node's `endpoints` array:
     * always prefers `:443` (canonical CatRelay TLS port) over fallback `:80`, preventing
     * `public_topology` ([80, 443]) and `domain_topology` ([443, 80]) from fighting and
     * triggering endless `endpoint_updated` reconnect loops.
     */
    fun selectPreferredEndpointJson(endpoints: JSONArray?): JSONObject? {
        if (endpoints == null || endpoints.length() == 0) return null
        var firstValid: JSONObject? = null
        var firstNon80: JSONObject? = null
        for (i in 0 until endpoints.length()) {
            val ep = endpoints.optJSONObject(i) ?: continue
            val host = optCleanString(ep, "host")
            val port = ep.optInt("port", 443)
            if (host.isEmpty() || port !in 1..65535) continue
            if (port == 443) return ep
            if (firstNon80 == null && port != 80) firstNon80 = ep
            if (firstValid == null) firstValid = ep
        }
        return firstNon80 ?: firstValid
    }

    fun extractActiveRelaysFromTopology(topo: JSONObject): List<SocialRelayEndpoint> {
        val compromised = HashSet<String>()
        topo.optJSONArray("compromised_node_pks")?.let { arr ->
            for (i in 0 until arr.length()) {
                val pk = if (arr.isNull(i)) "" else arr.optString(i, "").trim().lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(pk)) compromised.add(pk)
            }
        }
        val nodesArr = topo.optJSONArray("nodes") ?: return emptyList()
        val out = ArrayList<SocialRelayEndpoint>()
        for (i in 0 until nodesArr.length()) {
            val n = nodesArr.optJSONObject(i) ?: continue
            val state = optCleanString(n, "state").uppercase(Locale.ROOT).ifBlank { "ACTIVE" }
            if (state != "ACTIVE") continue
            val nodePk = optCleanString(n, "node_ed25519_pk").lowercase(Locale.ROOT)
            if (nodePk.isNotEmpty() && compromised.contains(nodePk)) continue
            val nodeId = optCleanString(n, "node_id")
            val cert = optCleanString(n, "cert_sha256").lowercase(Locale.ROOT)
            val eps = n.optJSONArray("endpoints") ?: continue
            if (nodeId.isEmpty() || !LOWER_HEX_64_RE.matches(cert) || eps.length() == 0) continue
            val ep0 = selectPreferredEndpointJson(eps) ?: continue
            val host = optCleanString(ep0, "host")
            val port = ep0.optInt("port", 443)
            val sni = optCleanString(ep0, "servername").ifBlank {
                optCleanString(ep0, "sni").ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
            }
            if (host.isNotEmpty() && port in 1..65535) {
                out.add(SocialRelayEndpoint(nodeId = nodeId, host = host, port = port, certSha256 = cert, sni = sni))
            }
        }
        return out
    }

    // ---- TenantGrantCert & TenantKickNotice ----

    fun signTenantGrantCert(nodeEd25519Seed32: ByteArray, grantWithoutSig: JSONObject): JSONObject {
        assertExactBytes(nodeEd25519Seed32, 32, "node_ed25519_seed")
        val nodePkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(nodeEd25519Seed32))
        val payload = cloneWithoutKey(grantWithoutSig, "issuer_sig_hex")
            .put("v", 1)
            .put("issuer_node_pk", nodePkHex)
        val canonical = canonicalJsonBytes(payload)
        val sig = SocialCrypto.ed25519Sign(
            nodeEd25519Seed32,
            "CAT-TENANT-GRANT-V3|".toByteArray(Charsets.UTF_8) + canonical,
        )
        return payload.put("issuer_sig_hex", SocialCrypto.toHex(sig))
    }

    fun verifyTenantGrantCert(
        grant: JSONObject?,
        allowedNodePks: Collection<String>?,
        nowMs: Long? = System.currentTimeMillis(),
        compromisedNodePks: Collection<String> = emptySet(),
    ): Boolean {
        if (grant == null || allowedNodePks.isNullOrEmpty()) return false
        return try {
            if (grant.optInt("v", 0) != 1) return false
            val grantId = optCleanString(grant, "grant_id")
            if (!GRANT_ID_RE.matches(grantId)) return false
            val uid = optCleanString(grant, "uid")
            if (!UID_RE.matches(uid)) return false
            val domainRootPk = optCleanString(grant, "domain_root_pk")
            if (!LOWER_HEX_64_RE.matches(domainRootPk)) return false
            if (optCleanString(grant, "domain_id") != deriveDomainIdHex(domainRootPk)) return false
            val scope = optCleanString(grant, "scope")
            if (scope != "chat_only" && scope != "full_tenant") return false
            val issuedAtMs = grant.optLong("issued_at_ms", 0L)
            val expMs = grant.optLong("exp_ms", 0L)
            if (issuedAtMs <= 0L || expMs <= issuedAtMs) return false
            if (nowMs != null && expMs <= nowMs) return false

            val compromisedSet = HashSet<String>(compromisedNodePks.size)
            for (c in compromisedNodePks) {
                val norm = c.trim().lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(norm)) compromisedSet.add(norm)
            }
            val allowedSet = HashSet<String>(allowedNodePks.size)
            for (p in allowedNodePks) {
                val norm = p.trim().lowercase(Locale.ROOT)
                if (LOWER_HEX_64_RE.matches(norm) && !compromisedSet.contains(norm)) {
                    allowedSet.add(norm)
                }
            }
            if (allowedSet.isEmpty()) return false

            val issuerPk = optCleanString(grant, "issuer_node_pk")
            if (!LOWER_HEX_64_RE.matches(issuerPk) || !allowedSet.contains(issuerPk)) {
                return false
            }
            val sigHex = optCleanString(grant, "issuer_sig_hex")
            if (!LOWER_HEX_128_RE.matches(sigHex)) return false
            val canonical = canonicalJsonBytes(cloneWithoutKey(grant, "issuer_sig_hex"))
            SocialCrypto.ed25519Verify(
                CatLinkRelayCrypto.fromHex(issuerPk),
                "CAT-TENANT-GRANT-V3|".toByteArray(Charsets.UTF_8) + canonical,
                CatLinkRelayCrypto.fromHex(sigHex),
            )
        } catch (_: Throwable) {
            false
        }
    }

    fun signTenantKickNotice(signerSeed32: ByteArray, noticeWithoutSig: JSONObject): JSONObject {
        assertExactBytes(signerSeed32, 32, "signer_seed")
        val signerPkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(signerSeed32))
        val payload = cloneWithoutKey(noticeWithoutSig, "sig_hex")
            .put("v", 1)
            .put("signer_pk", signerPkHex)
        val canonical = canonicalJsonBytes(payload)
        val sig = SocialCrypto.ed25519Sign(
            signerSeed32,
            "CAT-TENANT-KICK-V3|".toByteArray(Charsets.UTF_8) + canonical,
        )
        return payload.put("sig_hex", SocialCrypto.toHex(sig))
    }

    fun verifyTenantKickNotice(
        notice: JSONObject?,
        domainRootPkHex: String,
        revokedDelegations: Collection<String> = emptySet(),
        nowSec: Long? = null,
    ): Boolean {
        if (notice == null) return false
        return try {
            if (notice.optInt("v", 0) != 1) return false
            val signerPk = optCleanString(notice, "signer_pk")
            if (!LOWER_HEX_64_RE.matches(signerPk)) return false
            val rootPk = domainRootPkHex.trim().lowercase(Locale.ROOT)
            if (!LOWER_HEX_64_RE.matches(rootPk)) return false
            if (optCleanString(notice, "domain_id") != deriveDomainIdHex(rootPk)) return false
            val targetUid = optCleanString(notice, "target_uid")
            if (!UID_RE.matches(targetUid)) return false
            val kickedAtMs = notice.optLong("kicked_at_ms", 0L)
            if (kickedAtMs <= 0L) return false
            val kickedAtSec = kickedAtMs / 1000L
            if (signerPk != rootPk) {
                val delegCert = AdminDelegationCert.fromJson(notice.optJSONObject("delegation_cert")) ?: return false
                if (revokedDelegations.any { it.trim() == delegCert.delegationId }) return false
                if (delegCert.delegateePk != signerPk) return false
                if (kickedAtSec < delegCert.issuedAtSec || kickedAtSec > delegCert.expSec) return false
                val dVer = verifyDelegationCert(
                    cert = delegCert,
                    expectedDomainRootPkHex = rootPk,
                    nowSec = nowSec,
                    requiredPerm = "kick_tenant",
                )
                if (!dVer.ok) return false
            }
            val sigHex = optCleanString(notice, "sig_hex")
            if (!LOWER_HEX_128_RE.matches(sigHex)) return false
            val canonical = canonicalJsonBytes(cloneWithoutKey(notice, "sig_hex"))
            SocialCrypto.ed25519Verify(
                CatLinkRelayCrypto.fromHex(signerPk),
                "CAT-TENANT-KICK-V3|".toByteArray(Charsets.UTF_8) + canonical,
                CatLinkRelayCrypto.fromHex(sigHex),
            )
        } catch (_: Throwable) {
            false
        }
    }

    // ---- v3 Zero-Knowledge Multi-Tenant E2EE & Sealed Webhook ----

    fun deriveTenantRootKey(accountMasterSeed32: ByteArray): ByteArray {
        assertExactBytes(accountMasterSeed32, 32, "account_master_seed")
        return SocialCrypto.hkdfSha256(
            ikm = accountMasterSeed32,
            salt = "CATLINK-ID-SALT-V2",
            info = "CATLINK-TENANT-ROOT-V3",
            length = 32,
        )
    }

    fun deriveLanAuthKeyV3(accountMasterSeed32: ByteArray, uid: String): ByteArray {
        assertNoPipe(uid, "uid")
        val rootKey = deriveTenantRootKey(accountMasterSeed32)
        return SocialCrypto.hkdfSha256(
            ikm = rootKey,
            salt = "CAT-LAN-SALT-V3",
            info = "CAT-LAN-AUTH-V3|$uid",
            length = 32,
        )
    }

    fun buildTenantEnvelopeV3Aad(
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        fromPeer: String,
        originKind: String,
        compression: String,
        createdAtMs: Long,
        msgSaltHex: String,
    ): ByteArray {
        val joined = listOf(
            "CAT-TENANT-ENV-V3",
            SCHEME_V3_TENANT_AEAD,
            assertNoPipe(domainId, "domain_id"),
            assertNoPipe(tenantUid, "tenant_uid"),
            assertNoPipe(targetEntity, "target_entity"),
            assertNoPipe(msgId, "msg_id"),
            assertNoPipe(fromPeer, "from_peer"),
            assertNoPipe(originKind, "origin_kind"),
            assertNoPipe(compression, "compression"),
            createdAtMs.toString(),
            assertNoPipe(msgSaltHex, "msg_salt_hex"),
        ).joinToString("|")
        return joined.toByteArray(Charsets.UTF_8)
    }

    fun buildTenantEnvelopeV3SignDigest(
        aad: ByteArray,
        nonce12: ByteArray,
        ciphertextRaw: ByteArray,
    ): ByteArray {
        assertExactBytes(nonce12, 12, "nonce12")
        val md = MessageDigest.getInstance("SHA-256")
        md.update("CAT-TENANT-SIG-V3|".toByteArray(Charsets.UTF_8))
        val lenBe = ByteArray(4)
        writeUInt32BE(lenBe, 0, aad.size.toLong())
        md.update(lenBe)
        md.update(aad)
        md.update(nonce12)
        md.update(ciphertextRaw)
        return md.digest()
    }

    fun encryptTenantEnvelopeV3(
        accountMasterSeed32: ByteArray,
        deviceEd25519Seed32: ByteArray,
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        fromPeer: String,
        originKind: String,
        compression: String = "none",
        createdAtMs: Long,
        plaintextBytes: ByteArray,
        msgSaltHex: String? = null,
        nonceHex: String? = null,
    ): EncryptedTenantEnvelopeV3 {
        val saltRaw = if (msgSaltHex != null) assertLowerHexBytes(msgSaltHex, 16, "msg_salt_hex") else SocialCrypto.randomBytes(16)
        val nonce12 = if (nonceHex != null) assertLowerHexBytes(nonceHex, 12, "nonce_hex") else SocialCrypto.randomBytes(12)
        val saltHex = SocialCrypto.toHex(saltRaw)
        val nHex = SocialCrypto.toHex(nonce12)

        assertNoPipe(domainId, "domain_id")
        assertNoPipe(tenantUid, "tenant_uid")
        assertNoPipe(targetEntity, "target_entity")
        assertNoPipe(msgId, "msg_id")

        val tenantRootKey = deriveTenantRootKey(accountMasterSeed32)
        val msgKey = SocialCrypto.hkdfSha256(
            ikm = tenantRootKey,
            salt = saltRaw,
            info = "CAT-TENANT-AEAD-V3|$domainId|$tenantUid|$targetEntity|$msgId".toByteArray(Charsets.UTF_8),
            length = 32,
        )
        val aad = buildTenantEnvelopeV3Aad(
            domainId = domainId,
            tenantUid = tenantUid,
            targetEntity = targetEntity,
            msgId = msgId,
            fromPeer = fromPeer,
            originKind = originKind,
            compression = compression,
            createdAtMs = createdAtMs,
            msgSaltHex = saltHex,
        )
        val ctRaw = CatLinkRelayCrypto.chacha20Poly1305Encrypt(msgKey, nonce12, plaintextBytes, aad)
        val plainSha256 = CatLinkRelayCrypto.sha256Hex(nonce12 + ctRaw)
        val sigDigest = buildTenantEnvelopeV3SignDigest(aad, nonce12, ctRaw)
        val senderSigHex = SocialCrypto.toHex(SocialCrypto.ed25519Sign(deviceEd25519Seed32, sigDigest))
        return EncryptedTenantEnvelopeV3(
            encScheme = SCHEME_V3_TENANT_AEAD,
            msgSaltHex = saltHex,
            nonceHex = nHex,
            ciphertextB64 = Base64.getEncoder().encodeToString(ctRaw),
            plainSha256 = plainSha256,
            senderSigHex = senderSigHex,
        )
    }

    fun decryptTenantEnvelopeV3(
        accountMasterSeed32: ByteArray,
        senderDeviceEd25519PkHex: String,
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        fromPeer: String,
        originKind: String,
        compression: String = "none",
        createdAtMs: Long,
        msgSaltHex: String,
        nonceHex: String,
        ciphertextB64: String,
        plainSha256: String?,
        senderSigHex: String,
    ): ByteArray {
        val saltRaw = assertLowerHexBytes(msgSaltHex.trim().lowercase(Locale.ROOT), 16, "msg_salt_hex")
        val nonce12 = assertLowerHexBytes(nonceHex.trim().lowercase(Locale.ROOT), 12, "nonce_hex")
        val ctRaw = try {
            Base64.getDecoder().decode(ciphertextB64.trim())
        } catch (e: IllegalArgumentException) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", "Malformed ciphertext_b64", e)
        }
        val expectedSha = CatLinkRelayCrypto.sha256Hex(nonce12 + ctRaw)
        if (!plainSha256.isNullOrBlank() && !CatLinkRelayCrypto.constantTimeHexEquals(expectedSha, plainSha256)) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", "plain_sha256 mismatch on v3_tenant_aead envelope")
        }
        val normSaltHex = SocialCrypto.toHex(saltRaw)
        val aad = buildTenantEnvelopeV3Aad(
            domainId = domainId,
            tenantUid = tenantUid,
            targetEntity = targetEntity,
            msgId = msgId,
            fromPeer = fromPeer,
            originKind = originKind,
            compression = compression,
            createdAtMs = createdAtMs,
            msgSaltHex = normSaltHex,
        )
        val sigDigest = buildTenantEnvelopeV3SignDigest(aad, nonce12, ctRaw)
        val senderPkRaw = assertLowerHexBytes(senderDeviceEd25519PkHex.trim().lowercase(Locale.ROOT), 32, "sender_device_ed25519_pk")
        val sig64 = assertLowerHexBytes(senderSigHex.trim().lowercase(Locale.ROOT), 64, "sender_sig_hex")
        if (!SocialCrypto.ed25519Verify(senderPkRaw, sigDigest, sig64)) {
            throw LogicalArrayError("SIGNATURE_INVALID", "v3_tenant_aead sender_sig_hex verification failed")
        }
        val tenantRootKey = deriveTenantRootKey(accountMasterSeed32)
        val msgKey = SocialCrypto.hkdfSha256(
            ikm = tenantRootKey,
            salt = saltRaw,
            info = "CAT-TENANT-AEAD-V3|$domainId|$tenantUid|$targetEntity|$msgId".toByteArray(Charsets.UTF_8),
            length = 32,
        )
        return try {
            CatLinkRelayCrypto.chacha20Poly1305Decrypt(msgKey, nonce12, ctRaw, aad)
        } catch (se: SecurityException) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", se.message ?: "ChaCha20-Poly1305 decrypt failed", se)
        }
    }

    fun buildWebhookSealedV3Aad(
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        ephX25519PkHex: String,
        createdAtMs: Long,
        msgSaltHex: String,
    ): ByteArray {
        val joined = listOf(
            "CAT-WEBHOOK-ENV-V3",
            SCHEME_V3_WEBHOOK_SEALED,
            assertNoPipe(domainId, "domain_id"),
            assertNoPipe(tenantUid, "tenant_uid"),
            assertNoPipe(targetEntity, "target_entity"),
            assertNoPipe(msgId, "msg_id"),
            assertNoPipe(ephX25519PkHex, "eph_x25519_pk"),
            createdAtMs.toString(),
            assertNoPipe(msgSaltHex, "msg_salt_hex"),
        ).joinToString("|")
        return joined.toByteArray(Charsets.UTF_8)
    }

    fun sealWebhookEnvelopeV3(
        recipientAccountX25519PkHex: String,
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        createdAtMs: Long,
        plaintextBytes: ByteArray,
        ephX25519SkRaw32: ByteArray? = null,
        msgSaltHex: String? = null,
        nonceHex: String? = null,
    ): SealedWebhookEnvelopeV3 {
        val acctPkRaw = assertLowerHexBytes(recipientAccountX25519PkHex.trim().lowercase(Locale.ROOT), 32, "account_x25519_pk")
        val ephSk = if (ephX25519SkRaw32 != null) assertExactBytes(ephX25519SkRaw32, 32, "eph_x25519_sk") else SocialCrypto.randomBytes(32)
        val ephPkRaw = SocialCrypto.x25519PublicFromPrivate(ephSk)
        val ephPkHex = SocialCrypto.toHex(ephPkRaw)
        val saltRaw = if (msgSaltHex != null) assertLowerHexBytes(msgSaltHex, 16, "msg_salt_hex") else SocialCrypto.randomBytes(16)
        val nonce12 = if (nonceHex != null) assertLowerHexBytes(nonceHex, 12, "nonce_hex") else SocialCrypto.randomBytes(12)
        val saltHex = SocialCrypto.toHex(saltRaw)

        val shared = SocialCrypto.x25519SharedSecret(ephSk, acctPkRaw)
        val sealSalt = saltRaw + ephPkRaw + acctPkRaw
        val sealKey = SocialCrypto.hkdfSha256(
            ikm = shared,
            salt = sealSalt,
            info = "CAT-WEBHOOK-SEAL-V3|${assertNoPipe(domainId, "domain_id")}|${assertNoPipe(tenantUid, "tenant_uid")}|${assertNoPipe(targetEntity, "target_entity")}|${assertNoPipe(msgId, "msg_id")}"
                .toByteArray(Charsets.UTF_8),
            length = 32,
        )
        val aad = buildWebhookSealedV3Aad(
            domainId = domainId,
            tenantUid = tenantUid,
            targetEntity = targetEntity,
            msgId = msgId,
            ephX25519PkHex = ephPkHex,
            createdAtMs = createdAtMs,
            msgSaltHex = saltHex,
        )
        val ctRaw = CatLinkRelayCrypto.chacha20Poly1305Encrypt(sealKey, nonce12, plaintextBytes, aad)
        return SealedWebhookEnvelopeV3(
            encScheme = SCHEME_V3_WEBHOOK_SEALED,
            ephX25519Pk = ephPkHex,
            msgSaltHex = saltHex,
            nonceHex = SocialCrypto.toHex(nonce12),
            ciphertextB64 = Base64.getEncoder().encodeToString(ctRaw),
            plainSha256 = CatLinkRelayCrypto.sha256Hex(nonce12 + ctRaw),
        )
    }

    fun unsealWebhookEnvelopeV3(
        recipientAccountX25519SkRaw32: ByteArray,
        domainId: String,
        tenantUid: String,
        targetEntity: String,
        msgId: String,
        ephX25519PkHex: String,
        createdAtMs: Long,
        msgSaltHex: String,
        nonceHex: String,
        ciphertextB64: String,
        plainSha256: String?,
    ): ByteArray {
        val acctSk = assertExactBytes(recipientAccountX25519SkRaw32, 32, "account_x25519_sk")
        val acctPkRaw = SocialCrypto.x25519PublicFromPrivate(acctSk)
        val ephPkNorm = ephX25519PkHex.trim().lowercase(Locale.ROOT)
        val ephPkRaw = assertLowerHexBytes(ephPkNorm, 32, "eph_x25519_pk")
        val saltRaw = assertLowerHexBytes(msgSaltHex.trim().lowercase(Locale.ROOT), 16, "msg_salt_hex")
        val nonce12 = assertLowerHexBytes(nonceHex.trim().lowercase(Locale.ROOT), 12, "nonce_hex")
        val ctRaw = try {
            Base64.getDecoder().decode(ciphertextB64.trim())
        } catch (e: IllegalArgumentException) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", "Malformed webhook ciphertext_b64", e)
        }
        val expectedSha = CatLinkRelayCrypto.sha256Hex(nonce12 + ctRaw)
        if (!plainSha256.isNullOrBlank() && !CatLinkRelayCrypto.constantTimeHexEquals(expectedSha, plainSha256)) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", "plain_sha256 mismatch on v3_webhook_sealed envelope")
        }
        val shared = SocialCrypto.x25519SharedSecret(acctSk, ephPkRaw)
        val sealSalt = saltRaw + ephPkRaw + acctPkRaw
        val sealKey = SocialCrypto.hkdfSha256(
            ikm = shared,
            salt = sealSalt,
            info = "CAT-WEBHOOK-SEAL-V3|${assertNoPipe(domainId, "domain_id")}|${assertNoPipe(tenantUid, "tenant_uid")}|${assertNoPipe(targetEntity, "target_entity")}|${assertNoPipe(msgId, "msg_id")}"
                .toByteArray(Charsets.UTF_8),
            length = 32,
        )
        val aad = buildWebhookSealedV3Aad(
            domainId = domainId,
            tenantUid = tenantUid,
            targetEntity = targetEntity,
            msgId = msgId,
            ephX25519PkHex = ephPkNorm,
            createdAtMs = createdAtMs,
            msgSaltHex = SocialCrypto.toHex(saltRaw),
        )
        return try {
            CatLinkRelayCrypto.chacha20Poly1305Decrypt(sealKey, nonce12, ctRaw, aad)
        } catch (se: SecurityException) {
            throw LogicalArrayError("AEAD_AUTH_FAILED", se.message ?: "Webhook ChaCha20-Poly1305 decrypt failed", se)
        }
    }

    // ---- CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3 ----

    fun buildAuthV3SignPayload(params: AuthV3SignParams): ByteArray {
        val certNorm = params.certSha256.trim().lowercase(Locale.ROOT)
        if (!LOWER_HEX_64_RE.matches(certNorm)) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "cert_sha256 must be 64-char lowercase hex")
        }
        val joined = listOf(
            "CAT-AUTH-V3",
            assertNoPipe(params.challenge, "challenge"),
            assertNoPipe(params.nodeId, "node_id"),
            certNorm,
            assertNoPipe(params.domainId, "domain_id"),
            assertNoPipe(params.uid, "uid"),
            assertNoPipe(params.deviceId, "device_id"),
            assertNoPipe(params.authMode, "auth_mode"),
            assertNoPipe(params.passOrGrantId, "pass_or_grant_id"),
            assertNoPipe(params.enrollTokenSha256, "enroll_token_sha256"),
            params.timestampMs.toString(),
        ).joinToString("|")
        return joined.toByteArray(Charsets.UTF_8)
    }

    fun signAuthV3(deviceEd25519Seed32: ByteArray, params: AuthV3SignParams): String =
        SocialCrypto.toHex(SocialCrypto.ed25519Sign(deviceEd25519Seed32, buildAuthV3SignPayload(params)))

    fun verifyAuthV3(deviceEd25519PkHex: String, params: AuthV3SignParams, sigHex: String): Boolean {
        return try {
            SocialCrypto.ed25519Verify(
                assertLowerHexBytes(deviceEd25519PkHex.trim().lowercase(Locale.ROOT), 32, "device_ed25519_pk"),
                buildAuthV3SignPayload(params),
                assertLowerHexBytes(sigHex.trim().lowercase(Locale.ROOT), 64, "device_sig_hex"),
            )
        } catch (_: Throwable) {
            false
        }
    }

    fun buildDomainControlSignPayload(
        domainId: String,
        targetNodeId: String,
        action: String,
        nonceHex: String,
        timestampMs: Long,
        paramsWithoutAuthSig: JSONObject,
    ): ByteArray {
        val target = assertNoPipe(targetNodeId.trim(), "target_node_id")
        if (target.isEmpty() || target == "*") {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "target_node_id must be a concrete node_id (never '*')")
        }
        if (!LOWER_HEX_32_RE.matches(nonceHex)) {
            throw LogicalArrayError("DOMAIN_FIELD_INVALID", "nonce_hex must be 32-char lowercase hex (16 bytes)")
        }
        val prefix = listOf(
            "CAT-DOMAIN-CTL-V3",
            assertNoPipe(domainId, "domain_id"),
            target,
            assertNoPipe(action, "action"),
            nonceHex,
            timestampMs.toString(),
            "",
        ).joinToString("|").toByteArray(Charsets.UTF_8)
        val canonicalParams = canonicalJsonBytes(cloneWithoutKey(paramsWithoutAuthSig, "auth_sig"))
        return prefix + canonicalParams
    }

    fun signDomainControl(
        signerSeed32: ByteArray,
        domainId: String,
        targetNodeId: String,
        action: String,
        timestampMs: Long,
        params: JSONObject,
        delegationCert: AdminDelegationCert? = null,
        nonceHex: String? = null,
    ): JSONObject {
        assertExactBytes(signerSeed32, 32, "signer_seed")
        val signerPkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(signerSeed32))
        val nHex = nonceHex ?: SocialCrypto.toHex(SocialCrypto.randomBytes(16))
        val msg = buildDomainControlSignPayload(
            domainId = domainId,
            targetNodeId = targetNodeId,
            action = action,
            nonceHex = nHex,
            timestampMs = timestampMs,
            paramsWithoutAuthSig = params,
        )
        val sigHex = SocialCrypto.toHex(SocialCrypto.ed25519Sign(signerSeed32, msg))
        val authSig = JSONObject()
            .put("signer_pk", signerPkHex)
            .put("target_node_id", targetNodeId)
            .put("nonce_hex", nHex)
            .put("timestamp_ms", timestampMs)
            .put("sig_hex", sigHex)
        if (delegationCert != null) {
            authSig.put("delegation_cert", delegationCert.toJson())
        }
        return cloneWithoutKey(params, "auth_sig").put("auth_sig", authSig)
    }

    fun verifyDomainControl(
        domainId: String,
        expectedTargetNodeId: String,
        action: String,
        paramsWithAuthSig: JSONObject?,
        expectedDomainRootPkHex: String? = null,
        expectedDevicePkHex: String? = null,
        requiredPerm: String? = null,
        revokedDelegations: Collection<String> = emptySet(),
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        if (paramsWithAuthSig == null) return false
        val hasRootAnchor = !expectedDomainRootPkHex.isNullOrBlank()
        val hasDeviceAnchor = !expectedDevicePkHex.isNullOrBlank()
        if (!hasRootAnchor && !hasDeviceAnchor) return false
        return try {
            val authSig = paramsWithAuthSig.optJSONObject("auth_sig") ?: return false
            val targetNodeId = optCleanString(authSig, "target_node_id")
            if (targetNodeId != expectedTargetNodeId) return false
            val nonceHex = optCleanString(authSig, "nonce_hex")
            val tsMs = authSig.optLong("timestamp_ms", 0L)
            if (tsMs <= 0L || kotlin.math.abs(nowMs - tsMs) > DOMAIN_CONTROL_TIMESTAMP_WINDOW_MS) {
                return false
            }
            val signerPk = optCleanString(authSig, "signer_pk")
            if (!LOWER_HEX_64_RE.matches(signerPk)) return false
            val sigHex = optCleanString(authSig, "sig_hex")

            if (hasDeviceAnchor) {
                val expectedDevPk = expectedDevicePkHex!!.trim().lowercase(Locale.ROOT)
                if (!LOWER_HEX_64_RE.matches(expectedDevPk) || signerPk != expectedDevPk) {
                    return false
                }
            } else {
                val rootPk = expectedDomainRootPkHex!!.trim().lowercase(Locale.ROOT)
                if (!LOWER_HEX_64_RE.matches(rootPk) || domainId != deriveDomainIdHex(rootPk)) {
                    return false
                }
                if (signerPk != rootPk) {
                    val delegCert = AdminDelegationCert.fromJson(authSig.optJSONObject("delegation_cert"))
                        ?: return false
                    if (revokedDelegations.any { it.trim() == delegCert.delegationId }) return false
                    if (delegCert.delegateePk != signerPk) return false
                    val dVer = verifyDelegationCert(
                        cert = delegCert,
                        expectedDomainRootPkHex = rootPk,
                        nowSec = nowMs / 1000L,
                        requiredPerm = requiredPerm,
                        targetNodeId = expectedTargetNodeId,
                    )
                    if (!dVer.ok) return false
                }
            }

            val msg = buildDomainControlSignPayload(
                domainId = domainId,
                targetNodeId = targetNodeId,
                action = action,
                nonceHex = nonceHex,
                timestampMs = tsMs,
                paramsWithoutAuthSig = paramsWithAuthSig,
            )
            SocialCrypto.ed25519Verify(
                assertLowerHexBytes(signerPk, 32, "signer_pk"),
                msg,
                assertLowerHexBytes(sigHex, 64, "sig_hex"),
            )
        } catch (_: Throwable) {
            false
        }
    }

    // ---- Secretless Tenant Pairing QR `catlink://p2#` (v: 3) ----

    fun encodePairingQrV3(payload: PairingQrV3Payload): String {
        val lanArr = JSONArray()
        for ((host, port, cert) in payload.lanEndpoints) {
            lanArr.put(JSONArray().put(host).put(port).put(cert.trim().lowercase(Locale.ROOT)))
        }
        val cloudArr = JSONArray()
        for (n in payload.cloudNodes) {
            cloudArr.put(
                JSONArray()
                    .put(n.nodeId)
                    .put(n.host)
                    .put(n.port)
                    .put(n.certSha256.trim().lowercase(Locale.ROOT))
            )
        }
        val obj = JSONObject()
            .put("v", 3)
            .put("d", payload.domainId)
            .put("u", payload.uid)
            .put("t", payload.authToken)
            .put("o", payload.ownerEntity.ifBlank { "P_owner" })
            .put("n", payload.sni.ifBlank { SocialCrypto.DEFAULT_RELAY_SNI })
            .put("l", lanArr)
            .put("c", cloudArr)
        if (payload.bridgePeerId.isNotBlank()) {
            obj.put("b", payload.bridgePeerId)
        }
        val canonical = canonicalJsonBytes(obj)
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(canonical)
        return "catlink://p2#$b64"
    }

    fun decodePairingQrV3(uri: String): PairingQrV3Payload {
        val trimmed = uri.trim()
        if (!trimmed.startsWith("catlink://p2#", ignoreCase = true)) {
            throw LogicalArrayError("PAIRING_QR_INVALID", "Missing catlink://p2# prefix")
        }
        val raw = decodeStrictBase64Url(trimmed.substring("catlink://p2#".length), "catlink://p2#", "PAIRING_QR_INVALID")
        val obj = try {
            parseStrictJsonObject(String(raw, Charsets.UTF_8))
        } catch (e: Throwable) {
            throw LogicalArrayError("PAIRING_QR_INVALID", "Malformed p2#(v:3) JSON payload", e)
        }
        if (obj.optInt("v", 0) != 3 || obj.has("s")) {
            throw LogicalArrayError("PAIRING_QR_INVALID", "Expected secretless v:3 pairing payload without cluster_secret")
        }
        val domainId = optCleanString(obj, "d")
        val uid = optCleanString(obj, "u")
        val authToken = optCleanString(obj, "t")
        if (domainId.isEmpty() || uid.isEmpty() || authToken.isEmpty()) {
            throw LogicalArrayError("PAIRING_QR_INVALID", "p2#(v:3) missing required d/u/t fields")
        }
        val ownerEntity = optCleanString(obj, "o").ifBlank { "P_owner" }
        val sni = optCleanString(obj, "n").ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
        val bridgePeerId = optCleanString(obj, "b")

        val lanList = ArrayList<Triple<String, Int, String>>()
        obj.optJSONArray("l")?.let { arr ->
            for (i in 0 until arr.length()) {
                val item = arr.optJSONArray(i) ?: continue
                if (item.length() < 2) continue
                val host = item.optString(0, "").trim()
                val port = item.optInt(1, 0)
                val cert = if (item.length() >= 3) item.optString(2, "").trim().lowercase(Locale.ROOT) else ""
                if (host.isNotEmpty() && port in 1..65535) {
                    lanList.add(Triple(host, port, cert))
                }
            }
        }
        val cloudList = ArrayList<SocialRelayEndpoint>()
        obj.optJSONArray("c")?.let { arr ->
            for (i in 0 until arr.length()) {
                val item = arr.optJSONArray(i) ?: continue
                if (item.length() < 4) continue
                val nodeId = item.optString(0, "").trim()
                val host = item.optString(1, "").trim()
                val port = item.optInt(2, 0)
                val cert = item.optString(3, "").trim().lowercase(Locale.ROOT)
                if (nodeId.isNotEmpty() && host.isNotEmpty() && port in 1..65535 && LOWER_HEX_64_RE.matches(cert)) {
                    cloudList.add(SocialRelayEndpoint(nodeId, host, port, cert, sni))
                }
            }
        }
        return PairingQrV3Payload(
            v = 3,
            domainId = domainId,
            uid = uid,
            authToken = authToken,
            ownerEntity = ownerEntity,
            sni = sni,
            lanEndpoints = lanList,
            cloudNodes = cloudList,
            bridgePeerId = bridgePeerId,
        )
    }

    // ---- HTTP Status Mapping (Plan §4.3) ----

    fun mapErrorCodeToHttpStatus(code: String?): Int = when (code?.trim()?.uppercase(Locale.ROOT).orEmpty()) {
        "UNSUPPORTED_A1_FLAGS",
        "A1_INVALID",
        "DOMAIN_FIELD_INVALID",
        "TENANT_BUNDLE_MUST_BE_CBIN_V2",
        "INVALID_PERMISSION_MASK",
        "PAIRING_QR_INVALID",
        "BAD_REQUEST",
        "INVALID_BODY" -> 400

        "LOOPBACK_ONLY",
        "ADMIN_SIGNATURE_REQUIRED",
        "DELEGATION_REVOKED",
        "DELEGATION_PERMISSION_DENIED",
        "TENANT_KICKED",
        "TENANT_PASS_PREDATES_KICK",
        "PASS_BOUND_UID_MISMATCH",
        "NAMESPACE_FORBIDDEN",
        "SIGNATURE_INVALID",
        "AEAD_AUTH_FAILED" -> 403

        "NOT_FOUND" -> 404

        "EPOCH_CONFLICT",
        "DOMAIN_ALREADY_INITIALIZED",
        "PASS_EXHAUSTED" -> 409

        "PASS_EXPIRED",
        "PASS_REVOKED",
        "GRANT_EXPIRED" -> 410

        "DOMAIN_NOT_INITIALIZED",
        "DOMAIN_INIT_INCOMPLETE_NODES",
        "DOMAIN_CAS_AUTHORITY_UNAVAILABLE",
        "CLOUD_NOT_CONNECTED" -> 503

        else -> 500
    }

    // ---- Binary Helpers ----

    private fun readUInt16BE(src: ByteArray, offset: Int): Int =
        ((src[offset].toInt() and 0xff) shl 8) or (src[offset + 1].toInt() and 0xff)

    private fun writeUInt16BE(dest: ByteArray, offset: Int, value: Int) {
        dest[offset] = ((value ushr 8) and 0xff).toByte()
        dest[offset + 1] = (value and 0xff).toByte()
    }

    private fun readUInt32BE(src: ByteArray, offset: Int): Long =
        ((src[offset].toLong() and 0xffL) shl 24) or
            ((src[offset + 1].toLong() and 0xffL) shl 16) or
            ((src[offset + 2].toLong() and 0xffL) shl 8) or
            (src[offset + 3].toLong() and 0xffL)

    private fun writeUInt32BE(dest: ByteArray, offset: Int, value: Long) {
        dest[offset] = ((value ushr 24) and 0xffL).toByte()
        dest[offset + 1] = ((value ushr 16) and 0xffL).toByte()
        dest[offset + 2] = ((value ushr 8) and 0xffL).toByte()
        dest[offset + 3] = (value and 0xffL).toByte()
    }
}
