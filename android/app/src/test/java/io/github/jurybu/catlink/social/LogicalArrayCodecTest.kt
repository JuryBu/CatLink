package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.CloudRelay5gTransport
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.math.BigDecimal
import java.util.Base64

/**
 * Bit-for-bit interoperability verification and red-team negative tests for CatLink v3.0 Phase 1
 * logical array cryptography (`LogicalArrayCodec`) against `docs/catlink-v3-golden-vectors.json`.
 */
class LogicalArrayCodecTest {

    // Deterministic golden seeds & public keys from docs/catlink-v3-golden-vectors.json (v3.0.0-phase1)
    private val domainRootSeedHex = "1111111111111111111111111111111111111111111111111111111111111111"
    private val domainRootPkHex = "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737"
    private val operatorDeviceSeedHex = "2222222222222222222222222222222222222222222222222222222222222222"
    private val operatorDevicePkHex = "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0"
    private val nodeEd25519SeedHex = "3333333333333333333333333333333333333333333333333333333333333333"
    private val nodeEd25519PkHex = "17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce"
    private val tenantMasterSeedHex = "4444444444444444444444444444444444444444444444444444444444444444"
    private val tenantUid = "u_d387d82e37c076211137"
    private val tenantAccountX25519SkHex = "a073d1bae13bf7278615482f7d2689125e29897398bf5196b43dcb9a73599449"
    private val tenantAccountX25519PkHex = "6b95831769bf8d7a733ec37e56bc747fbf852379d1484460fdfc4679cf9e3d7b"
    private val tenantDeviceSeedHex = "5555555555555555555555555555555555555555555555555555555555555555"
    private val tenantDevicePkHex = "c6822637c7d310ec57627be00ba259d253749f4aaf644470cffbe53a35f73242"
    private val webhookEphX25519SkHex = "6666666666666666666666666666666666666666666666666666666666666666"

    private val expectedDomainId = "dom_10ba682c8ad13513"
    private val expectedSafetyCode = "1A22-C17F-9260"

    private val goldenRelays = listOf(
        SocialRelayEndpoint(
            nodeId = "node-sh-1",
            host = "198.51.100.10",
            port = 443,
            certSha256 = "a".repeat(64),
            sni = "catrelay-v1.internal",
        ),
        SocialRelayEndpoint(
            nodeId = "node-v6-2",
            host = "2001:db8::1",
            port = 443,
            certSha256 = "b".repeat(64),
            sni = "custom.internal",
        ),
        SocialRelayEndpoint(
            nodeId = "node-dns-3",
            host = "relay.example.internal",
            port = 8443,
            certSha256 = "c".repeat(64),
            sni = "catrelay-v1.internal",
        ),
    )

    private val goldenDelegationSigHex =
        "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b62" +
            "7b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"

    private val goldenCompact116Hex =
        "01010102030405060708a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97" +
            "f864127ff9383455a4f0000f6b212bc06d025f40b4223d120f9f935b74894d67" +
            "bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f4257" +
            "3c893acbc44832f310ed2cbed07de14254fa9004"

    private val goldenRootBoundA1Uri =
        "catlink://a1#ASvQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN6Gio6SlpqeosbKztLW2t7hrISvAayJ9QAABAAABABZ1X2QzODdkODJlMzdjMDc2MjExMTM3BUFsaWNlEkRlbW8gTG9naWNhbCBBcnJheQIJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAlub2RlLXY2LTIGIAENuAAAAAAAAAAAAAAAAQG7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sPY3VzdG9tLmludGVybmFsxB_CY76Ff4W1uGRpNpmLkj2u4IhKNliCol_YaCfqqV5aH44YQK94dd0R9a48OZAV6jQDhxi_vdJYE_ylqVrTAw"

    private val goldenOpOpenA1Uri =
        "catlink://a1#ATjQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN8HCw8TFxsfI0dLT1NXW19hrISwkayE6NAADAAAAAAtPcGVuIEludml0ZRJEZW1vIExvZ2ljYWwgQXJyYXkBAQECAwQFBgcIoJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPAAD2shK8BtAl9AtCI9Eg-fk1t0iU1nu5Xjh-uOJ3oY2eFzEe-U3BWga2J7Y-ecQWxunj1vQlc8iTrLxEgy8xDtLL7QfeFCVPqQBAEJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAClAE_aUUl00mhAz7AhZZv7Wkn48DkY8MTUPSZ9GG-iycwmWODx8hCVLtNDI64ApDDwXzbuSEyjoHBjdQOTEjwY"

    private val goldenPairingV3Uri =
        "catlink://p2#eyJiIjoiUF9hbGljZV9jYXRsaW5rX2JyaWRnZSIsImMiOltbIm5vZGUtc2gtMSIsIjE5OC41MS4xMDAuMTAiLDQ0MywiYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYSJdXSwiZCI6ImRvbV8xMGJhNjgyYzhhZDEzNTEzIiwibCI6W1siMTkyLjE2OC4xMC4yMCIsMTk4NDMsImRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGQiXV0sIm4iOiJjYXRyZWxheS12MS5pbnRlcm5hbCIsIm8iOiJQX293bmVyIiwidCI6ImVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZiIsInUiOiJ1X2QzODdkODJlMzdjMDc2MjExMTM3IiwidiI6M30"

    private fun hex(s: String): ByteArray = LogicalArrayCodec.assertLowerHexBytes(s, s.length / 2, "test_hex")

    private fun assertThrowsCode(expectedCode: String, block: () -> Unit) {
        try {
            block()
            fail("Expected LogicalArrayError($expectedCode)")
        } catch (err: LogicalArrayError) {
            assertEquals("Expected error code $expectedCode, got ${err.code}: ${err.message}", expectedCode, err.code)
        }
    }

    @Test
    fun matchesJcsLiteGoldenVectorAndRejectsInvalidInputs() {
        val inputJson = JSONObject()
            .put("2", "two")
            .put("10", "ten")
            .put("z", 1)
            .put("a", JSONArray().put(true).put(JSONObject.NULL).put(-42).put(9007199254740991L))
            .put("nested", JSONObject().put("1", 1).put("b", 0))
        val expected = """{"10":"ten","2":"two","a":[true,null,-42,9007199254740991],"nested":{"1":1,"b":0},"z":1}"""

        assertEquals(expected, LogicalArrayCodec.canonicalJsonString(inputJson))
        assertEquals(expected, String(LogicalArrayCodec.canonicalJsonBytes(inputJson), Charsets.UTF_8))
        assertEquals(
            expected,
            String(
                LogicalArrayCodec.canonicalJsonBytesFromRawJson(
                    """{"z":1, "2":"two", "10":"ten", "a":[true, null, -42, 9007199254740991], "nested":{"b":0, "1":1}}"""
                ),
                Charsets.UTF_8,
            ),
        )

        // Reject floats (Double, Float, BigDecimal, raw JSON decimal/exponent)
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("bad" to 1.5))
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("bad" to 1.0f))
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("bad" to BigDecimal("1.0")))
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonBytesFromRawJson("""{"bad":1.0}""")
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonBytesFromRawJson("""{"bad":1e5}""")
        }
        // Reject non-ASCII keys, empty key, duplicate keys, out-of-range int, depth > 8
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("非ASCII" to 1))
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("" to 1))
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonBytesFromRawJson("""{"a":1,"a":2}""")
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(mapOf("big" to 9007199254740992L))
        }
        var deep: Any = 1
        for (i in 0 until 9) {
            deep = mapOf("k$i" to deep)
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.canonicalJsonString(deep)
        }
    }

    @Test
    fun matchesDomainIdentitySafetyCodeAndPermissionMaskVectors() {
        assertEquals(expectedDomainId, LogicalArrayCodec.deriveDomainIdHex(domainRootPkHex))
        assertEquals(expectedSafetyCode, LogicalArrayCodec.deriveDomainSafetyCodeHex(domainRootPkHex))

        // perm_mask <-> permissions equivalence
        assertEquals(0x000F, LogicalArrayCodec.permissionsToMask(LogicalArrayCodec.DEFAULT_OPERATOR_PERMS))
        assertEquals(
            listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            LogicalArrayCodec.maskToPermissions(0x000F, "domain_operator"),
        )

        // Hard red-team guard: domain_operator must NEVER hold bit6 (manage_delegations) or unknown bits 0xFF80
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.permissionsToMask(listOf("manage_delegations"), "domain_operator")
        }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.maskToPermissions(0x0041, "domain_operator")
        }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.maskToPermissions(0x0080, "domain_operator")
        }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.maskToPermissions(0xFF80, "cross_domain_delegate")
        }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.maskToPermissions(0, "domain_operator")
        }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.permissionsToMask(listOf("unknown_perm"), "domain_operator")
        }
    }

    @Test
    fun matchesDelegationCertAndCompact116ByteExactVectors() {
        val signed = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Test Phone Operator",
            scopeNodes = listOf("*"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )
        assertEquals(expectedDomainId, signed.domainId)
        assertEquals(domainRootPkHex, signed.delegatorRootPk)
        assertEquals(15, signed.permMask)
        assertEquals(goldenDelegationSigHex, signed.rootSigHex)

        val compact116 = LogicalArrayCodec.encodeOperatorCompact116(signed)
        assertEquals(116, compact116.size)
        assertEquals(goldenCompact116Hex, SocialCrypto.toHex(compact116))

        val decodedCompact = LogicalArrayCodec.decodeOperatorCompact116(compact116, domainRootPkHex)
        assertEquals(signed.delegationId, decodedCompact.delegationId)
        assertEquals(signed.delegateePk, decodedCompact.delegateePk)
        assertEquals(signed.permMask, decodedCompact.permMask)
        assertEquals(signed.permissions, decodedCompact.permissions)
        assertEquals(signed.rootSigHex, decodedCompact.rootSigHex)

        val okVer = LogicalArrayCodec.verifyDelegationCert(
            cert = decodedCompact,
            expectedDomainRootPkHex = domainRootPkHex,
            nowSec = 1797336100L,
            requiredPerm = "issue_pass",
            targetNodeId = "node-sh-1",
        )
        assertTrue(okVer.ok)
        assertEquals(listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"), okVer.permissions)

        // Negative verification checks
        assertFalse(LogicalArrayCodec.verifyDelegationCert(decodedCompact, "00".repeat(32)).ok)
        assertFalse(LogicalArrayCodec.verifyDelegationCert(decodedCompact, domainRootPkHex, nowSec = 1828872001L).ok)
        assertFalse(LogicalArrayCodec.verifyDelegationCert(decodedCompact, domainRootPkHex, requiredPerm = "manage_nodes").ok)
        assertFalse(
            LogicalArrayCodec.verifyDelegationCert(
                signed.copy(permissions = listOf("issue_pass")),
                domainRootPkHex,
            ).ok
        )
        // Compact 116B with bit6 tampered must be rejected on decode
        val tamperedOpBit6 = compact116.copyOf().also { it[43] = (it[43].toInt() or 0x40).toByte() }
        assertThrowsCode("INVALID_PERMISSION_MASK") {
            LogicalArrayCodec.decodeOperatorCompact116(tamperedOpBit6, domainRootPkHex)
        }
    }

    @Test
    fun matchesRelaysBinV3GoldenVectorWithIpv4Ipv6AndHost() {
        val expectedHex =
            "03096e6f64652d73682d3104c633640a01bbaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa00" +
                "096e6f64652d76362d320620010db800000000000000000000000101bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" +
                "0f637573746f6d2e696e7465726e616c" +
                "0a6e6f64652d646e732d33011672656c61792e6578616d706c652e696e7465726e616c20fbcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc00"

        val encoded = LogicalArrayCodec.encodeRelaysBinV3(goldenRelays)
        assertEquals(expectedHex, SocialCrypto.toHex(encoded))

        val (decoded, nextOffset) = LogicalArrayCodec.decodeRelaysBinV3(encoded, 0)
        assertEquals(encoded.size, nextOffset)
        assertEquals(goldenRelays, decoded)

        // Negative checks
        assertThrowsCode("A1_INVALID") { LogicalArrayCodec.encodeRelaysBinV3(emptyList()) }
        assertThrowsCode("A1_INVALID") { LogicalArrayCodec.decodeRelaysBinV3(byteArrayOf(0), 0) }
        assertThrowsCode("A1_INVALID") { LogicalArrayCodec.decodeRelaysBinV3(byteArrayOf(9), 0) }
        val badPort = encoded.copyOf()
        // Corrupt node-sh-1 port to 0
        badPort[16] = 0
        badPort[17] = 0
        assertThrowsCode("A1_INVALID") { LogicalArrayCodec.decodeRelaysBinV3(badPort, 0) }
    }

    @Test
    fun matchesArrayAccessPassA1RootAndOperatorGoldenVectors() {
        // 1. Root-signed bound pass
        val rootEncoded = LogicalArrayCodec.encodeArrayAccessPassA1(
            signerSeed32 = hex(domainRootSeedHex),
            passIdRaw16 = hex("a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8"),
            issuedAtSec = 1797336000L,
            expSec = 1797422400L,
            maxUses = 1,
            quotaMb = 256L,
            allowFullTenant = true,
            allowRemoteRelay = false,
            boundUid = tenantUid,
            label = "Alice",
            domainName = "Demo Logical Array",
            bootstrapNodes = goldenRelays.take(2),
        )
        assertEquals(304, rootEncoded.byteLength)
        assertEquals(419, rootEncoded.charLength)
        assertEquals(goldenRootBoundA1Uri, rootEncoded.uri)

        val decRoot = LogicalArrayCodec.decodeArrayAccessPassA1(goldenRootBoundA1Uri)
        assertEquals(1, decRoot.v)
        assertEquals(43, decRoot.flags)
        assertEquals(expectedDomainId, decRoot.domainId)
        assertEquals(domainRootPkHex, decRoot.domainRootPk)
        assertEquals(expectedSafetyCode, decRoot.domainSafetyCode)
        assertEquals("ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8", decRoot.passId)
        assertEquals(1797336000L, decRoot.issuedAtSec)
        assertEquals(1797422400L, decRoot.expSec)
        assertEquals(1, decRoot.maxUses)
        assertEquals(256L, decRoot.quotaMb)
        assertEquals("full_tenant", decRoot.scope)
        assertTrue(decRoot.allowFullTenant)
        assertFalse(decRoot.allowRemoteRelay)
        assertEquals(tenantUid, decRoot.boundUid)
        assertEquals("Alice", decRoot.label)
        assertEquals("Demo Logical Array", decRoot.domainName)
        assertFalse(decRoot.signedByOperator)
        assertNull(decRoot.operatorCert)
        assertEquals(goldenRelays.take(2), decRoot.bootstrapNodes)
        assertEquals(
            "c41fc263be857f85b5b8646936998b923daee0884a365882a25fd86827eaa95e" +
                "5a1f8e1840af7875dd11f5ae3c399015ea34038718bfbdd25813fca5a95ad303",
            decRoot.passSigHex,
        )

        // 2. Operator-signed open pass with 116B compact operator block
        val opCert = LogicalArrayCodec.decodeOperatorCompact116(hex(goldenCompact116Hex), domainRootPkHex)
        val opEncoded = LogicalArrayCodec.encodeArrayAccessPassA1(
            signerSeed32 = hex(operatorDeviceSeedHex),
            operatorCert = opCert,
            passIdRaw16 = hex("c1c2c3c4c5c6c7c8d1d2d3d4d5d6d7d8"),
            issuedAtSec = 1797336100L,
            expSec = 1797339700L,
            maxUses = 3,
            quotaMb = 0L,
            allowFullTenant = false,
            allowRemoteRelay = false,
            boundUid = null,
            label = "Open Invite",
            domainName = "Demo Logical Array",
            bootstrapNodes = goldenRelays.take(1),
        )
        assertEquals(326, opEncoded.byteLength)
        assertEquals(448, opEncoded.charLength)
        assertEquals(goldenOpOpenA1Uri, opEncoded.uri)

        val decOp = LogicalArrayCodec.decodeArrayAccessPassA1(goldenOpOpenA1Uri)
        assertEquals(56, decOp.flags)
        assertEquals("ap_c1c2c3c4c5c6c7c8d1d2d3d4d5d6d7d8", decOp.passId)
        assertEquals("chat_only", decOp.scope)
        assertFalse(decOp.allowFullTenant)
        assertNull(decOp.boundUid)
        assertTrue(decOp.signedByOperator)
        assertNotNull(decOp.operatorCert)
        assertEquals("dlg_0102030405060708", decOp.operatorCert!!.delegationId)
        assertEquals(
            "294013f694525d349a1033ec085966fed6927e3c0e463c31350f499f461be8b2" +
                "730996383c7c84254bb4d0c8eb80290c3c17cdbb921328e81c18dd40e4c48f06",
            decOp.passSigHex,
        )
    }

    @Test
    fun rejectsRedTeamArrayAccessPassA1Payloads() {
        val rawRoot = Base64.getUrlDecoder().decode(goldenRootBoundA1Uri.removePrefix("catlink://a1#"))

        // 1. Reserved flags bit6 and bit7 must fail with UNSUPPORTED_A1_FLAGS
        for (reservedBit in listOf(0x40, 0x80, 0xC0)) {
            val badFlag = rawRoot.copyOf().also { it[1] = (it[1].toInt() or reservedBit).toByte() }
            val badUri = "catlink://a1#${Base64.getUrlEncoder().withoutPadding().encodeToString(badFlag)}"
            assertThrowsCode("UNSUPPORTED_A1_FLAGS") {
                LogicalArrayCodec.decodeArrayAccessPassA1(badUri)
            }
        }

        // 2. Padded base64url must be rejected
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.decodeArrayAccessPassA1("${goldenRootBoundA1Uri}=")
        }

        // 3. Trailing garbage byte between body and pass_sig must be rejected
        val body = rawRoot.copyOfRange(0, rawRoot.size - 64)
        val sig = rawRoot.copyOfRange(rawRoot.size - 64, rawRoot.size)
        val withTrailing = body + byteArrayOf(0x00) + sig
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.decodeArrayAccessPassA1(
                "catlink://a1#${Base64.getUrlEncoder().withoutPadding().encodeToString(withTrailing)}"
            )
        }

        // 4. Forged / tampered signature must be rejected
        val tamperedSig = rawRoot.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0x01).toByte() }
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.decodeArrayAccessPassA1(
                "catlink://a1#${Base64.getUrlEncoder().withoutPadding().encodeToString(tamperedSig)}"
            )
        }

        // 5. Expired pass must fail with PASS_EXPIRED when enforceExpiry=true
        assertThrowsCode("PASS_EXPIRED") {
            LogicalArrayCodec.decodeArrayAccessPassA1(
                goldenRootBoundA1Uri,
                nowSec = 1797422401L,
                enforceExpiry = true,
            )
        }

        // 6. Encode guards: exp_sec=0, open TTL > 24h, max_uses=0, invalid quota_mb, operator without issue_pass
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(domainRootSeedHex),
                issuedAtSec = 1797336000L,
                expSec = 0L,
                bootstrapNodes = goldenRelays.take(1),
            )
        }
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(domainRootSeedHex),
                issuedAtSec = 1797336000L,
                expSec = 1797336000L + 90_000L,
                boundUid = null,
                bootstrapNodes = goldenRelays.take(1),
            )
        }
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(domainRootSeedHex),
                issuedAtSec = 1797336000L,
                expSec = 1797339600L,
                maxUses = 0,
                bootstrapNodes = goldenRelays.take(1),
            )
        }
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(domainRootSeedHex),
                issuedAtSec = 1797336000L,
                expSec = 1797339600L,
                quotaMb = 16L,
                bootstrapNodes = goldenRelays.take(1),
            )
        }
        val revokeOnlyOp = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegateePkHex = operatorDevicePkHex,
            permissions = listOf("revoke_pass"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )
        assertThrowsCode("DELEGATION_PERMISSION_DENIED") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(operatorDeviceSeedHex),
                operatorCert = revokeOnlyOp,
                issuedAtSec = 1797336100L,
                expSec = 1797339700L,
                bootstrapNodes = goldenRelays.take(1),
            )
        }
    }

    @Test
    fun matchesDomainTopologyTieBreakerTenantGrantAndKickNoticeVectors() {
        val topoUnsigned = JSONObject()
            .put("display_name", "Demo Logical Array")
            .put("epoch", 1)
            .put("updated_at_ms", 1797336000000L)
            .put("expires_at_ms", 1799928000000L)
            .put("default_routing_policy", "home_first_failover")
            .put("default_tenant_quota_bytes", 268435456L)
            .put("guest_pool_quota_bytes", 536870912L)
            .put(
                "nodes",
                JSONArray().put(
                    JSONObject()
                        .put("node_id", "node-sh-1")
                        .put(
                            "endpoints",
                            JSONArray().put(
                                JSONObject()
                                    .put("host", "198.51.100.10")
                                    .put("port", 443)
                                    .put("servername", "catrelay-v1.internal")
                                    .put("high_bandwidth", true)
                            )
                        )
                        .put("cert_sha256", "a".repeat(64))
                        .put("node_ed25519_pk", nodeEd25519PkHex)
                        .put("prev_node_ed25519_pk", JSONObject.NULL)
                        .put("state", "ACTIVE")
                        .put("priority", 120)
                )
            )
            .put("compromised_node_pks", JSONArray())
            .put("revoked_passes", JSONArray())
            .put("revoked_tenants", JSONArray())
            .put("revoked_delegations", JSONArray())
            .put("local_blocked_uids", JSONArray())
            .put("federation_links", JSONArray())

        val signedTopo = LogicalArrayCodec.signDomainTopology(hex(domainRootSeedHex), topoUnsigned)
        val expectedTopoSig =
            "0a98fc2af6f32de7c333e6456cebeb0609f6769bc121ea7c09e045f88dd668ff" +
                "60a00f76ca879b81d463d5f0d4c7e5212eab522a7e87b0a1b2bf67b887c56706"
        assertEquals(expectedTopoSig, signedTopo.getString("root_sig_hex"))
        assertTrue(LogicalArrayCodec.verifyDomainTopology(signedTopo, domainRootPkHex))
        assertFalse(LogicalArrayCodec.verifyDomainTopology(signedTopo, "00".repeat(32)))
        assertFalse(
            LogicalArrayCodec.verifyDomainTopology(
                JSONObject(signedTopo.toString()).put("display_name", "Tampered"),
                domainRootPkHex,
            )
        )

        // Tie-Breaker ordering: epoch -> updated_at_ms -> canonical SHA-256 lex order
        val sameEpochNewer = LogicalArrayCodec.signDomainTopology(
            hex(domainRootSeedHex),
            JSONObject(signedTopo.toString()).put("updated_at_ms", 1797336000500L),
        )
        assertEquals(1, LogicalArrayCodec.compareDomainTopologyVersion(sameEpochNewer, signedTopo))
        assertEquals(-1, LogicalArrayCodec.compareDomainTopologyVersion(signedTopo, sameEpochNewer))
        assertEquals(0, LogicalArrayCodec.compareDomainTopologyVersion(signedTopo, signedTopo))
        val altSameTime = LogicalArrayCodec.signDomainTopology(
            hex(domainRootSeedHex),
            JSONObject(signedTopo.toString()).put("display_name", "Demo Logical Array B"),
        )
        val tieCmp = LogicalArrayCodec.compareDomainTopologyVersion(altSameTime, signedTopo)
        assertTrue(tieCmp == 1 || tieCmp == -1)
        assertEquals(-tieCmp, LogicalArrayCodec.compareDomainTopologyVersion(signedTopo, altSameTime))

        // Trusted node key extraction excludes compromised_node_pks
        assertEquals(setOf(nodeEd25519PkHex), LogicalArrayCodec.extractTrustedNodePksFromTopology(signedTopo))
        val compromisedTopo = JSONObject(signedTopo.toString())
            .put("compromised_node_pks", JSONArray().put(nodeEd25519PkHex))
        assertTrue(LogicalArrayCodec.extractTrustedNodePksFromTopology(compromisedTopo).isEmpty())

        // TenantGrantCert golden vector
        val grantUnsigned = JSONObject()
            .put("grant_id", "tg_0102030405060708090a0b0c")
            .put("domain_id", expectedDomainId)
            .put("domain_root_pk", domainRootPkHex)
            .put("uid", tenantUid)
            .put("pass_id", "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8")
            .put("scope", "full_tenant")
            .put("allow_remote_relay", false)
            .put("quota_bytes", 268435456L)
            .put("rejoin_epoch", 0)
            .put("issued_at_ms", 1797336050000L)
            .put("exp_ms", 1797940850000L)
            .put("issuer_node_id", "node-sh-1")
        val signedGrant = LogicalArrayCodec.signTenantGrantCert(hex(nodeEd25519SeedHex), grantUnsigned)
        assertEquals(
            "6ee88e36cac59f3d5799215970dacfb50912bc5c13587af9531c0eae4626b6f4" +
                "9df3348f4c09bd4d307ed765a96ae0968b0149bd57b2c01868e6b3685bd67d02",
            signedGrant.getString("issuer_sig_hex"),
        )
        assertTrue(
            LogicalArrayCodec.verifyTenantGrantCert(
                signedGrant,
                setOf(nodeEd25519PkHex),
                nowMs = 1797336100000L,
            )
        )
        assertFalse(
            LogicalArrayCodec.verifyTenantGrantCert(
                signedGrant,
                setOf("f".repeat(64)),
                nowMs = 1797336100000L,
            )
        )

        // TenantKickNotice golden vector (signed by domain_operator)
        val opCert = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Test Phone Operator",
            scopeNodes = listOf("*"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )
        val kickUnsigned = JSONObject()
            .put("domain_id", expectedDomainId)
            .put("target_uid", tenantUid)
            .put("rejoin_epoch", 1)
            .put("kicked_at_ms", 1797337000000L)
            .put("purge_cloud_data", true)
            .put("delegation_cert", opCert.toJson())
        val signedKick = LogicalArrayCodec.signTenantKickNotice(hex(operatorDeviceSeedHex), kickUnsigned)
        assertEquals(
            "0ef136883f762efd37fef49c691db73ee8f4fa4ed44fadaa3da750c80e70c89e" +
                "fc5248eb6196aa38df6d79a55038a0603aa3248dbfb2ca4b53096577ae00920c",
            signedKick.getString("sig_hex"),
        )
        assertTrue(LogicalArrayCodec.verifyTenantKickNotice(signedKick, domainRootPkHex))
        assertFalse(LogicalArrayCodec.verifyTenantKickNotice(signedKick, "00".repeat(32)))
        assertFalse(
            LogicalArrayCodec.verifyTenantKickNotice(
                JSONObject(signedKick.toString()).put("target_uid", "u_00000000000000000000"),
                domainRootPkHex,
            )
        )
    }

    @Test
    fun matchesTenantE2eeV3WebhookSealedAuthV3DomainControlAndPairingQrV3Vectors() {
        // 1. v3_tenant_aead + layered root key + LAN v3 auth key
        val masterSeed = hex(tenantMasterSeedHex)
        assertEquals(
            "440cec1fbaa784cc4dcd19ae6ca9007a99910f41485818f91a43529dec84d24c",
            SocialCrypto.toHex(LogicalArrayCodec.deriveTenantRootKey(masterSeed)),
        )
        assertEquals(
            "4ff4b0f48b10973dff7d7dd763d83f6eb455266def2c6c056727ad3f1b3f78b3",
            SocialCrypto.toHex(LogicalArrayCodec.deriveLanAuthKeyV3(masterSeed, tenantUid)),
        )
        val plainUtf8 = """{"op":"message","body":"Hello zero-knowledge v3 tenant!"}"""
        val enc = LogicalArrayCodec.encryptTenantEnvelopeV3(
            accountMasterSeed32 = masterSeed,
            deviceEd25519Seed32 = hex(tenantDeviceSeedHex),
            domainId = expectedDomainId,
            tenantUid = tenantUid,
            targetEntity = "P_owner",
            msgId = "msg_v3_0001",
            fromPeer = "$tenantUid:d_0102030405060708",
            originKind = "human_owner",
            compression = "none",
            createdAtMs = 1797336200000L,
            plaintextBytes = plainUtf8.toByteArray(Charsets.UTF_8),
            msgSaltHex = "77".repeat(16),
            nonceHex = "88".repeat(12),
        )
        assertEquals(
            "+BI+eUlk7EaLi1jQSnl/Or/RXbsszXeDVLC/ADROHFAGi/F/20E5pWj3ZNKOPZrHedRYdYRzi/TtSMaUMCOTyK565uzfQLZ//A==",
            enc.ciphertextB64,
        )
        assertEquals("a3b827737c1196ea1247705aa8729e692ee5abb477231a45e9a16a160b172da9", enc.plainSha256)
        assertEquals(
            "a8000efed23fb2619248adc60d9e26c7f01669cb754a824b111eb73da50ba4ec" +
                "2a3bb37be646cffdbb8466238f22fead27765c3bf6d9c4292bcafb1513d7600e",
            enc.senderSigHex,
        )

        val decrypted = LogicalArrayCodec.decryptTenantEnvelopeV3(
            accountMasterSeed32 = masterSeed,
            senderDeviceEd25519PkHex = tenantDevicePkHex,
            domainId = expectedDomainId,
            tenantUid = tenantUid,
            targetEntity = "P_owner",
            msgId = "msg_v3_0001",
            fromPeer = "$tenantUid:d_0102030405060708",
            originKind = "human_owner",
            compression = "none",
            createdAtMs = 1797336200000L,
            msgSaltHex = enc.msgSaltHex,
            nonceHex = enc.nonceHex,
            ciphertextB64 = enc.ciphertextB64,
            plainSha256 = enc.plainSha256,
            senderSigHex = enc.senderSigHex,
        )
        assertEquals(plainUtf8, String(decrypted, Charsets.UTF_8))

        // Pipe injection & tampered AAD / signature must fail
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.encryptTenantEnvelopeV3(
                accountMasterSeed32 = masterSeed,
                deviceEd25519Seed32 = hex(tenantDeviceSeedHex),
                domainId = expectedDomainId,
                tenantUid = tenantUid,
                targetEntity = "P_owner|evil",
                msgId = "msg_v3_0001",
                fromPeer = "$tenantUid:d_0102030405060708",
                originKind = "human_owner",
                createdAtMs = 1797336200000L,
                plaintextBytes = "x".toByteArray(Charsets.UTF_8),
            )
        }
        assertThrowsCode("SIGNATURE_INVALID") {
            LogicalArrayCodec.decryptTenantEnvelopeV3(
                accountMasterSeed32 = masterSeed,
                senderDeviceEd25519PkHex = tenantDevicePkHex,
                domainId = expectedDomainId,
                tenantUid = tenantUid,
                targetEntity = "P_owner",
                msgId = "msg_v3_0001",
                fromPeer = "$tenantUid:d_0102030405060708",
                originKind = "human_owner",
                compression = "none",
                createdAtMs = 1797336200001L, // Tampered AAD timestamp
                msgSaltHex = enc.msgSaltHex,
                nonceHex = enc.nonceHex,
                ciphertextB64 = enc.ciphertextB64,
                plainSha256 = enc.plainSha256,
                senderSigHex = enc.senderSigHex,
            )
        }
        assertThrowsCode("AEAD_AUTH_FAILED") {
            LogicalArrayCodec.decryptTenantEnvelopeV3(
                accountMasterSeed32 = masterSeed,
                senderDeviceEd25519PkHex = tenantDevicePkHex,
                domainId = expectedDomainId,
                tenantUid = tenantUid,
                targetEntity = "P_owner",
                msgId = "msg_v3_0001",
                fromPeer = "$tenantUid:d_0102030405060708",
                originKind = "human_owner",
                compression = "none",
                createdAtMs = 1797336200000L,
                msgSaltHex = enc.msgSaltHex,
                nonceHex = enc.nonceHex,
                ciphertextB64 = enc.ciphertextB64,
                plainSha256 = "0".repeat(64),
                senderSigHex = enc.senderSigHex,
            )
        }

        // 2. v3_webhook_sealed golden vector
        val whPlain = """{"event":"push","repo":"demo"}"""
        val sealed = LogicalArrayCodec.sealWebhookEnvelopeV3(
            recipientAccountX25519PkHex = tenantAccountX25519PkHex,
            domainId = expectedDomainId,
            tenantUid = tenantUid,
            targetEntity = "P_owner",
            msgId = "msg_wh_0001",
            createdAtMs = 1797336300000L,
            plaintextBytes = whPlain.toByteArray(Charsets.UTF_8),
            ephX25519SkRaw32 = hex(webhookEphX25519SkHex),
            msgSaltHex = "99".repeat(16),
            nonceHex = "ab".repeat(12),
        )
        assertEquals("219e4d800da968d2a5fcb009c784f4746c7138edb9ee4844b739e830b05cf424", sealed.ephX25519Pk)
        assertEquals("K5p/vlCwworwUJX+2IjUvt3El6Cy9qzrDWyuA2GQWoY79UKZUxupyBRmeTU3Uw==", sealed.ciphertextB64)
        assertEquals("abda79f1ea8bee11b3d4d5f9e2b74677b36d9b2cef52e597fd285ef4aa10508a", sealed.plainSha256)

        val unsealed = LogicalArrayCodec.unsealWebhookEnvelopeV3(
            recipientAccountX25519SkRaw32 = hex(tenantAccountX25519SkHex),
            domainId = expectedDomainId,
            tenantUid = tenantUid,
            targetEntity = "P_owner",
            msgId = "msg_wh_0001",
            ephX25519PkHex = sealed.ephX25519Pk,
            createdAtMs = 1797336300000L,
            msgSaltHex = sealed.msgSaltHex,
            nonceHex = sealed.nonceHex,
            ciphertextB64 = sealed.ciphertextB64,
            plainSha256 = sealed.plainSha256,
        )
        assertEquals(whPlain, String(unsealed, Charsets.UTF_8))

        // Tampered webhook AAD fails AEAD verification
        assertThrowsCode("AEAD_AUTH_FAILED") {
            LogicalArrayCodec.unsealWebhookEnvelopeV3(
                recipientAccountX25519SkRaw32 = hex(tenantAccountX25519SkHex),
                domainId = expectedDomainId,
                tenantUid = tenantUid,
                targetEntity = "P_owner",
                msgId = "msg_wh_0002",
                ephX25519PkHex = sealed.ephX25519Pk,
                createdAtMs = 1797336300000L,
                msgSaltHex = sealed.msgSaltHex,
                nonceHex = sealed.nonceHex,
                ciphertextB64 = sealed.ciphertextB64,
                plainSha256 = sealed.plainSha256,
            )
        }

        // 3. CAT-AUTH-V3 golden vector
        val authParams = AuthV3SignParams(
            challenge = "chal_0123456789abcdef",
            nodeId = "node-sh-1",
            certSha256 = "a".repeat(64),
            domainId = expectedDomainId,
            uid = tenantUid,
            deviceId = "d_0102030405060708",
            authMode = "tenant_ed25519_v3",
            passOrGrantId = "tg_0102030405060708090a0b0c",
            enrollTokenSha256 = "",
            timestampMs = 1797336400000L,
        )
        val expectedAuthPayload =
            "CAT-AUTH-V3|chal_0123456789abcdef|node-sh-1|${"a".repeat(64)}|$expectedDomainId|$tenantUid|d_0102030405060708|tenant_ed25519_v3|tg_0102030405060708090a0b0c||1797336400000"
        assertEquals(expectedAuthPayload, String(LogicalArrayCodec.buildAuthV3SignPayload(authParams), Charsets.UTF_8))
        val authSig = LogicalArrayCodec.signAuthV3(hex(tenantDeviceSeedHex), authParams)
        assertEquals(
            "06a3985fbe71a35731edd477556810ef59b855b18353a7ba944741ea2e99d8ec" +
                "7e3a7fdf4f0b07cc3157ade89bf70a031a33914c2fc218b18cce0f1c3a6e2106",
            authSig,
        )
        assertTrue(LogicalArrayCodec.verifyAuthV3(tenantDevicePkHex, authParams, authSig))
        assertFalse(LogicalArrayCodec.verifyAuthV3(tenantDevicePkHex, authParams.copy(nodeId = "node-hz-2"), authSig))

        // 4. CAT-DOMAIN-CTL-V3 golden vector
        val opCert = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Test Phone Operator",
            scopeNodes = listOf("*"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )
        val ctlParams = JSONObject()
            .put("target_uid", tenantUid)
            .put("quota_bytes", 536870912L)
            .put("allow_remote_relay", false)
        val ctlPayload = LogicalArrayCodec.buildDomainControlSignPayload(
            domainId = expectedDomainId,
            targetNodeId = "node-sh-1",
            action = "update_tenant_policy",
            nonceHex = "fe".repeat(16),
            timestampMs = 1797336500000L,
            paramsWithoutAuthSig = ctlParams,
        )
        assertEquals(
            """CAT-DOMAIN-CTL-V3|$expectedDomainId|node-sh-1|update_tenant_policy|${"fe".repeat(16)}|1797336500000|{"allow_remote_relay":false,"quota_bytes":536870912,"target_uid":"$tenantUid"}""",
            String(ctlPayload, Charsets.UTF_8),
        )
        val signedCtl = LogicalArrayCodec.signDomainControl(
            signerSeed32 = hex(operatorDeviceSeedHex),
            domainId = expectedDomainId,
            targetNodeId = "node-sh-1",
            action = "update_tenant_policy",
            timestampMs = 1797336500000L,
            params = ctlParams,
            delegationCert = opCert,
            nonceHex = "fe".repeat(16),
        )
        assertEquals(
            "49a1c5a9d25cd2ad27a4049e3d7744e31aad259e35318c766c4b6d5a533968f0" +
                "6358c00ffad5b1bae99c24f5a613e0cd2c583a6a266a36686507d96546478a02",
            signedCtl.getJSONObject("auth_sig").getString("sig_hex"),
        )
        assertTrue(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = domainRootPkHex,
                requiredPerm = "set_quota",
                nowMs = 1797336500000L,
            )
        )
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-hz-2",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = domainRootPkHex,
                requiredPerm = "set_quota",
                nowMs = 1797336500000L,
            )
        )
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.buildDomainControlSignPayload(
                domainId = expectedDomainId,
                targetNodeId = "*",
                action = "kick_tenant",
                nonceHex = "fe".repeat(16),
                timestampMs = 1797336500000L,
                paramsWithoutAuthSig = JSONObject(),
            )
        }

        // 5. Secretless pairing QR v3 (`catlink://p2#` with v:3 and no `s`)
        val expectedLanIp = listOf(192, 168, 10, 20).joinToString(".")
        val decodedP2 = LogicalArrayCodec.decodePairingQrV3(goldenPairingV3Uri)
        assertEquals(3, decodedP2.v)
        assertEquals(expectedDomainId, decodedP2.domainId)
        assertEquals(tenantUid, decodedP2.uid)
        assertEquals("ef".repeat(24), decodedP2.authToken)
        assertEquals("P_owner", decodedP2.ownerEntity)
        assertEquals("catrelay-v1.internal", decodedP2.sni)
        assertEquals("P_alice_catlink_bridge", decodedP2.bridgePeerId)
        assertEquals(1, decodedP2.lanEndpoints.size)
        assertEquals(Triple(expectedLanIp, 19843, "d".repeat(64)), decodedP2.lanEndpoints[0])
        assertEquals(1, decodedP2.cloudNodes.size)
        assertEquals(goldenRelays[0], decodedP2.cloudNodes[0])
        assertEquals(goldenPairingV3Uri, LogicalArrayCodec.encodePairingQrV3(decodedP2))

        // Pairing QR v3 with cluster_secret `s` must be rejected
        val invalidWithSecret = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"v":3,"d":"$expectedDomainId","u":"$tenantUid","t":"tok","s":"forbidden"}""".toByteArray(Charsets.UTF_8)
        )
        assertThrowsCode("PAIRING_QR_INVALID") {
            LogicalArrayCodec.decodePairingQrV3("catlink://p2#$invalidWithSecret")
        }

        // 6. HTTP status mapping completeness (Plan §4.3)
        assertEquals(400, LogicalArrayCodec.mapErrorCodeToHttpStatus("UNSUPPORTED_A1_FLAGS"))
        assertEquals(400, LogicalArrayCodec.mapErrorCodeToHttpStatus("INVALID_PERMISSION_MASK"))
        assertEquals(403, LogicalArrayCodec.mapErrorCodeToHttpStatus("ADMIN_SIGNATURE_REQUIRED"))
        assertEquals(403, LogicalArrayCodec.mapErrorCodeToHttpStatus("TENANT_PASS_PREDATES_KICK"))
        assertEquals(409, LogicalArrayCodec.mapErrorCodeToHttpStatus("EPOCH_CONFLICT"))
        assertEquals(410, LogicalArrayCodec.mapErrorCodeToHttpStatus("PASS_EXPIRED"))
        assertEquals(503, LogicalArrayCodec.mapErrorCodeToHttpStatus("DOMAIN_CAS_AUTHORITY_UNAVAILABLE"))
    }

    @Test
    fun rejectsSelfSignedGrantWithoutTopologyAnchorAndValidatesGrantBoundaries() {
        val baseGrant = JSONObject()
            .put("grant_id", "tg_0102030405060708090a0b0c")
            .put("domain_id", expectedDomainId)
            .put("domain_root_pk", domainRootPkHex)
            .put("uid", tenantUid)
            .put("pass_id", "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8")
            .put("scope", "full_tenant")
            .put("allow_remote_relay", false)
            .put("quota_bytes", 268435456L)
            .put("rejoin_epoch", 0)
            .put("issued_at_ms", 1797336050000L)
            .put("exp_ms", 1797940850000L)
            .put("issuer_node_id", "node-sh-1")
        val signedGrant = LogicalArrayCodec.signTenantGrantCert(hex(nodeEd25519SeedHex), baseGrant)

        // Missing or empty topology trust anchor must ALWAYS be rejected
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(signedGrant, null, nowMs = 1797336100000L))
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(signedGrant, emptySet(), nowMs = 1797336100000L))

        // Compromised issuer node must be rejected even if present in allowedNodePks
        assertFalse(
            LogicalArrayCodec.verifyTenantGrantCert(
                signedGrant,
                setOf(nodeEd25519PkHex),
                nowMs = 1797336100000L,
                compromisedNodePks = setOf(nodeEd25519PkHex),
            )
        )

        // Expired grant must be rejected
        assertFalse(
            LogicalArrayCodec.verifyTenantGrantCert(
                signedGrant,
                setOf(nodeEd25519PkHex),
                nowMs = 1797940850000L,
            )
        )

        // Mismatched domain_id, invalid grant_id, invalid uid, invalid scope must be rejected
        val badDomainGrant = LogicalArrayCodec.signTenantGrantCert(
            hex(nodeEd25519SeedHex),
            JSONObject(baseGrant.toString()).put("domain_id", "dom_deadbeef00112233"),
        )
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(badDomainGrant, setOf(nodeEd25519PkHex), nowMs = 1797336100000L))

        val badGrantId = LogicalArrayCodec.signTenantGrantCert(
            hex(nodeEd25519SeedHex),
            JSONObject(baseGrant.toString()).put("grant_id", "bad_grant"),
        )
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(badGrantId, setOf(nodeEd25519PkHex), nowMs = 1797336100000L))

        val badUid = LogicalArrayCodec.signTenantGrantCert(
            hex(nodeEd25519SeedHex),
            JSONObject(baseGrant.toString()).put("uid", "not_a_uid"),
        )
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(badUid, setOf(nodeEd25519PkHex), nowMs = 1797336100000L))

        val badScope = LogicalArrayCodec.signTenantGrantCert(
            hex(nodeEd25519SeedHex),
            JSONObject(baseGrant.toString()).put("scope", "super_admin"),
        )
        assertFalse(LogicalArrayCodec.verifyTenantGrantCert(badScope, setOf(nodeEd25519PkHex), nowMs = 1797336100000L))
    }

    @Test
    fun enforcesDelegationPermissionsOrderCompact116BoundsPipeAndPassWindow() {
        val validCert = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Phone Ops",
            scopeNodes = listOf("*"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )

        // 1. Unsorted permissions & empty permissions rejected in verifyDelegationCert
        val unsortedCert = validCert.copy(permissions = listOf("set_quota", "issue_pass", "kick_tenant", "revoke_pass"))
        assertFalse(LogicalArrayCodec.verifyDelegationCert(unsortedCert, domainRootPkHex, nowSec = 1797336100L).ok)

        val emptyPermsCert = validCert.copy(permissions = emptyList(), permMask = 0)
        assertFalse(LogicalArrayCodec.verifyDelegationCert(emptyPermsCert, domainRootPkHex, nowSec = 1797336100L).ok)
        assertNull(AdminDelegationCert.fromJson(validCert.toJson().put("permissions", JSONArray())))

        // 2. decodeOperatorCompact116 rejects issuedAtSec == 0 or expSec <= issuedAtSec
        val compact = LogicalArrayCodec.encodeOperatorCompact116(validCert)
        val zeroIssued = compact.copyOf()
        for (i in 44..47) zeroIssued[i] = 0
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.decodeOperatorCompact116(zeroIssued, domainRootPkHex)
        }
        val invertedExp = compact.copyOf()
        // Copy issued_at into exp so expSec == issuedAtSec
        System.arraycopy(invertedExp, 44, invertedExp, 48, 4)
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.decodeOperatorCompact116(invertedExp, domainRootPkHex)
        }

        // 3. encodeRelaysBinV3 rejects pipe / NUL injection in nodeId, host, sni
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.encodeRelaysBinV3(
                listOf(goldenRelays[0].copy(nodeId = "node|evil"))
            )
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.encodeRelaysBinV3(
                listOf(goldenRelays[0].copy(host = "198.51.100.10|x"))
            )
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.encodeRelaysBinV3(
                listOf(goldenRelays[0].copy(sni = "catrelay|bad"))
            )
        }

        // 4. encodeArrayAccessPassA1 enforces issuedAtSec in operatorCert validity window
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(operatorDeviceSeedHex),
                operatorCert = validCert,
                issuedAtSec = validCert.issuedAtSec - 1L,
                expSec = validCert.issuedAtSec + 3600L,
                bootstrapNodes = goldenRelays,
            )
        }
        assertThrowsCode("A1_INVALID") {
            LogicalArrayCodec.encodeArrayAccessPassA1(
                signerSeed32 = hex(operatorDeviceSeedHex),
                operatorCert = validCert,
                issuedAtSec = validCert.expSec + 1L,
                expSec = validCert.expSec + 3600L,
                bootstrapNodes = goldenRelays,
            )
        }
    }

    @Test
    fun enforcesKickNoticeRevocationAndDomainControlReplayTrustAnchor() {
        val opCert = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Phone Ops",
            scopeNodes = listOf("node-sh-1"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )
        val signedKick = LogicalArrayCodec.signTenantKickNotice(
            hex(operatorDeviceSeedHex),
            JSONObject()
                .put("domain_id", expectedDomainId)
                .put("target_uid", tenantUid)
                .put("rejoin_epoch", 1)
                .put("kicked_at_ms", 1797337000000L)
                .put("purge_cloud_data", true)
                .put("delegation_cert", opCert.toJson()),
        )
        assertTrue(LogicalArrayCodec.verifyTenantKickNotice(signedKick, domainRootPkHex, nowSec = 1797337100L))
        // Revoked delegation must fail
        assertFalse(
            LogicalArrayCodec.verifyTenantKickNotice(
                signedKick,
                domainRootPkHex,
                revokedDelegations = setOf("dlg_0102030405060708"),
                nowSec = 1797337100L,
            )
        )
        // Expired delegation at nowSec must fail
        assertFalse(
            LogicalArrayCodec.verifyTenantKickNotice(
                signedKick,
                domainRootPkHex,
                nowSec = opCert.expSec + 10L,
            )
        )
        // kicked_at_ms outside operatorCert validity window must fail
        val outOfWindowKick = LogicalArrayCodec.signTenantKickNotice(
            hex(operatorDeviceSeedHex),
            JSONObject()
                .put("domain_id", expectedDomainId)
                .put("target_uid", tenantUid)
                .put("rejoin_epoch", 1)
                .put("kicked_at_ms", (opCert.issuedAtSec - 100L) * 1000L)
                .put("purge_cloud_data", true)
                .put("delegation_cert", opCert.toJson()),
        )
        assertFalse(LogicalArrayCodec.verifyTenantKickNotice(outOfWindowKick, domainRootPkHex, nowSec = 1797337100L))

        // verifyDomainControl: replay timestamp > 60s, missing trust anchor, revoked delegation, missing perm, wrong node
        val signedCtl = LogicalArrayCodec.signDomainControl(
            signerSeed32 = hex(operatorDeviceSeedHex),
            domainId = expectedDomainId,
            targetNodeId = "node-sh-1",
            action = "update_tenant_policy",
            timestampMs = 1797336500000L,
            params = JSONObject().put("target_uid", tenantUid).put("quota_bytes", 536870912L),
            delegationCert = opCert,
            nonceHex = "ab".repeat(16),
        )
        // Missing trust anchor must be rejected
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                nowMs = 1797336500000L,
            )
        )
        // Timestamp skew > 60s must be rejected
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = domainRootPkHex,
                requiredPerm = "set_quota",
                nowMs = 1797336561000L,
            )
        )
        // Revoked delegation must be rejected
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = domainRootPkHex,
                requiredPerm = "set_quota",
                revokedDelegations = setOf("dlg_0102030405060708"),
                nowMs = 1797336500000L,
            )
        )
        // Missing required permission must be rejected
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = domainRootPkHex,
                requiredPerm = "manage_delegations",
                nowMs = 1797336500000L,
            )
        )
        // Wrong domain root anchor must be rejected
        assertFalse(
            LogicalArrayCodec.verifyDomainControl(
                expectedDomainId,
                "node-sh-1",
                "update_tenant_policy",
                signedCtl,
                expectedDomainRootPkHex = "00".repeat(32),
                requiredPerm = "set_quota",
                nowMs = 1797336500000L,
            )
        )
    }

    @Test
    fun enforcesStrictJcsLiteJsonParserRejectingDuplicatesFloatsNonAsciiAndDeepNesting() {
        val ok = LogicalArrayCodec.parseStrictJsonObject("""{"a":1,"b":[true,null,"ok"]}""")
        assertEquals(1, ok.getInt("a"))
        assertEquals("ok", ok.getJSONArray("b").getString(2))

        // Duplicate keys
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.parseStrictJsonObject("""{"a":1,"a":2}""")
        }
        // Float / exponent numbers
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.parseStrictJsonObject("""{"a":1.5}""")
        }
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.parseStrictJsonObject("""{"a":1e5}""")
        }
        // Non-ASCII object key
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.parseStrictJsonObject("""{"键":1}""")
        }
        // Excessive nesting depth (> 8)
        val deep = "{\"a\":".repeat(10) + "1" + "}".repeat(10)
        assertThrowsCode("DOMAIN_FIELD_INVALID") {
            LogicalArrayCodec.parseStrictJsonObject(deep)
        }
    }

    @Test
    fun projectsAdminOverviewTenantsRevocationDeadlockAndAntiResurrection() {
        val opCert = LogicalArrayCodec.signDelegationCert(
            domainRootSeed32 = hex(domainRootSeedHex),
            delegationId = "dlg_0102030405060708",
            delegateePkHex = operatorDevicePkHex,
            kind = "domain_operator",
            label = "Phone Ops",
            scopeNodes = listOf("*"),
            permissions = listOf("issue_pass", "kick_tenant", "revoke_pass", "set_quota"),
            issuedAtSec = 1797336000L,
            expSec = 1828872000L,
        )

        // 1. Admin tenants nested { tenant, quota_usage } + flat compatibility projection
        val remoteTenants = JSONObject().put(
            "tenants",
            JSONArray()
                .put(
                    JSONObject()
                        .put(
                            "tenant",
                            JSONObject()
                                .put("uid", tenantUid)
                                .put("scope", "full_tenant")
                                .put("allow_remote_relay", true)
                                .put("quota_bytes", 536870912L)
                                .put("rejoin_epoch", 2)
                                .put("status", "active")
                                .put("joined_at_ms", 1797336000000L)
                                .put("updated_at_ms", 1797336500000L),
                        )
                        .put(
                            "quota_usage",
                            JSONObject()
                                .put("quota_bytes", 536870912L)
                                .put("msg_bytes", 1024L)
                                .put("bundle_bytes", 4096L)
                                .put("total_bytes", 5120L),
                        )
                        .put("online_devices", 2)
                )
        )
        val projectedTenants = LogicalArrayManager.projectAdminTenants(remoteTenants).getJSONArray("tenants")
        assertEquals(1, projectedTenants.length())
        val firstTenant = projectedTenants.getJSONObject(0)
        assertEquals(tenantUid, firstTenant.getString("uid"))
        assertEquals("full_tenant", firstTenant.getString("scope"))
        assertTrue(firstTenant.getBoolean("allow_remote_relay"))
        assertEquals(536870912L, firstTenant.getLong("quota_bytes"))
        assertEquals(5120L, firstTenant.getLong("used_bytes"))
        assertEquals(1024L, firstTenant.getLong("msg_bytes"))
        assertEquals(4096L, firstTenant.getLong("bundle_bytes"))
        assertEquals(2, firstTenant.getInt("online_devices"))
        assertEquals(2L, firstTenant.getLong("rejoin_epoch"))

        // 2. Admin overview extracts nested stats.* into UI overview fields
        val remoteOverview = JSONObject()
            .put(
                "stats",
                JSONObject()
                    .put("tenants", 7)
                    .put("passes", 3)
                    .put("guest_pool_used_bytes", 123456L)
                    .put("guest_pool_quota_bytes", 987654321L),
            )
        val projectedOverview = LogicalArrayManager.projectAdminOverview(
            remote = remoteOverview,
            topo = null,
            opCert = opCert,
            fallbackNodes = JSONArray(),
        )
        assertEquals(7, projectedOverview.getInt("active_tenants_count"))
        assertEquals(3, projectedOverview.getInt("active_passes_count"))
        assertEquals(123456L, projectedOverview.getLong("guest_pool_used_bytes"))
        assertEquals(987654321L, projectedOverview.getLong("guest_pool_quota_bytes"))

        // 3. Topology revocation check breaks revocation deadlock
        val topoWithRevocation = JSONObject()
            .put("domain_id", expectedDomainId)
            .put("revoked_delegations", JSONArray().put("dlg_0102030405060708"))
            .put("revoked_passes", JSONArray().put("ap_0102030405060708090a0b0c0d0e0f10"))
        assertTrue(LogicalArrayManager.shouldRevokeStoredDelegation("dlg_0102030405060708", topoWithRevocation))
        assertFalse(LogicalArrayManager.shouldRevokeStoredDelegation("dlg_ffffffffffffffff", topoWithRevocation))
        assertFalse(LogicalArrayManager.shouldRevokeStoredDelegation(null, topoWithRevocation))

        // 4. Local anti-resurrection blocks revoked pass, revoked operator delegation, and pass predating kick
        val encodedPass = LogicalArrayCodec.encodeArrayAccessPassA1(
            signerSeed32 = hex(operatorDeviceSeedHex),
            operatorCert = opCert,
            passIdRaw16 = hex("0102030405060708090a0b0c0d0e0f10"),
            issuedAtSec = 1797336100L,
            expSec = 1797422500L,
            bootstrapNodes = goldenRelays,
        )
        val decodedPass = LogicalArrayCodec.decodeArrayAccessPassA1(encodedPass.uri)

        assertEquals(
            "PASS_REVOKED",
            LogicalArrayManager.checkLocalPassRevocationAndKick(decodedPass, topoWithRevocation, 0L)?.first,
        )
        val topoRevokedDelegOnly = JSONObject()
            .put("domain_id", expectedDomainId)
            .put("revoked_delegations", JSONArray().put("dlg_0102030405060708"))
        assertEquals(
            "DELEGATION_REVOKED",
            LogicalArrayManager.checkLocalPassRevocationAndKick(decodedPass, topoRevokedDelegOnly, 0L)?.first,
        )
        // Pass issued at or before kicked_at_ms must be blocked even without topology list
        assertEquals(
            "TENANT_PASS_PREDATES_KICK",
            LogicalArrayManager.checkLocalPassRevocationAndKick(decodedPass, null, 1797336100000L)?.first,
        )
        // Pass issued strictly after kicked_at_ms passes local check
        assertNull(
            LogicalArrayManager.checkLocalPassRevocationAndKick(decodedPass, null, 1797336099000L)
        )
    }

    @Test
    fun enforcesRevokedDeviceHistoryPolicyIn5gTransport() {
        val revokedAt = 1_800_000_000_000L
        // Non-revoked device gets full access
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.ALLOW_FULL,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(null, revokedAt, "human_owner", "catlink_read_sync"),
        )
        // Historical non-control message strictly before (revoked_at_ms - 60_000ms) is read-only allowed
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.ALLOW_READONLY_HISTORY,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = revokedAt,
                createdAtMs = revokedAt - 60_001L,
                originKind = "human_owner",
                op = "message",
            ),
        )
        // Historical control op or system_control from revoked device MUST be dropped
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.DROP,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = revokedAt,
                createdAtMs = revokedAt - 120_000L,
                originKind = "human_owner",
                op = "catlink_rpc_reply",
            ),
        )
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.DROP,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = revokedAt,
                createdAtMs = revokedAt - 120_000L,
                originKind = "system_control",
                op = "message",
            ),
        )
        // Message inside 60s skew window or after revocation MUST be dropped
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.DROP,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = revokedAt,
                createdAtMs = revokedAt - 60_000L,
                originKind = "human_owner",
                op = "message",
            ),
        )
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.DROP,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = revokedAt,
                createdAtMs = revokedAt + 5_000L,
                originKind = "human_owner",
                op = "message",
            ),
        )
        // Unknown revocation timestamp (0L) fails closed
        assertEquals(
            CloudRelay5gTransport.RevokedEnvelopeDecision.DROP,
            CloudRelay5gTransport.evaluateRevokedDeviceEnvelope(
                revokedAtMs = 0L,
                createdAtMs = 1_700_000_000_000L,
                originKind = "human_owner",
                op = "message",
            ),
        )
    }

    @Test
    fun selectPreferredEndpointJsonDeterministicallyPrefers443Over80AcrossBothTopologies() {
        val publicOrder = JSONArray()
            .put(JSONObject().put("host", "198.51.100.10").put("port", 80))
            .put(JSONObject().put("host", "198.51.100.10").put("port", 443).put("servername", "catrelay-v1.internal"))
        val domainOrder = JSONArray()
            .put(JSONObject().put("host", "198.51.100.10").put("port", 443).put("servername", "catrelay-v1.internal"))
            .put(JSONObject().put("host", "198.51.100.10").put("port", 80))

        val pickedPublic = LogicalArrayCodec.selectPreferredEndpointJson(publicOrder)
        val pickedDomain = LogicalArrayCodec.selectPreferredEndpointJson(domainOrder)
        assertNotNull(pickedPublic)
        assertNotNull(pickedDomain)
        assertEquals(443, pickedPublic!!.getInt("port"))
        assertEquals(443, pickedDomain!!.getInt("port"))
        assertEquals(pickedPublic.getString("host"), pickedDomain.getString("host"))

        // Fallback to non-80 custom port or 80 when 443 is absent
        val only80 = JSONArray().put(JSONObject().put("host", "198.51.100.11").put("port", 80))
        assertEquals(80, LogicalArrayCodec.selectPreferredEndpointJson(only80)!!.getInt("port"))
    }
}
