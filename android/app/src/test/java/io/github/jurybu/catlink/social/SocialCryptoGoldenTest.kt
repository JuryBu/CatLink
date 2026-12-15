package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.CatLinkRelayCrypto
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64

/**
 * Bit-for-bit interoperability verification for CatLink v2.0.0 / v0.7.0 social cryptography
 * against frozen golden vectors (`tests/fixtures/catlink-v2-golden-vectors.json`,
 * schema: `catlink-relay-v2-golden-v1`).
 */
class SocialCryptoGoldenTest {

    private fun loadGoldenVectors(): JSONObject {
        val candidates = ArrayList<File>()
        val cwd = File(System.getProperty("user.dir") ?: ".").canonicalFile
        var dir: File? = cwd
        repeat(6) {
            if (dir != null) {
                candidates.add(File(dir, "tests/fixtures/catlink-v2-golden-vectors.json"))
                dir = dir?.parentFile
            }
        }
        candidates.add(File("tests/fixtures/catlink-v2-golden-vectors.json"))
        candidates.add(File("../tests/fixtures/catlink-v2-golden-vectors.json"))
        candidates.add(File("../../tests/fixtures/catlink-v2-golden-vectors.json"))
        candidates.add(File("../../../tests/fixtures/catlink-v2-golden-vectors.json"))

        val found = candidates.firstOrNull { it.isFile && it.canRead() }
            ?: throw AssertionError("Unable to locate tests/fixtures/catlink-v2-golden-vectors.json from user.dir=${cwd.path}")
        return JSONObject(found.readText(Charsets.UTF_8))
    }

    private fun parseRelayList(arr: JSONArray): List<SocialRelayEndpoint> {
        val out = ArrayList<SocialRelayEndpoint>(arr.length())
        for (i in 0 until arr.length()) {
            val item = SocialRelayEndpoint.fromJson(arr.getJSONObject(i))
            assertNotNull("relay[$i] must parse cleanly", item)
            out.add(item!!)
        }
        return out
    }

    private fun assertRelaysEqual(expected: List<SocialRelayEndpoint>, actual: List<SocialRelayEndpoint>) {
        assertEquals(expected.size, actual.size)
        for (i in expected.indices) {
            assertEquals("relay[$i].nodeId", expected[i].nodeId, actual[i].nodeId)
            assertEquals("relay[$i].host", expected[i].host, actual[i].host)
            assertEquals("relay[$i].port", expected[i].port, actual[i].port)
            assertEquals("relay[$i].certSha256", expected[i].certSha256, actual[i].certSha256)
            assertEquals("relay[$i].sni", expected[i].sni, actual[i].sni)
        }
    }

    private fun assertThrowsSecurity(block: () -> Unit) {
        try {
            block()
            fail("Expected SecurityException")
        } catch (_: SecurityException) {
            // expected
        }
    }

    private fun assertThrowsIllegalArg(block: () -> Unit) {
        try {
            block()
            fail("Expected IllegalArgumentException")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun matchesWirePrefaceAlphabetAndAccountIdentityDerivationVectors() {
        val gv = loadGoldenVectors()
        assertEquals("catlink-relay-v2-golden-v1", gv.getString("schema"))
        assertEquals(gv.getString("wire_preface_v2_hex"), SocialCrypto.toHex(SocialCrypto.WIRE_PREFACE_V2))
        assertEquals(gv.getString("crockford_alphabet"), SocialCrypto.CROCKFORD_ALPHABET)

        for (key in listOf("account_owner", "account_friend")) {
            val vec = gv.getJSONObject(key)
            val seed = SocialCrypto.fromHexExact(vec.getString("master_seed_hex"), 32, "$key.master_seed")
            val id = SocialCrypto.deriveAccountIdentity(seed)

            assertEquals("$key.recovery_code", vec.getString("expected_recovery_code"), id.recoveryCode)
            assertEquals("$key.uid", vec.getString("expected_uid"), id.uid)
            assertEquals("$key.safety_code", vec.getString("expected_safety_code"), id.safetyCode)
            assertEquals("$key.ed25519_seed", vec.getString("expected_ed25519_seed_hex"), SocialCrypto.toHex(id.ed25519Seed))
            assertEquals("$key.ed25519_pk", vec.getString("expected_ed25519_pk_hex"), id.ed25519PkHex)
            assertEquals("$key.x25519_sk", vec.getString("expected_x25519_sk_hex"), SocialCrypto.toHex(id.x25519Sk))
            assertEquals("$key.x25519_pk", vec.getString("expected_x25519_pk_hex"), id.x25519PkHex)
            assertEquals("$key.account_sync_key", vec.getString("expected_account_sync_key_hex"), SocialCrypto.toHex(id.accountSyncKey))
            assertEquals("$key.local_store_key", vec.getString("expected_local_store_key_hex"), SocialCrypto.toHex(id.localStoreKey))

            // Recovery code roundtrip (canonical, whitespace + lowercase + Crockford I/L/O tolerance)
            assertArrayEquals(seed, SocialCrypto.decodeRecoveryCode(id.recoveryCode))
            val tolerantVariant = id.recoveryCode
                .lowercase()
                .replace("-", " ")
                .replace('0', 'o')
                .replace('1', 'l')
            assertArrayEquals(seed, SocialCrypto.decodeRecoveryCode(tolerantVariant))

            // Tampered checksum must fail with SecurityException
            val lastChar = id.recoveryCode.last()
            val badLast = if (lastChar == '0') '1' else '0'
            val tampered = id.recoveryCode.dropLast(1) + badLast
            assertThrowsSecurity {
                SocialCrypto.decodeRecoveryCode(tampered)
            }
        }

        // Cluster authority keys
        val clusterVec = gv.getJSONObject("cluster_authority")
        val authority = SocialCrypto.deriveClusterAuthorityKeys(clusterVec.getString("cluster_secret"))
        assertEquals(clusterVec.getString("expected_topology_ed25519_pk_hex"), authority.topologyEdPkHex)
        assertEquals(clusterVec.getString("expected_issuer_ed25519_pk_hex"), authority.issuerEdPkHex)
    }

    @Test
    fun matchesDeviceCertRevocationAndAuthV2Vectors() {
        val gv = loadGoldenVectors()
        val owner = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_owner").getString("master_seed_hex"), 32, "owner_seed")
        )
        val deviceSeed = SocialCrypto.fromHexExact(gv.getString("device_ed25519_seed_hex"), 32, "device_seed")
        val devicePkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(deviceSeed))

        // 1. DeviceCert
        val certVec = gv.getJSONObject("device_cert")
        assertEquals(certVec.getString("device_ed25519_pk"), devicePkHex)
        val signedCert = SocialCrypto.signDeviceCert(
            accountIdentity = owner,
            deviceId = certVec.getString("device_id"),
            deviceEd25519PkHex = devicePkHex,
            label = certVec.getString("label"),
            platform = certVec.getString("platform"),
            issuedAtMs = certVec.getLong("issued_at_ms"),
        )
        assertEquals(certVec.getInt("v"), signedCert.v)
        assertEquals(certVec.getString("uid"), signedCert.uid)
        assertEquals(certVec.getString("account_ed25519_pk"), signedCert.accountEd25519Pk)
        assertEquals(certVec.getString("account_x25519_pk"), signedCert.accountX25519Pk)
        assertEquals(certVec.getString("sig_hex"), signedCert.sigHex)
        assertTrue(SocialCrypto.verifyDeviceCert(signedCert))
        assertTrue(SocialCrypto.verifyDeviceCertJson(certVec))
        assertFalse(SocialCrypto.verifyDeviceCert(signedCert.copy(label = "Tampered-Phone")))

        // 2. DeviceRevocationNotice
        val revVec = gv.getJSONObject("device_revocation")
        val revNotice = SocialCrypto.signDeviceRevocationNotice(
            accountIdentity = owner,
            deviceId = revVec.getString("device_id"),
            revokedAtMs = revVec.getLong("revoked_at_ms"),
        )
        assertEquals(revVec.getInt("v"), revNotice.v)
        assertEquals(revVec.getString("uid"), revNotice.uid)
        assertEquals(revVec.getString("owner_sig_hex"), revNotice.ownerSigHex)
        assertTrue(SocialCrypto.verifyDeviceRevocationNotice(revNotice, owner.ed25519PkHex))
        assertFalse(SocialCrypto.verifyDeviceRevocationNotice(revNotice.copy(revokedAtMs = revNotice.revokedAtMs + 1L), owner.ed25519PkHex))
        val friend = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_friend").getString("master_seed_hex"), 32, "friend_seed")
        )
        assertFalse(SocialCrypto.verifyDeviceRevocationNotice(revNotice, friend.ed25519PkHex))

        // 3. Handshake auth_v2 (CLUSTER HMAC + USER Ed25519)
        val authVec = gv.getJSONObject("auth_v2")
        val clusterSecret = gv.getJSONObject("cluster_authority").getString("cluster_secret")
        val actualClusterHmac = SocialCrypto.computeAuthV2ClusterHmac(
            clusterSecret = clusterSecret,
            challenge = authVec.getString("challenge"),
            peerId = authVec.getString("peer_id"),
            machineId = authVec.getString("machine_id"),
            role = authVec.getString("role"),
            timestampMs = authVec.getLong("timestamp_ms"),
        )
        assertEquals(authVec.getString("expected_cluster_hmac_hex"), actualClusterHmac)

        val actualDeviceSig = SocialCrypto.signAuthV2User(
            deviceEd25519Seed = deviceSeed,
            challenge = authVec.getString("challenge"),
            uid = owner.uid,
            deviceId = certVec.getString("device_id"),
            timestampMs = authVec.getLong("timestamp_ms"),
        )
        assertEquals(authVec.getString("expected_device_sig_hex"), actualDeviceSig)
        assertTrue(
            SocialCrypto.verifyAuthV2User(
                deviceEd25519PkHex = devicePkHex,
                challenge = authVec.getString("challenge"),
                uid = owner.uid,
                deviceId = certVec.getString("device_id"),
                timestampMs = authVec.getLong("timestamp_ms"),
                sigHex = actualDeviceSig,
            )
        )
        assertFalse(
            SocialCrypto.verifyAuthV2User(
                deviceEd25519PkHex = devicePkHex,
                challenge = "ffffffffffffffffffffffffffffffff",
                uid = owner.uid,
                deviceId = certVec.getString("device_id"),
                timestampMs = authVec.getLong("timestamp_ms"),
                sigHex = actualDeviceSig,
            )
        )
    }

    @Test
    fun matchesDmE2eeV2AndAccountSyncV2AndKeyWrapV2Vectors() {
        val gv = loadGoldenVectors()
        val owner = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_owner").getString("master_seed_hex"), 32, "owner_seed")
        )
        val friend = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_friend").getString("master_seed_hex"), 32, "friend_seed")
        )
        val deviceSeed = SocialCrypto.fromHexExact(gv.getString("device_ed25519_seed_hex"), 32, "device_seed")
        val devicePkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(deviceSeed))

        // 1. dm_e2ee_v2
        val dmVec = gv.getJSONObject("dm_e2ee_v2")
        val dmExpEnv = dmVec.getJSONObject("expected_envelope")
        assertEquals(dmVec.getString("expected_dm_id"), SocialCrypto.canonicalDmId(owner.uid, friend.uid))
        assertEquals(dmVec.getString("expected_dm_id"), SocialCrypto.canonicalDmId(friend.uid, owner.uid))

        val dmRootOwner = SocialCrypto.deriveDmRootKey(
            selfX25519Sk = owner.x25519Sk,
            peerX25519Pk = friend.x25519Pk,
            selfUid = owner.uid,
            peerUid = friend.uid,
            selfX25519Pk = owner.x25519Pk,
        )
        val dmRootFriend = SocialCrypto.deriveDmRootKey(
            selfX25519Sk = friend.x25519Sk,
            peerX25519Pk = owner.x25519Pk,
            selfUid = friend.uid,
            peerUid = owner.uid,
            selfX25519Pk = friend.x25519Pk,
        )
        assertEquals(dmVec.getString("expected_dm_root_key_hex"), SocialCrypto.toHex(dmRootOwner))
        assertArrayEquals(dmRootOwner, dmRootFriend)
        assertEquals(dmVec.getString("expected_key_id"), SocialCrypto.computeKeyId(dmRootOwner))

        val dmEnc = SocialCrypto.encryptSocialEnvelope(
            encScheme = SocialCrypto.SCHEME_DM_E2EE_V2,
            epochKey32 = dmRootOwner,
            keyEpoch = dmExpEnv.getLong("key_epoch"),
            msgId = dmExpEnv.getString("msg_id"),
            dedupeKey = dmExpEnv.getString("dedupe_key"),
            fromUid = dmExpEnv.getString("from_uid"),
            fromPeer = dmExpEnv.getString("from_peer"),
            fromMachine = dmExpEnv.getString("from_machine"),
            targetEntity = dmExpEnv.getString("target_entity"),
            originKind = dmExpEnv.getString("origin_kind"),
            createdAtMs = dmExpEnv.getLong("created_at_ms"),
            ttlSec = dmExpEnv.getLong("ttl_sec"),
            compression = dmExpEnv.getString("compression"),
            plainPayloadJson = dmVec.getString("plaintext_json"),
            deviceEd25519Seed = deviceSeed,
            msgSalt16 = SocialCrypto.fromHexExact(dmExpEnv.getString("msg_salt_hex"), 16, "dm_salt"),
            nonce12 = SocialCrypto.fromHexExact(dmExpEnv.getString("nonce_hex"), 12, "dm_nonce"),
        )
        assertEquals(dmVec.getString("expected_msg_key_hex"), SocialCrypto.toHex(dmEnc.msgKey))
        assertEquals(dmVec.getString("expected_aad_utf8"), String(dmEnc.aad, Charsets.UTF_8))
        assertEquals(dmVec.getString("expected_sig_digest_hex"), SocialCrypto.toHex(dmEnc.sigDigest))
        assertEquals(dmExpEnv.getString("key_id"), dmEnc.envelope.getString("key_id"))
        assertEquals(dmExpEnv.getString("ciphertext_b64"), dmEnc.envelope.getString("ciphertext_b64"))
        assertEquals(dmExpEnv.getString("plain_sha256"), dmEnc.envelope.getString("plain_sha256"))
        assertEquals(dmExpEnv.getString("sender_sig_hex"), dmEnc.envelope.getString("sender_sig_hex"))

        val dmDecrypted = SocialCrypto.decryptSocialEnvelopeRawString(dmExpEnv, dmRootFriend, devicePkHex)
        assertEquals(dmVec.getString("plaintext_json"), dmDecrypted)

        // Tamper rejection on dm_e2ee_v2
        assertThrowsSecurity {
            SocialCrypto.decryptSocialEnvelopeRawString(dmExpEnv, dmRootFriend, friend.ed25519PkHex)
        }
        val tamperedDm = JSONObject(dmExpEnv.toString()).put("plain_sha256", "0".repeat(64))
        assertThrowsSecurity {
            SocialCrypto.decryptSocialEnvelopeRawString(tamperedDm, dmRootFriend, devicePkHex)
        }

        // 2. account_sync_v2 (R2 canonical target_entity = "u:<uid>")
        val syncVec = gv.getJSONObject("account_sync_v2")
        val syncExpEnv = syncVec.getJSONObject("expected_envelope")
        assertEquals("u:u_927ac19c65051462558f", syncExpEnv.getString("target_entity"))
        assertEquals("u:u_927ac19c65051462558f", SocialCrypto.normalizeUserMailbox(owner.uid))
        assertEquals("u:u_927ac19c65051462558f", SocialCrypto.normalizeUserMailbox("u:${owner.uid}"))
        assertEquals(syncVec.getString("expected_key_id"), SocialCrypto.computeKeyId(owner.accountSyncKey))
        val syncEnc = SocialCrypto.encryptSocialEnvelope(
            encScheme = SocialCrypto.SCHEME_ACCOUNT_SYNC_V2,
            epochKey32 = owner.accountSyncKey,
            keyEpoch = syncExpEnv.getLong("key_epoch"),
            msgId = syncExpEnv.getString("msg_id"),
            dedupeKey = syncExpEnv.getString("dedupe_key"),
            fromUid = syncExpEnv.getString("from_uid"),
            fromPeer = syncExpEnv.getString("from_peer"),
            fromMachine = syncExpEnv.getString("from_machine"),
            targetEntity = syncExpEnv.getString("target_entity"),
            originKind = syncExpEnv.getString("origin_kind"),
            createdAtMs = syncExpEnv.getLong("created_at_ms"),
            ttlSec = syncExpEnv.getLong("ttl_sec"),
            compression = syncExpEnv.getString("compression"),
            plainPayloadJson = syncVec.getString("plaintext_json"),
            deviceEd25519Seed = deviceSeed,
            msgSalt16 = SocialCrypto.fromHexExact(syncExpEnv.getString("msg_salt_hex"), 16, "sync_salt"),
            nonce12 = SocialCrypto.fromHexExact(syncExpEnv.getString("nonce_hex"), 12, "sync_nonce"),
        )
        assertEquals(syncVec.getString("expected_msg_key_hex"), SocialCrypto.toHex(syncEnc.msgKey))
        assertEquals(syncVec.getString("expected_aad_utf8"), String(syncEnc.aad, Charsets.UTF_8))
        assertEquals(syncExpEnv.getString("ciphertext_b64"), syncEnc.envelope.getString("ciphertext_b64"))
        assertEquals(syncExpEnv.getString("plain_sha256"), syncEnc.envelope.getString("plain_sha256"))
        assertEquals(syncExpEnv.getString("sender_sig_hex"), syncEnc.envelope.getString("sender_sig_hex"))
        assertEquals(
            syncVec.getString("plaintext_json"),
            SocialCrypto.decryptSocialEnvelopeRawString(syncExpEnv, owner.accountSyncKey, devicePkHex),
        )

        // 3. key_wrap_v2
        val kwVec = gv.getJSONObject("key_wrap_v2")
        val kwExp = kwVec.getJSONObject("expected_wrapped")
        val epochKey = SocialCrypto.fromHexExact(kwVec.getString("epoch_key_hex"), 32, "epoch_key")
        val ephSk = SocialCrypto.fromHexExact(kwVec.getString("eph_x25519_sk_hex"), 32, "eph_sk")
        val kwNonce = SocialCrypto.fromHexExact(kwVec.getString("nonce_hex"), 12, "kw_nonce")

        val wrapped = SocialCrypto.wrapEpochKeyV2(
            roomId = kwExp.getString("room_id"),
            newEpoch = kwExp.getLong("new_epoch"),
            senderUid = kwExp.getString("sender_uid"),
            recipientUid = kwExp.getString("recipient_uid"),
            recipientX25519PkHex = friend.x25519PkHex,
            epochKey32 = epochKey,
            senderDeviceEd25519Seed = deviceSeed,
            ephX25519Sk = ephSk,
            nonce12 = kwNonce,
        )
        assertEquals(kwExp.getInt("v"), wrapped.v)
        assertEquals(kwExp.getString("eph_x25519_pk"), wrapped.ephX25519Pk)
        assertEquals(kwExp.getString("nonce_hex"), wrapped.nonceHex)
        assertEquals(kwExp.getString("wrapped_key_b64"), wrapped.wrappedKeyB64)
        assertEquals(kwExp.getString("wrap_sig_hex"), wrapped.wrapSigHex)

        val unwrapped = SocialCrypto.unwrapEpochKeyV2(
            wrapped = KeyWrapV2.fromJson(kwExp)!!,
            recipientX25519Sk = friend.x25519Sk,
            recipientX25519PkHex = friend.x25519PkHex,
            senderDeviceEd25519PkHex = devicePkHex,
        )
        assertArrayEquals(epochKey, unwrapped)

        // Tampered wrap signature rejected
        assertThrowsSecurity {
            SocialCrypto.unwrapEpochKeyV2(
                wrapped = wrapped.copy(newEpoch = wrapped.newEpoch + 1L),
                recipientX25519Sk = friend.x25519Sk,
                recipientX25519PkHex = friend.x25519PkHex,
                senderDeviceEd25519PkHex = devicePkHex,
            )
        }
    }

    @Test
    fun matchesCbinV2RelaysBinFriendCardF1AndDeviceMigrationD1Vectors() {
        val gv = loadGoldenVectors()
        val owner = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_owner").getString("master_seed_hex"), 32, "owner_seed")
        )
        val friend = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_friend").getString("master_seed_hex"), 32, "friend_seed")
        )

        // 1. CBIN\x02
        val cbinVec = gv.getJSONObject("cbin_v2")
        assertEquals(cbinVec.getString("magic_hex"), SocialCrypto.toHex(SocialCrypto.CBIN_V2_MAGIC))
        val patternBytes = cbinVec.getString("plain_pattern_utf8").toByteArray(Charsets.UTF_8)
        val plainOut = ByteArrayOutputStream(cbinVec.getInt("plain_total_bytes"))
        repeat(cbinVec.getInt("plain_pattern_repeat")) { plainOut.write(patternBytes) }
        val plainBytes = plainOut.toByteArray()
        assertEquals(cbinVec.getInt("plain_total_bytes"), plainBytes.size)

        val fileKey = SocialCrypto.fromHexExact(cbinVec.getString("file_key_hex"), 32, "file_key")
        val baseNonce = SocialCrypto.fromHexExact(cbinVec.getString("base_nonce_hex"), 12, "base_nonce")
        val cbinRes = SocialCrypto.encryptCbinV2Buffer(
            plainBytes = plainBytes,
            fileKey32 = fileKey,
            bundleId = cbinVec.getString("bundle_id"),
            chunkPlainSize = cbinVec.getInt("chunk_plain_size"),
            baseNonce12 = baseNonce,
        )
        assertEquals(cbinVec.getInt("expected_num_chunks"), cbinRes.numChunks)
        assertEquals(cbinVec.getInt("expected_total_bytes"), cbinRes.cbinBytes.size)
        assertEquals(cbinVec.getString("expected_header_hex"), cbinRes.headerHex)
        assertEquals(cbinVec.getString("expected_plain_sha256"), cbinRes.plainSha256)
        assertEquals(cbinVec.getString("expected_bundle_sha256"), cbinRes.bundleSha256)
        assertEquals(cbinVec.getString("expected_cbin_b64"), Base64.getEncoder().encodeToString(cbinRes.cbinBytes))

        val officialCbin = Base64.getDecoder().decode(cbinVec.getString("expected_cbin_b64"))
        val decPlain = SocialCrypto.decryptCbinV2Buffer(
            cbinBytes = officialCbin,
            fileKey32 = fileKey,
            bundleId = cbinVec.getString("bundle_id"),
            expectedBaseNonceHex = cbinVec.getString("base_nonce_hex"),
            expectedBundleSha256 = cbinVec.getString("expected_bundle_sha256"),
            expectedPlainSha256 = cbinVec.getString("expected_plain_sha256"),
        )
        assertArrayEquals(plainBytes, decPlain)

        assertThrowsSecurity {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = "bnd_wrong_id",
            )
        }
        val tamperedCbin = officialCbin.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0x01).toByte() }
        assertThrowsSecurity {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = tamperedCbin,
                fileKey32 = fileKey,
                bundleId = cbinVec.getString("bundle_id"),
            )
        }

        // 2. relays_bin_shared
        val relaysVec = gv.getJSONObject("relays_bin_shared")
        val homeRelays = parseRelayList(relaysVec.getJSONArray("home_relays"))
        val relaysBin = SocialCrypto.encodeRelaysBin(homeRelays)
        assertEquals(relaysVec.getString("expected_relays_bin_hex"), SocialCrypto.toHex(relaysBin))
        val (decodedRelays, nextOff) = SocialCrypto.decodeRelaysBin(relaysBin, 0)
        assertEquals(relaysBin.size, nextOff)
        assertRelaysEqual(homeRelays, decodedRelays)

        // 3. friend_card_f1
        val f1Vec = gv.getJSONObject("friend_card_f1")
        val f1DecExp = f1Vec.getJSONObject("expected_decoded")
        val admExp = f1DecExp.getJSONObject("admission")
        val cidRaw8 = SocialCrypto.fromHexExact(f1DecExp.getString("cid").removePrefix("cp_"), 8, "cid")
        val tidRaw8 = SocialCrypto.fromHexExact(admExp.getString("tid").removePrefix("adm_"), 8, "tid")

        val encodedF1 = SocialCrypto.encodeFriendCardF1(
            accountIdentity = owner,
            displayName = f1DecExp.getString("display_name"),
            cardVer = f1DecExp.getLong("card_ver"),
            cidRaw8 = cidRaw8,
            cardExpSec = f1DecExp.getLong("card_exp_sec"),
            reusable = f1DecExp.getBoolean("reusable"),
            homeRelays = homeRelays,
            admission = AdmissionTicketInput(
                tidRaw8 = tidRaw8,
                issuerNodeId = admExp.getString("issuer_node_id"),
                expSec = admExp.getLong("exp_sec"),
                maxUses = admExp.getInt("max_uses"),
                ownerEd25519Seed = owner.ed25519Seed,
            ),
        )
        assertEquals(f1Vec.getInt("raw_bytes_len"), encodedF1.rawBytes.size)
        assertEquals(f1Vec.getInt("uri_len"), encodedF1.uri.length)
        assertEquals(f1Vec.getString("expected_raw_hex"), SocialCrypto.toHex(encodedF1.rawBytes))
        assertEquals(f1Vec.getString("expected_uri"), encodedF1.uri)
        assertEquals(f1DecExp.getString("card_sig_hex"), encodedF1.cardSigHex)
        assertEquals(admExp.getString("adm_sig_hex"), encodedF1.admSigHex)

        val (decodedF1, decodedF1Raw) = SocialCrypto.decodeFriendCardF1Uri(
            uri = f1Vec.getString("expected_uri"),
            ownerEd25519PkHex = owner.ed25519PkHex,
        )
        assertEquals(f1Vec.getString("expected_raw_hex"), SocialCrypto.toHex(decodedF1Raw))
        assertEquals(f1DecExp.getInt("v"), decodedF1.v)
        assertEquals(f1DecExp.getInt("flags"), decodedF1.flags)
        assertEquals(f1DecExp.getBoolean("reusable"), decodedF1.reusable)
        assertEquals(f1DecExp.getString("uid"), decodedF1.uid)
        assertEquals(f1DecExp.getString("safety_code"), decodedF1.safetyCode)
        assertEquals(f1DecExp.getString("account_ed25519_pk"), decodedF1.accountEd25519Pk)
        assertEquals(f1DecExp.getString("account_x25519_pk"), decodedF1.accountX25519Pk)
        assertEquals(f1DecExp.getLong("card_ver"), decodedF1.cardVer)
        assertEquals(f1DecExp.getString("cid"), decodedF1.cid)
        assertEquals(f1DecExp.getLong("card_exp_sec"), decodedF1.cardExpSec)
        assertEquals(f1DecExp.getString("display_name"), decodedF1.displayName)
        assertEquals(f1DecExp.getString("card_sig_hex"), decodedF1.cardSigHex)
        assertRelaysEqual(homeRelays, decodedF1.homeRelays)
        assertNotNull(decodedF1.admission)
        assertEquals(admExp.getInt("v"), decodedF1.admission!!.v)
        assertEquals(admExp.getString("tid"), decodedF1.admission!!.tid)
        assertEquals(admExp.getString("issuer_node_id"), decodedF1.admission!!.issuerNodeId)
        assertEquals(admExp.getLong("exp_sec"), decodedF1.admission!!.expSec)
        assertEquals(admExp.getInt("max_uses"), decodedF1.admission!!.maxUses)
        assertEquals(admExp.getString("adm_sig_hex"), decodedF1.admission!!.admSigHex)
        assertEquals(admExp.getString("raw_adm_body_hex"), decodedF1.admission!!.rawAdmBodyHex)
        assertEquals(true, decodedF1.admission!!.admSigVerified)

        // catlink://friend# alias must decode identically
        val friendAliasUri = f1Vec.getString("expected_uri").replaceFirst("catlink://f1#", "catlink://friend#")
        val (aliasDecoded, _) = SocialCrypto.decodeFriendCardF1Uri(friendAliasUri, owner.ed25519PkHex)
        assertEquals(decodedF1.uid, aliasDecoded.uid)

        // Wrong owner pk for adm_sig and tampered card_sig must be rejected
        assertThrowsSecurity {
            SocialCrypto.decodeFriendCardF1Uri(f1Vec.getString("expected_uri"), ownerEd25519PkHex = friend.ed25519PkHex)
        }
        val tamperedF1Raw = decodedF1Raw.copyOf().also { it[10] = (it[10].toInt() xor 0x04).toByte() }
        assertThrowsSecurity {
            SocialCrypto.decodeFriendCardF1Bytes(tamperedF1Raw)
        }

        // 4. device_migration_d1
        val d1Vec = gv.getJSONObject("device_migration_d1")
        val d1DecExp = d1Vec.getJSONObject("expected_decoded")
        val tk = SocialCrypto.fromHexExact(d1Vec.getString("transfer_key_hex"), 16, "transfer_key")
        val d1Nonce = SocialCrypto.fromHexExact(d1Vec.getString("nonce_hex"), 12, "d1_nonce")

        val encodedD1 = SocialCrypto.encodeDeviceMigrationD1(
            accountIdentity = owner,
            homeRelays = homeRelays,
            deviceEnrollToken = d1Vec.getString("device_enroll_token"),
            expSec = d1Vec.getLong("exp_sec"),
            transferKey16 = tk,
            nonce12 = d1Nonce,
        )
        assertEquals(d1Vec.getString("expected_d1_key_hex"), encodedD1.d1KeyHex)
        assertEquals(d1Vec.getString("expected_d1_aad_hex"), encodedD1.d1AadHex)
        assertEquals(d1Vec.getString("expected_confirm_6"), encodedD1.confirm6)
        assertEquals(d1Vec.getInt("raw_bytes_len"), encodedD1.rawBytes.size)
        assertEquals(d1Vec.getInt("uri_len"), encodedD1.uri.length)
        assertEquals(d1Vec.getString("expected_raw_hex"), SocialCrypto.toHex(encodedD1.rawBytes))
        assertEquals(d1Vec.getString("expected_uri"), encodedD1.uri)

        val decodedD1 = SocialCrypto.decodeDeviceMigrationD1Uri(d1Vec.getString("expected_uri"))
        assertEquals(d1DecExp.getInt("v"), decodedD1.v)
        assertEquals(d1DecExp.getInt("flags"), decodedD1.flags)
        assertEquals(d1DecExp.getString("uid"), decodedD1.uid)
        assertEquals(d1DecExp.getString("account_ed25519_pk"), decodedD1.accountEd25519Pk)
        assertEquals(d1DecExp.getString("transfer_key_hex"), decodedD1.transferKeyHex)
        assertEquals(d1DecExp.getString("nonce_hex"), decodedD1.nonceHex)
        assertEquals(d1DecExp.getLong("exp_sec"), decodedD1.expSec)
        assertEquals(d1DecExp.getString("device_enroll_token"), decodedD1.deviceEnrollToken)
        assertEquals(d1DecExp.getString("confirm_6"), decodedD1.confirm6)
        assertEquals(d1DecExp.getString("account_master_seed_hex"), decodedD1.accountMasterSeedHex)
        assertRelaysEqual(homeRelays, decodedD1.homeRelays)

        // Tampering prefix (AAD) or encrypted box must fail AEAD authentication
        val tamperedD1Prefix = encodedD1.rawBytes.copyOf().also { it[62] = (it[62].toInt() xor 0x01).toByte() }
        assertThrowsSecurity {
            SocialCrypto.decodeDeviceMigrationD1Bytes(tamperedD1Prefix)
        }
        val tamperedD1Box = encodedD1.rawBytes.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0x80).toByte() }
        assertThrowsSecurity {
            SocialCrypto.decodeDeviceMigrationD1Bytes(tamperedD1Box)
        }

        // Verify RangeSync bucket / XOR helpers produce deterministic 32-byte digests
        assertEquals(83_208L, SocialCrypto.bucketForTimestamp(1797292800000L))
        val d1Digest = SocialCrypto.computeRangeSyncItemDigest("msg_1", CatLinkRelayCrypto.sha256Hex("a".toByteArray()))
        val acc = ByteArray(32)
        SocialCrypto.xorInPlace(acc, d1Digest)
        assertArrayEquals(d1Digest, acc)
        SocialCrypto.xorInPlace(acc, d1Digest)
        assertArrayEquals(ByteArray(32), acc)
    }

    @Test
    fun rejectsSecurityNegativeVectorsAndMalformedInputs() {
        val gv = loadGoldenVectors()
        val owner = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_owner").getString("master_seed_hex"), 32, "owner_seed")
        )
        val friend = SocialCrypto.deriveAccountIdentity(
            SocialCrypto.fromHexExact(gv.getJSONObject("account_friend").getString("master_seed_hex"), 32, "friend_seed")
        )
        val authority = SocialCrypto.deriveClusterAuthorityKeys(
            gv.getJSONObject("cluster_authority").getString("cluster_secret")
        )

        // 1. X25519 all-zero and RFC 7748 low-order points must be rejected
        val allZeroPoint = ByteArray(32)
        val lowOrderOne = ByteArray(32).apply { this[0] = 0x01 }
        val lowOrderEight = SocialCrypto.fromHexExact(
            "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
            32,
            "low_order_8",
        )
        for (badPoint in listOf(allZeroPoint, lowOrderOne, lowOrderEight)) {
            assertThrowsSecurity {
                SocialCrypto.x25519SharedSecret(owner.x25519Sk, badPoint)
            }
            assertThrowsSecurity {
                SocialCrypto.deriveDmRootKey(
                    selfX25519Sk = owner.x25519Sk,
                    peerX25519Pk = badPoint,
                    selfUid = owner.uid,
                    peerUid = friend.uid,
                    selfX25519Pk = owner.x25519Pk,
                )
            }
        }

        // 2. Non-canonical dm: IDs and invalid UID pairs must be rejected
        val validDmId = SocialCrypto.canonicalDmId(owner.uid, friend.uid)
        assertTrue(SocialCrypto.isValidCanonicalDmId(validDmId, friend.uid))
        assertTrue(SocialCrypto.isValidCanonicalDmId(validDmId, owner.uid))
        val reversedDmId = "dm:${friend.uid}:${owner.uid}"
        assertFalse(SocialCrypto.isValidCanonicalDmId(reversedDmId, friend.uid))
        assertFalse(SocialCrypto.isValidCanonicalDmId("dm:${owner.uid}:${owner.uid}", owner.uid))
        assertFalse(SocialCrypto.isValidCanonicalDmId("room:${owner.uid}:${friend.uid}", friend.uid))
        assertFalse(SocialCrypto.isValidCanonicalDmId("dm:${owner.uid}", owner.uid))
        assertFalse(SocialCrypto.isValidCanonicalDmId(validDmId, "u_00000000000000000000"))
        assertThrowsIllegalArg { SocialCrypto.canonicalDmId(owner.uid, owner.uid) }
        assertThrowsIllegalArg { SocialCrypto.canonicalDmId("bad_uid", friend.uid) }
        assertThrowsIllegalArg { SocialCrypto.canonicalDmId("u_123|456", friend.uid) }

        // 3. PublicTopology verification succeeds on authentic signature and rejects any tampering
        val nodesArr = JSONArray().put(
            JSONObject()
                .put("node_id", "aliyun-sh-1")
                .put("state", "ACTIVE")
                .put("cert_sha256", "1".repeat(64))
                .put(
                    "endpoints",
                    JSONArray().put(
                        JSONObject()
                            .put("host", "198.51.100.10")
                            .put("port", 443)
                            .put("servername", "catrelay-v1.internal")
                    )
                )
        )
        val topoBody = JSONObject()
            .put("epoch", 7L)
            .put("updated_at_ms", 1797292800000L)
            .put("nodes", nodesArr)
        val topoCanonical = CatLinkRelayCrypto.canonicalJson(topoBody)
        val topoSigHex = SocialCrypto.toHex(
            SocialCrypto.ed25519Sign(
                authority.topologyEdSeed,
                "CAT-PUB-TOPO-V2|$topoCanonical".toByteArray(Charsets.UTF_8),
            )
        )
        val signedTopo = JSONObject(topoBody.toString()).put("topology_sig_hex", topoSigHex)
        assertTrue(SocialCrypto.verifyPublicTopology(signedTopo, authority.topologyEdPkHex))
        // Tamper epoch, updated_at_ms, node cert_sha256, wrong key, or missing key/sig -> must return false
        assertFalse(SocialCrypto.verifyPublicTopology(JSONObject(signedTopo.toString()).put("epoch", 8L), authority.topologyEdPkHex))
        assertFalse(SocialCrypto.verifyPublicTopology(JSONObject(signedTopo.toString()).put("updated_at_ms", 1797292800001L), authority.topologyEdPkHex))
        val tamperedNodesTopo = JSONObject(signedTopo.toString())
        tamperedNodesTopo.getJSONArray("nodes").getJSONObject(0).put("cert_sha256", "2".repeat(64))
        assertFalse(SocialCrypto.verifyPublicTopology(tamperedNodesTopo, authority.topologyEdPkHex))
        assertFalse(SocialCrypto.verifyPublicTopology(signedTopo, owner.ed25519PkHex))
        assertFalse(SocialCrypto.verifyPublicTopology(signedTopo, ""))
        assertFalse(SocialCrypto.verifyPublicTopology(JSONObject(topoBody.toString()), authority.topologyEdPkHex))

        // 4. CBIN-V2 chunk_plain_size < 4096 must be rejected on both decode and encode
        val cbinVec = gv.getJSONObject("cbin_v2")
        val validHeader = SocialCrypto.fromHexExact(cbinVec.getString("expected_header_hex"), 30, "cbin_header")
        val baseNonce = SocialCrypto.fromHexExact(cbinVec.getString("base_nonce_hex"), 12, "base_nonce")
        assertEquals(4096, SocialCrypto.decodeCbinV2Header(validHeader).chunkPlainSize)
        for (badChunkSize in listOf(0, 1, 512, 4095, SocialCrypto.CBIN_V2_MAX_CHUNK_PLAIN_SIZE + 1)) {
            val badHeader = validHeader.copyOf()
            badHeader[6] = ((badChunkSize ushr 24) and 0xff).toByte()
            badHeader[7] = ((badChunkSize ushr 16) and 0xff).toByte()
            badHeader[8] = ((badChunkSize ushr 8) and 0xff).toByte()
            badHeader[9] = (badChunkSize and 0xff).toByte()
            assertThrowsIllegalArg {
                SocialCrypto.decodeCbinV2Header(badHeader)
            }
        }
        assertThrowsIllegalArg {
            SocialCrypto.encodeCbinV2Header(4095, 8192L, baseNonce)
        }

        // 5. Malformed or mismatched CBIN-V2 hashes / base_nonce must NEVER be silently skipped
        val officialCbin = Base64.getDecoder().decode(cbinVec.getString("expected_cbin_b64"))
        val fileKey = SocialCrypto.fromHexExact(cbinVec.getString("file_key_hex"), 32, "file_key")
        val bundleId = cbinVec.getString("bundle_id")
        val validNonceHex = cbinVec.getString("base_nonce_hex")
        val validBundleSha = cbinVec.getString("expected_bundle_sha256")
        val validPlainSha = cbinVec.getString("expected_plain_sha256")

        assertThrowsIllegalArg {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = validNonceHex,
                expectedBundleSha256 = "short_invalid_hash",
                expectedPlainSha256 = validPlainSha,
            )
        }
        assertThrowsIllegalArg {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = validNonceHex,
                expectedBundleSha256 = validBundleSha,
                expectedPlainSha256 = "not_a_valid_64_hex",
            )
        }
        assertThrowsIllegalArg {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = "bad_nonce",
                expectedBundleSha256 = validBundleSha,
                expectedPlainSha256 = validPlainSha,
            )
        }
        assertThrowsSecurity {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = validNonceHex,
                expectedBundleSha256 = "0".repeat(64),
                expectedPlainSha256 = validPlainSha,
            )
        }
        assertThrowsSecurity {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = validNonceHex,
                expectedBundleSha256 = validBundleSha,
                expectedPlainSha256 = "f".repeat(64),
            )
        }
        assertThrowsSecurity {
            SocialCrypto.decryptCbinV2Buffer(
                cbinBytes = officialCbin,
                fileKey32 = fileKey,
                bundleId = bundleId,
                expectedBaseNonceHex = "ff".repeat(12),
                expectedBundleSha256 = validBundleSha,
                expectedPlainSha256 = validPlainSha,
            )
        }
    }
}
