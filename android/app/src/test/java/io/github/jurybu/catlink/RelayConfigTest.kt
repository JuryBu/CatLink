package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayConfigTest {

    @Test
    fun parsesMultiEndpointAndSingleUrlConfigs() {
        val raw = """
            {
              "endpoints": [
                {
                  "url": "https://198.51.100.10:443/",
                  "sni": "catrelay-v1.internal",
                  "cert_sha256": "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
                  "label": "Cloud Primary"
                }
              ],
              "auth_token": "demo-token-123",
              "muted_entities": ["L_board_quiet"],
              "notifications_enabled": true
            }
        """.trimIndent()
        val parsed = ConnectionConfig.fromJsonString(raw)
        assertEquals(1, parsed.endpoints.size)
        assertEquals("https://198.51.100.10:443", parsed.endpoints[0].url)
        assertEquals("catrelay-v1.internal", parsed.endpoints[0].sni)
        assertEquals(64, parsed.endpoints[0].certSha256.length)
        assertTrue(parsed.mutedEntities.contains("L_board_quiet"))
        assertEquals("demo-token-123", parsed.authToken)
    }

    @Test
    fun verifiesCertificateFingerprintMatching() {
        val sample = "catlink-cert-bytes".toByteArray()
        val digest = PinnedTlsClientFactory.sha256Hex(sample)
        assertEquals(64, digest.length)
        assertTrue(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, digest.uppercase()))
        assertFalse(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, "0".repeat(64)))
        assertFalse(PinnedTlsClientFactory.matchesPinnedFingerprint(sample, "too-short"))
    }

    @Test
    fun preservesTlsSchemeForCloudRpcEndpoints() {
        assertEquals("tls://198.51.100.10:443", ConnectionConfig.normalizeBaseUrl("tls://198.51.100.10:443/"))
        assertEquals("https://192.0.2.5:19843", ConnectionConfig.normalizeBaseUrl("https://192.0.2.5:19843/"))
        assertEquals("http://127.0.0.1:19800", ConnectionConfig.normalizeBaseUrl("http://127.0.0.1:19800/"))
    }

    @Test
    fun persistsEndpointNodeIdAcrossJsonRoundTrip() {
        val raw = """
            {
              "endpoints": [
                {
                  "url": "tls://198.51.100.20:443",
                  "sni": "catrelay-v1.internal",
                  "cert_sha256": "${"a".repeat(64)}",
                  "label": "Cloud Node A",
                  "mode": "cloud_rpc",
                  "node_id": "cloud-sh-1"
                }
              ],
              "auth_token": "demo-token-456",
              "cluster_secret": "demo-secret-789"
            }
        """.trimIndent()
        val parsed = ConnectionConfig.fromJsonString(raw)
        assertEquals(1, parsed.endpoints.size)
        assertEquals("cloud-sh-1", parsed.endpoints[0].nodeId)

        val roundTripped = ConnectionConfig.fromJsonString(parsed.toJsonString())
        assertEquals(1, roundTripped.endpoints.size)
        assertEquals("cloud-sh-1", roundTripped.endpoints[0].nodeId)
        assertEquals("cloud_rpc", roundTripped.endpoints[0].mode)
    }

    @Test
    fun extractsLightNotifyPrefsFromUiJsonWithSafeDefaults() {
        val uiJson = """
            {
              "global_notify_mode": "dnd",
              "sound_enabled": false,
              "show_notif_preview": false,
              "entity_notify_modes": {
                "L_board_alpha": "quiet",
                "P_agent_beta": "notify"
              },
              "custom_wallpaper_data_url": "data:image/png;base64,AAAA"
            }
        """.trimIndent()
        val prefs = RelayConfigStore.extractLightNotifyPrefsFromUiJson(uiJson)
        assertEquals("dnd", prefs.globalNotifyMode)
        assertFalse(prefs.soundEnabled)
        assertFalse(prefs.showPreview)
        assertEquals("quiet", prefs.entityNotifyModeFor("L_board_alpha"))
        assertEquals("notify", prefs.entityNotifyModeFor("P_agent_beta"))
        assertEquals("notify", prefs.entityNotifyModeFor("P_unknown"))

        val defaults = RelayConfigStore.extractLightNotifyPrefsFromUiJson("{not-valid-json")
        assertEquals("normal", defaults.globalNotifyMode)
        assertTrue(defaults.soundEnabled)
        assertTrue(defaults.showPreview)
        assertEquals("notify", defaults.entityNotifyModeFor("L_any"))
    }

    @Test
    fun detectsV3SecretlessTransportConfigChanges() {
        val base = ConnectionConfig(
            endpoints = listOf(
                RelayEndpoint(
                    url = "tls://198.51.100.10:443",
                    sni = "catrelay-v1.internal",
                    certSha256 = "a".repeat(64),
                    mode = "cloud_rpc",
                    nodeId = "node-sh-1",
                )
            ),
            authToken = "tok-v3",
            clusterSecret = "",
            protocolVersion = 3,
            domainId = "dom_10ba682c8ad13513",
            tenantUid = "u_d387d82e37c076211137",
            bridgePeerId = "P_alice_catlink_bridge",
        )
        assertFalse(base.hasTransportConfigChanged(base.copy()))
        assertTrue(base.hasTransportConfigChanged(base.copy(protocolVersion = 2)))
        assertTrue(base.hasTransportConfigChanged(base.copy(domainId = "dom_0000000000000001")))
        assertTrue(base.hasTransportConfigChanged(base.copy(tenantUid = "u_00000000000000000001")))
        assertTrue(base.hasTransportConfigChanged(base.copy(bridgePeerId = "P_bob_catlink_bridge")))
        // Non-transport fields must not trigger unnecessary reconnect
        assertFalse(base.hasTransportConfigChanged(base.copy(notificationsEnabled = false, mutedEntities = setOf("L_quiet"))))
    }

    @Test
    fun attachmentCacheScopeIsStableAcrossEndpointChangesAndIsolatedAcrossAccounts() {
        val cfgA = ConnectionConfig(
            endpoints = listOf(RelayEndpoint(url = "https://192.0.2.10:19843")),
            authToken = "tok-a",
            clusterSecret = "secret-a",
            ownerPeerId = "P_owner",
            domainId = "dom_1111222233334444",
            tenantUid = "u_alice",
            manifestEpoch = 1L,
        )
        val cfgADrifted = cfgA.copy(
            endpoints = listOf(RelayEndpoint(url = "tls://198.51.100.99:443", mode = "cloud_rpc")),
            manifestEpoch = 99L,
            notificationsEnabled = false,
        )
        val cfgOtherTenant = cfgA.copy(tenantUid = "u_bob")
        val cfgOtherDomain = cfgA.copy(domainId = "dom_9999888877776666")
        val cfgEmpty = ConnectionConfig()

        val scopeA = cfgA.computeAttachmentCacheScope()
        assertTrue(scopeA.startsWith("sc_"))
        assertFalse(scopeA.contains("secret-a"))
        assertFalse(scopeA.contains("tok-a"))
        assertEquals(scopeA, cfgADrifted.computeAttachmentCacheScope())
        assertTrue(scopeA != cfgOtherTenant.computeAttachmentCacheScope())
        assertTrue(scopeA != cfgOtherDomain.computeAttachmentCacheScope())
        assertEquals("", cfgEmpty.computeAttachmentCacheScope())

        // Case normalization & fallback branches (dom / cs / tok)
        val cfgCaseVariant = cfgA.copy(domainId = "DOM_1111222233334444", tenantUid = "U_ALICE")
        assertEquals(scopeA, cfgCaseVariant.computeAttachmentCacheScope())

        val domOnly = ConnectionConfig(domainId = "dom_1111222233334444", ownerPeerId = "P_owner")
        val csOnly = ConnectionConfig(clusterSecret = "cluster-sec-1", ownerPeerId = "P_owner")
        val tokOnly = ConnectionConfig(authToken = "tok-only-1", ownerPeerId = "P_owner")
        assertTrue(domOnly.computeAttachmentCacheScope().startsWith("sc_"))
        assertTrue(csOnly.computeAttachmentCacheScope().startsWith("sc_"))
        assertTrue(tokOnly.computeAttachmentCacheScope().startsWith("sc_"))
        assertTrue(domOnly.computeAttachmentCacheScope() != csOnly.computeAttachmentCacheScope())
        assertTrue(csOnly.computeAttachmentCacheScope() != tokOnly.computeAttachmentCacheScope())
    }

    @Test
    fun atomicUiPrefsFileWriteMaintainsBackupAndRecoversFromCorruption() {
        val dir = java.io.File.createTempFile("catlink_uiprefs_test_", "").let { f ->
            f.delete()
            f.mkdirs()
            f
        }
        try {
            val primary = java.io.File(dir, "ui_prefs_v2.json")
            val backup = java.io.File(dir, "ui_prefs_v2.json.bak")

            // Reject invalid JSON
            assertFalse(RelayConfigStore.writeUiPrefsAtomic(primary, backup, "not-json"))
            assertFalse(RelayConfigStore.writeUiPrefsAtomic(primary, backup, "[1,2]"))

            val v1 = """{"theme_mode":"light","entity_avatars":{"conv:a":"data:image/webp;base64,AAA"}}"""
            assertTrue(RelayConfigStore.writeUiPrefsAtomic(primary, backup, v1))
            assertEquals(v1, RelayConfigStore.readUiPrefsAtomic(primary, backup))

            val v2 = """{"theme_mode":"dark","entity_avatars":{"conv:b":"data:image/webp;base64,BBB"}}"""
            assertTrue(RelayConfigStore.writeUiPrefsAtomic(primary, backup, v2))
            assertEquals(v2, RelayConfigStore.readUiPrefsAtomic(primary, backup))
            assertTrue(backup.isFile)
            assertEquals(v1, backup.readText(Charsets.UTF_8))

            // Corrupt primary -> recovers from backup and self-heals primary
            primary.writeText("{broken", Charsets.UTF_8)
            assertEquals(v1, RelayConfigStore.readUiPrefsAtomic(primary, backup))
            assertEquals(v1, primary.readText(Charsets.UTF_8))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun verifiesProfileSyncProofWithAndWithoutAllowedEmptyCategories() {
        val token = "test-auth-token-v0910"
        val ts = 1797999999000L
        val profile = org.json.JSONObject().put("owner_display_name", "星尘").put("custom_stickers", org.json.JSONArray())

        // Without allowed_empty_categories
        val proofBasic = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = token,
            op = "catlink_profile_sync",
            entityId = "profile",
            versionToken = ts.toString(),
            payloadFields = mapOf("profile" to profile, "replace" to true),
        )
        assertTrue(
            CloudRelay5gTransport.verifyProfileSyncProof(
                authToken = token,
                updatedAtMs = ts,
                profileJson = profile,
                replaceFlag = true,
                allowedEmptyCategories = emptyList(),
                proofProvided = proofBasic,
            )
        )

        // With allowed_empty_categories = ["custom_stickers"]
        val allowed = listOf("custom_stickers")
        val proofWithAllowed = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = token,
            op = "catlink_profile_sync",
            entityId = "profile",
            versionToken = ts.toString(),
            payloadFields = mapOf(
                "profile" to profile,
                "replace" to true,
                "allowed_empty_categories" to allowed,
            ),
        )
        assertTrue(
            CloudRelay5gTransport.verifyProfileSyncProof(
                authToken = token,
                updatedAtMs = ts,
                profileJson = profile,
                replaceFlag = true,
                allowedEmptyCategories = allowed,
                proofProvided = proofWithAllowed,
            )
        )
        // Must reject mismatched proof when allowed_empty_categories differs
        assertFalse(
            CloudRelay5gTransport.verifyProfileSyncProof(
                authToken = token,
                updatedAtMs = ts,
                profileJson = profile,
                replaceFlag = true,
                allowedEmptyCategories = emptyList(),
                proofProvided = proofWithAllowed,
            )
        )
    }

    @Test
    fun verifiesBatchAvatarSyncProofMatchesBridgeV315AndRejectsTampering() {
        val token = "test-auth-token-avatar-v315"
        val batchTs = 1798000123000L
        val dataUrl = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA="
        val dataBytes = dataUrl.toByteArray(Charsets.UTF_8)
        val sha = CatLinkRelayCrypto.sha256Hex(dataBytes)

        val itemActive = org.json.JSONObject()
            .put("entity_id", "conv:development:antigravity:diff-65")
            .put("data_url", dataUrl)
            .put("sha256", sha)
            .put("bytes", dataBytes.size)
            .put("updated_at_ms", batchTs)
            .put("deleted", false)
        val itemDeleted = org.json.JSONObject()
            .put("entity_id", "conv:development:antigravity:old-deleted")
            .put("data_url", "")
            .put("sha256", "")
            .put("bytes", 0)
            .put("updated_at_ms", batchTs - 100L)
            .put("deleted", true)

        val bodyStr = org.json.JSONObject()
            .put("items", org.json.JSONArray().put(itemActive).put(itemDeleted))
            .toString()

        val proofPayload = mapOf(
            "items" to listOf(
                mapOf(
                    "entity_id" to "conv:development:antigravity:diff-65",
                    "sha256" to sha,
                    "bytes" to dataBytes.size,
                    "updated_at_ms" to batchTs,
                    "deleted" to false,
                ),
                mapOf(
                    "entity_id" to "conv:development:antigravity:old-deleted",
                    "sha256" to "",
                    "bytes" to 0,
                    "updated_at_ms" to (batchTs - 100L),
                    "deleted" to true,
                ),
            )
        )
        val validProof = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = token,
            op = "catlink_avatar_sync",
            entityId = "avatars",
            versionToken = batchTs.toString(),
            payloadFields = proofPayload,
        )

        val verified = CloudRelay5gTransport.verifyAndExtractAvatarSyncItems(
            authToken = token,
            updatedAtMs = batchTs,
            rawBody = bodyStr,
            proofProvided = validProof,
        )
        assertTrue(verified != null && verified.length() == 2)
        assertEquals("conv:development:antigravity:diff-65", verified!!.getJSONObject(0).getString("entity_id"))
        assertEquals(dataUrl, verified.getJSONObject(0).getString("data_url"))
        assertTrue(verified.getJSONObject(1).getBoolean("deleted"))

        // Tampered data_url must fail digest verification even with valid HMAC over original metadata
        val tamperedBody = bodyStr.replace("AAA=", "AAB=")
        assertEquals(
            null,
            CloudRelay5gTransport.verifyAndExtractAvatarSyncItems(
                authToken = token,
                updatedAtMs = batchTs,
                rawBody = tamperedBody,
                proofProvided = validProof,
            )
        )
        // Wrong proof must be rejected
        assertEquals(
            null,
            CloudRelay5gTransport.verifyAndExtractAvatarSyncItems(
                authToken = token,
                updatedAtMs = batchTs,
                rawBody = bodyStr,
                proofProvided = "0".repeat(64),
            )
        )
    }

    @Test
    fun corruptedPrimaryNeverOverwritesHealthyBackupDuringAtomicWrite() {
        val dir = java.io.File(System.getProperty("java.io.tmpdir"), "catlink_prefs_bak_guard_${System.nanoTime()}")
        dir.mkdirs()
        try {
            val primary = java.io.File(dir, "ui_prefs_v2.json")
            val backup = java.io.File(dir, "ui_prefs_v2.json.bak")
            val goodV1 = """{"owner_display_name":"v1"}"""
            val goodV2 = """{"owner_display_name":"v2"}"""
            assertTrue(RelayConfigStore.writeUiPrefsAtomic(primary, backup, goodV1))
            assertTrue(RelayConfigStore.writeUiPrefsAtomic(primary, backup, goodV2))
            assertEquals(goodV1, backup.readText(Charsets.UTF_8))

            // Corrupt primary without triggering read self-heal first, then write goodV3
            primary.writeText("{corrupted-primary", Charsets.UTF_8)
            val goodV3 = """{"owner_display_name":"v3"}"""
            assertTrue(RelayConfigStore.writeUiPrefsAtomic(primary, backup, goodV3))
            // Backup must still hold healthy goodV1 rather than the corrupted primary
            assertEquals(goodV1, backup.readText(Charsets.UTF_8))
            assertEquals(goodV3, primary.readText(Charsets.UTF_8))
        } finally {
            dir.deleteRecursively()
        }
    }
}
