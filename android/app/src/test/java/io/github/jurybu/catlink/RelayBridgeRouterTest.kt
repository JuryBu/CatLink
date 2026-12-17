package io.github.jurybu.catlink

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayBridgeRouterTest {

    private fun peerJson(
        peerId: String,
        machineId: String,
        role: String = "machine",
        rpcEntities: List<String>? = emptyList(),
        isPrimary: Boolean? = null,
    ): JSONObject {
        val obj = JSONObject()
            .put("peer_id", peerId)
            .put("machine_id", machineId)
            .put("role", role)
        if (rpcEntities != null) {
            val arr = JSONArray()
            for (ent in rpcEntities) arr.put(ent)
            obj.put("rpc_entities", arr)
        }
        if (isPrimary != null) {
            obj.put("is_primary", isPrimary)
        }
        return obj
    }

    private fun presenceFrame(
        peerId: String,
        machineId: String,
        online: Boolean,
        role: String = "machine",
        rpcEntities: List<String>? = emptyList(),
        observedAtMs: Long = 10_000L,
    ): JSONObject {
        val obj = JSONObject()
            .put("peer_id", peerId)
            .put("machine_id", machineId)
            .put("online", online)
            .put("role", role)
            .put("observed_at_ms", observedAtMs)
        if (rpcEntities != null) {
            val arr = JSONArray()
            for (ent in rpcEntities) arr.put(ent)
            obj.put("rpc_entities", arr)
        }
        return obj
    }

    @Test
    fun legacyCloudWithoutPresenceCapabilityFallsBackToLegacyEntity() {
        val router = RelayBridgeRouter(nowMsProvider = { 10_000L })
        val gen = router.beginNewConnection()

        val authOk = JSONObject()
            .put("ok", true)
            .put("node_id", "cloud-legacy")
            .put("server_time_ms", 10_000L)

        val applied = router.applyAuthOk(gen, emptyList(), authOk)
        assertTrue(applied.accepted)
        assertFalse(applied.authoritative)
        assertFalse(router.isPresenceAuthoritative())
        assertTrue(router.onlineMachines().isEmpty())

        val statusRoute = router.resolveRoute("GET", "/api/v1/status")
        assertEquals(BridgeRouteDecision.FallbackLegacy("L_catlink_rpc"), statusRoute)

        val msgRoute = router.resolveRoute(
            method = "POST",
            path = "/api/v1/messages",
            bodyJson = """{"target_entity":"conv:dev-pc:session-1","body":"hello"}""",
        )
        assertEquals(BridgeRouteDecision.FallbackLegacy("L_catlink_rpc"), msgRoute)

        // Even in legacy compatibility mode, malformed pinned machine headers must be rejected.
        val badPinned = router.resolveRoute(
            method = "GET",
            path = "/api/v1/status",
            pinnedMachineHeader = "../bad_host",
        )
        assertTrue(badPinned is BridgeRouteDecision.InvalidTarget)
        assertEquals(400, router.httpStatusForDecision(badPinned))
    }

    @Test
    fun authoritativeEmptyPresenceMarksAllBridgesOfflineEvenWhenKeyOmitted() {
        val router = RelayBridgeRouter(nowMsProvider = { 20_000L })
        val gen = router.beginNewConnection()

        // Cloud server advertises presence_online_peers_v1, while AUTH_OK omits online_peers due to skip_serializing_if.
        val authOkOmitted = JSONObject()
            .put("ok", true)
            .put("node_id", "cloud-a")
            .put("server_time_ms", 20_000L)
        val res = router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOkOmitted)
        assertTrue(res.accepted)
        assertTrue(res.authoritative)
        assertTrue(router.isPresenceAuthoritative())
        assertTrue(router.onlineMachines().isEmpty())

        val statusRoute = router.resolveRoute("GET", "/api/v1/status")
        assertTrue(statusRoute is BridgeRouteDecision.NoOnlineBridge)
        assertEquals(503, router.httpStatusForDecision(statusRoute))
        val noBridgeEnv = JSONObject(router.buildOfflineEnvelopeJson(statusRoute))
        assertFalse(noBridgeEnv.getBoolean("ok"))
        assertEquals(RelayBridgeRouter.ERR_NO_ONLINE_BRIDGE, noBridgeEnv.getString("error_code"))
        assertEquals(0, noBridgeEnv.getJSONObject("data").getJSONArray("online_machines").length())

        val pinnedConvRoute = router.resolveRoute(
            method = "POST",
            path = "/api/v1/messages",
            bodyJson = """{"target_entity":"conv:dev-pc:c1","body":"hi"}""",
        )
        assertTrue(pinnedConvRoute is BridgeRouteDecision.OfflineTarget)
        val offlineTarget = pinnedConvRoute as BridgeRouteDecision.OfflineTarget
        assertEquals("dev-pc", offlineTarget.targetMachine)
        assertTrue(offlineTarget.onlineMachines.isEmpty())
        val offlineEnv = JSONObject(router.buildOfflineEnvelopeJson(offlineTarget))
        assertFalse(offlineEnv.getBoolean("ok"))
        assertEquals(RelayBridgeRouter.ERR_TARGET_MACHINE_OFFLINE, offlineEnv.getString("error_code"))
        assertEquals("dev-pc", offlineEnv.getJSONObject("data").getString("target_machine"))

        // Explicit empty online_peers array in AUTH_OK also enables authoritative mode even without hello caps.
        val gen2 = router.beginNewConnection()
        val authOkEmptyArr = JSONObject()
            .put("ok", true)
            .put("online_peers", JSONArray())
        val res2 = router.applyAuthOk(gen2, emptyList(), authOkEmptyArr)
        assertTrue(res2.accepted)
        assertTrue(res2.authoritative)
        assertTrue(router.resolveRoute("POST", "/api/v1/files/upload") is BridgeRouteDecision.NoOnlineBridge)
    }

    @Test
    fun filtersSelfMobileCloudPeerAndInvalidRpcEntitiesAndInfersMachineId() {
        val router = RelayBridgeRouter(nowMsProvider = { 30_000L })
        val gen = router.beginNewConnection()

        val peersArr = JSONArray()
            .put(peerJson("P_dev_bridge", "dev-pc", "machine", listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc")))
            // Missing machine_id must be inferred from L_catlink_rpc:train-pc.
            .put(peerJson("P_train_bridge", "", "machine", listOf("L_catlink_rpc:train-pc", "P_owner", "L_catlink_rpc:bad host")))
            // Mobile client itself has empty rpc_entities and must never count as an online PC.
            .put(peerJson("P_owner_android", "android", "owner_app", emptyList()))
            // Cloud mesh peer must never be admitted even if rpc_entities is populated.
            .put(peerJson("cloud_node_b", "cloud-b", "cloud_peer", listOf("L_catlink_rpc", "L_catlink_rpc:cloud-b")))
            // Peer with only malformed RPC entities must be ignored.
            .put(peerJson("P_evil", "evil-pc", "machine", listOf("L_catlink_rpc:..", "L_catlink_rpc:a/b", "L_catlink_rpc:" + "x".repeat(65))))

        val authOk = JSONObject()
            .put("ok", true)
            .put("online_peers", peersArr)

        val applied = router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)
        assertTrue(applied.accepted)
        assertEquals(listOf("dev-pc", "train-pc"), router.onlineMachines())
        assertEquals(2, router.onlinePeers().size)

        val devPeer = router.onlinePeers().first { it.peerId == "P_dev_bridge" }
        assertTrue(devPeer.isPrimary)
        assertEquals(setOf("L_catlink_rpc", "L_catlink_rpc:dev-pc"), devPeer.rpcEntities)

        val trainPeer = router.onlinePeers().first { it.peerId == "P_train_bridge" }
        assertFalse(trainPeer.isPrimary)
        assertEquals("train-pc", trainPeer.machineId)
        assertEquals(setOf("L_catlink_rpc:train-pc"), trainPeer.rpcEntities)

        // Incremental 0x08 for a mobile device where serde omitted empty rpc_entities must be ignored.
        val mobileOnline = presenceFrame(
            peerId = "P_owner_ios",
            machineId = "ios",
            online = true,
            role = "owner_app",
            rpcEntities = null,
            observedAtMs = 31_000L,
        )
        val mobileRes = router.applyPeerPresence(gen, mobileOnline)
        assertTrue(mobileRes.accepted)
        assertTrue(mobileRes.events.isEmpty())
        assertEquals(listOf("dev-pc", "train-pc"), router.onlineMachines())

        // Known bridge explicitly dropping all rpc_entities is removed and triggers offline event.
        val trainUnsub = presenceFrame(
            peerId = "P_train_bridge",
            machineId = "train-pc",
            online = true,
            role = "machine",
            rpcEntities = emptyList(),
            observedAtMs = 32_000L,
        )
        val unsubRes = router.applyPeerPresence(gen, trainUnsub)
        assertEquals(listOf("dev-pc"), router.onlineMachines())
        assertEquals(1, unsubRes.events.size)
        val evData = JSONObject(unsubRes.events.first()).getJSONObject("data")
        assertEquals("train-pc", evData.getString("machine_id"))
        assertFalse(evData.getBoolean("online"))
    }

    @Test
    fun tenantMultiPeerSameMachineIdKeyedByPeerIdAndFailover() {
        var now = 50_000L
        val router = RelayBridgeRouter(nowMsProvider = { now })
        val gen = router.beginNewConnection()

        val authOk = JSONObject().put(
            "online_peers",
            JSONArray()
                .put(peerJson("u1:desktop_a", "office-pc", "tenant_device", listOf("L_catlink_rpc:office-pc")))
                .put(peerJson("u1:desktop_b", "office-pc", "tenant_device", listOf("L_catlink_rpc:office-pc")))
        )
        router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)

        assertEquals(listOf("office-pc"), router.onlineMachines())
        assertEquals(2, router.onlinePeers().size)

        val firstRoute = router.resolveRoute(
            method = "POST",
            path = "/api/v1/messages",
            bodyJson = """{"target_entity":"conv:office-pc:thread1"}""",
        ) as BridgeRouteDecision.RouteTo
        assertEquals("u1:desktop_a", firstRoute.peer.peerId)
        assertEquals("L_catlink_rpc:office-pc", firstRoute.targetRpcEntity)
        assertEquals(listOf("u1:desktop_b"), firstRoute.fallbackPeers.map { it.peerId })

        // First peer goes offline and debounce expires: machine stays online via second peer.
        val off1 = router.applyPeerPresence(gen, presenceFrame("u1:desktop_a", "office-pc", false, observedAtMs = now))
        assertEquals(1_500L, off1.pendingOfflineDelayMs!!)
        now += 1_500L
        val flush1 = router.flushExpiredOfflineDebounces(gen)
        assertTrue(flush1.accepted)
        assertTrue(flush1.events.isEmpty())
        assertEquals(listOf("office-pc"), router.onlineMachines())
        assertEquals(1, router.onlinePeers().size)

        val secondRoute = router.resolveRoute(
            method = "POST",
            path = "/api/v1/messages",
            bodyJson = """{"target_entity":"conv:office-pc:thread1"}""",
        ) as BridgeRouteDecision.RouteTo
        assertEquals("u1:desktop_b", secondRoute.peer.peerId)
        assertTrue(secondRoute.fallbackPeers.isEmpty())

        // Second peer goes offline and debounce expires: now machine emits offline event.
        router.applyPeerPresence(gen, presenceFrame("u1:desktop_b", "office-pc", false, observedAtMs = now))
        now += 1_500L
        val flush2 = router.flushExpiredOfflineDebounces(gen)
        assertEquals(1, flush2.events.size)
        val evData = JSONObject(flush2.events.first()).getJSONObject("data")
        assertEquals("office-pc", evData.getString("machine_id"))
        assertFalse(evData.getBoolean("online"))
        assertTrue(router.onlineMachines().isEmpty())
    }

    @Test
    fun offlineDebounceCancelsOnReconnectAndCommitsOnExpiry() {
        var now = 100_000L
        val router = RelayBridgeRouter(nowMsProvider = { now })
        val gen = router.beginNewConnection()

        val authOk = JSONObject().put(
            "online_peers",
            JSONArray()
                .put(peerJson("P_dev", "dev-pc", "machine", listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc")))
                .put(peerJson("P_train", "train-pc", "machine", listOf("L_catlink_rpc:train-pc")))
        )
        router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)

        // Flap: offline followed by online within 1.5s cancels debounce without emitting events.
        val flapOff = router.applyPeerPresence(gen, presenceFrame("P_dev", "dev-pc", false, observedAtMs = now))
        assertEquals(1_500L, flapOff.pendingOfflineDelayMs!!)
        assertTrue(flapOff.events.isEmpty())
        assertEquals(listOf("dev-pc", "train-pc"), router.onlineMachines())

        now += 800L
        val earlyFlush = router.flushExpiredOfflineDebounces(gen)
        assertTrue(earlyFlush.events.isEmpty())
        assertEquals(700L, earlyFlush.pendingOfflineDelayMs!!)

        val flapBack = router.applyPeerPresence(
            gen,
            presenceFrame("P_dev", "dev-pc", true, rpcEntities = listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc"), observedAtMs = now),
        )
        assertTrue(flapBack.events.isEmpty())
        assertNull(flapBack.pendingOfflineDelayMs)

        now += 2_000L
        val afterCancelFlush = router.flushExpiredOfflineDebounces(gen)
        assertTrue(afterCancelFlush.events.isEmpty())
        assertEquals(listOf("dev-pc", "train-pc"), router.onlineMachines())

        // Genuine offline: stays online until 1.5s elapses, then commits and emits machine_presence event.
        router.applyPeerPresence(gen, presenceFrame("P_dev", "dev-pc", false, observedAtMs = now))
        now += 1_499L
        assertTrue(router.flushExpiredOfflineDebounces(gen).events.isEmpty())
        assertEquals(listOf("dev-pc", "train-pc"), router.onlineMachines())

        now += 1L
        val committed = router.flushExpiredOfflineDebounces(gen)
        assertTrue(committed.accepted)
        assertNull(committed.pendingOfflineDelayMs)
        assertEquals(1, committed.events.size)
        assertEquals(listOf("train-pc"), router.onlineMachines())

        val ev = JSONObject(committed.events.first())
        assertEquals("machine_presence", ev.getString("type"))
        val data = ev.getJSONObject("data")
        assertEquals("dev-pc", data.getString("machine_id"))
        assertFalse(data.getBoolean("online"))
        assertTrue(data.getBoolean("authoritative"))
        assertEquals("cloud_5g", data.getString("source"))
        assertEquals(now, data.getLong("observed_at_ms"))
        assertEquals(1, data.getJSONArray("online_machines").length())
        assertEquals("train-pc", data.getJSONArray("online_machines").getString(0))
        assertEquals(1, data.getJSONArray("online_peers").length())
    }

    @Test
    fun monotonicGenerationBlocksStaleAuthPresenceAndDebounceCallbacks() {
        var now = 200_000L
        val router = RelayBridgeRouter(nowMsProvider = { now })

        val gen1 = router.beginNewConnection()
        val auth1 = JSONObject().put(
            "online_peers",
            JSONArray().put(peerJson("P_dev", "dev-pc", "machine", listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc")))
        )
        assertTrue(router.applyAuthOk(gen1, listOf("presence_online_peers_v1"), auth1).accepted)
        router.applyPeerPresence(gen1, presenceFrame("P_dev", "dev-pc", false, observedAtMs = now))

        // Reconnect before gen1's 1.5s offline debounce fires.
        val gen2 = router.beginNewConnection()
        assertTrue(gen2 > gen1)
        assertTrue(router.onlineMachines().isEmpty())
        assertTrue(router.applyAuthOk(gen2, listOf("presence_online_peers_v1"), auth1).accepted)
        assertEquals(listOf("dev-pc"), router.onlineMachines())

        // Stale gen1 callbacks must all be rejected without mutating gen2 state.
        now += 2_000L
        val staleFlush = router.flushExpiredOfflineDebounces(gen1)
        assertFalse(staleFlush.accepted)
        assertEquals(gen2, staleFlush.generation)
        assertEquals(listOf("dev-pc"), router.onlineMachines())

        val stalePresence = router.applyPeerPresence(gen1, presenceFrame("P_dev", "dev-pc", false, observedAtMs = now))
        assertFalse(stalePresence.accepted)
        assertEquals(listOf("dev-pc"), router.onlineMachines())

        val staleAuth = router.applyAuthOk(gen1, listOf("presence_online_peers_v1"), JSONObject().put("online_peers", JSONArray()))
        assertFalse(staleAuth.accepted)
        assertEquals(listOf("dev-pc"), router.onlineMachines())

        // Disconnect increments generation, clears table, and resets authoritative flag.
        val gen3 = router.onDisconnected()
        assertTrue(gen3 > gen2)
        assertFalse(router.isPresenceAuthoritative())
        assertTrue(router.onlineMachines().isEmpty())
        assertFalse(router.applyPeerPresence(gen2, presenceFrame("P_dev", "dev-pc", true, rpcEntities = listOf("L_catlink_rpc:dev-pc"))).accepted)
    }

    @Test
    fun routeClassificationCoversAllPinnedAndFailoverEndpoints() {
        val router = RelayBridgeRouter(nowMsProvider = { 300_000L })
        val gen = router.beginNewConnection()

        // Only secondary machine train-pc is online; dev-pc is offline.
        val authOk = JSONObject().put(
            "online_peers",
            JSONArray().put(peerJson("P_train", "train-pc", "machine", listOf("L_catlink_rpc:train-pc")))
        )
        router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)

        // 1. Machine-pinned routes targeting offline dev-pc MUST return OfflineTarget immediately.
        val pinnedCases = listOf(
            router.resolveRoute("POST", "/api/v1/files/upload", pinnedMachineHeader = "dev-pc"),
            router.resolveRoute("PUT", "/api/v1/files/f_abc12345/thumb", pinnedMachineHeader = "dev-pc"),
            router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"owner:transfer"}""", pinnedMachineHeader = "dev-pc"),
            router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"conv:dev-pc:conv_1"}"""),
            router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"board:dev-pc:board_1"}"""),
            router.resolveRoute("POST", "/api/v1/boards/dev-pc/board_1/posts", bodyJson = """{"body":"hi"}"""),
            router.resolveRoute("POST", "/api/v1/boards/dev-pc/board_1/invite", bodyJson = """{}"""),
            router.resolveRoute("POST", "/api/v1/boards/dev-pc/board_1/subscribe", bodyJson = """{}"""),
            router.resolveRoute("POST", "/api/v1/boards", bodyJson = """{"title":"t","machine_id":"dev-pc"}"""),
            router.resolveRoute("POST", "/api/v1/conversations/conv%3Adev-pc%3Aconv_1/stop"),
            router.resolveRoute("POST", "/api/v1/conversations/conv%3Adev-pc%3Aconv_1/prompt-response", bodyJson = """{"choice":"ok"}"""),
            router.resolveRoute("POST", "/api/v1/remote/session/prepare", bodyJson = """{"device_id":"dev_dev-pc"}"""),
            router.resolveRoute("POST", "/api/v1/remote/clipboard", bodyJson = """{"machine_id":"dev-pc","text":"abc"}"""),
            router.resolveRoute("POST", "/api/v1/terminal/open", bodyJson = """{"device_id":"dev_dev-pc"}"""),
            router.resolveRoute("POST", "/api/v1/ssh/prepare", bodyJson = """{"machine_id":"dev-pc"}"""),
            router.resolveRoute("POST", "/api/v1/remote/ssh/prepare", bodyJson = """{"device_id":"dev_dev-pc"}"""),
            router.resolveRoute("POST", "/api/v1/adb/respond", bodyJson = """{"device_id":"dev_dev-pc"}"""),
            router.resolveRoute("GET", "/api/v1/terminal/poll?device_id=dev_dev-pc"),
        )
        for (decision in pinnedCases) {
            assertTrue("Expected OfflineTarget but got $decision", decision is BridgeRouteDecision.OfflineTarget)
            val off = decision as BridgeRouteDecision.OfflineTarget
            assertEquals("dev-pc", off.targetMachine)
            assertEquals(listOf("train-pc"), off.onlineMachines)
        }

        // 2. Machine-agnostic routes MUST fail over cleanly to live train-pc.
        val failoverCases = listOf(
            router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"owner:transfer","body":"file"}"""),
            router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"owner:inbox","body":"note"}"""),
            router.resolveRoute("POST", "/api/v1/files/upload", query = mapOf("scope" to "transfer")),
            router.resolveRoute("GET", "/api/v1/status"),
            router.resolveRoute("GET", "/api/v1/directory"),
            router.resolveRoute("GET", "/api/v1/contacts"),
            router.resolveRoute("GET", "/api/v1/bootstrap"),
            router.resolveRoute("GET", "/api/v1/profile"),
            router.resolveRoute("PUT", "/api/v1/profile/sync", bodyJson = """{"nick":"a"}"""),
            router.resolveRoute("GET", "/api/v1/stickers"),
            router.resolveRoute("GET", "/api/v1/messages", query = mapOf("entity_id" to "conv:dev-pc:conv_1")),
            router.resolveRoute("GET", "/api/v1/messages/search", query = mapOf("q" to "test")),
            router.resolveRoute("GET", "/api/v1/conversations/search", query = mapOf("q" to "test")),
            router.resolveRoute("GET", "/api/v1/transfer/items"),
            router.resolveRoute("DELETE", "/api/v1/transfer/files/f_abc12345"),
            router.resolveRoute("POST", "/api/v1/conversations/conv%3Adev-pc%3Aconv_1/read", bodyJson = """{}"""),
            router.resolveRoute("POST", "/api/v1/conversations/conv%3Adev-pc%3Aconv_1/mute", bodyJson = """{"muted":true}"""),
            router.resolveRoute("POST", "/api/v1/sync"),
            router.resolveRoute("GET", "/api/v1/commands", query = mapOf("entity_id" to "conv:dev-pc:conv_1")),
            router.resolveRoute("POST", "/api/v1/diagnostics/client-logs", bodyJson = """{}"""),
            router.resolveRoute("GET", "/api/v1/storage/stats"),
            router.resolveRoute("POST", "/api/v1/storage/clear-cache"),
            router.resolveRoute("GET", "/api/v1/remote/devices"),
            router.resolveRoute("GET", "/api/v1/remote/devices/dev_dev-pc/wallpaper"),
            router.resolveRoute("GET", "/api/v1/bundles/b_1/entries/doc.pdf"),
            router.resolveRoute("POST", "/api/v1/files/f_abc12345/export-bundle"),
            router.resolveRoute("GET", "/api/v1/boards/dev-pc/board_1/posts"),
            router.resolveRoute("GET", "/api/v1/boards/dev-pc/board_1/members"),
        )
        for (decision in failoverCases) {
            assertTrue("Expected RouteTo(train-pc) but got $decision", decision is BridgeRouteDecision.RouteTo)
            val route = decision as BridgeRouteDecision.RouteTo
            assertEquals("P_train", route.peer.peerId)
            assertEquals("L_catlink_rpc:train-pc", route.targetRpcEntity)
        }

        // When dev-pc comes online, GET /api/v1/boards/dev-pc/b1/posts prefers dev-pc with train-pc as fallback.
        router.applyPeerPresence(
            gen,
            presenceFrame("P_dev", "dev-pc", true, rpcEntities = listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc"), observedAtMs = 301_000L),
        )
        val boardRead = router.resolveRoute("GET", "/api/v1/boards/dev-pc/board_1/posts") as BridgeRouteDecision.RouteTo
        assertEquals("P_dev", boardRead.peer.peerId)
        assertEquals("L_catlink_rpc:dev-pc", boardRead.targetRpcEntity)
        assertEquals(listOf("P_train"), boardRead.fallbackPeers.map { it.peerId })
    }

    @Test
    fun pinnedHeaderValidationRejectsInjectionAndNeverSynthesizesRawEntity() {
        val router = RelayBridgeRouter(nowMsProvider = { 400_000L })
        val gen = router.beginNewConnection()
        val authOk = JSONObject().put(
            "online_peers",
            JSONArray().put(peerJson("P_dev", "dev-pc", "machine", listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc")))
        )
        router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)

        val invalidHeaders = listOf(
            "dev pc",
            "dev:pc",
            "../dev-pc",
            "..",
            ".",
            "L_catlink_rpc:dev-pc",
            "dev-pc\nX-Injected: 1",
            "a".repeat(65),
        )
        for (bad in invalidHeaders) {
            val d = router.resolveRoute("GET", "/api/v1/status", pinnedMachineHeader = bad)
            assertTrue("Header '$bad' must return InvalidTarget", d is BridgeRouteDecision.InvalidTarget)
            assertEquals(400, router.httpStatusForDecision(d))
            val env = JSONObject(router.buildOfflineEnvelopeJson(d))
            assertEquals(RelayBridgeRouter.ERR_INVALID_TARGET_MACHINE, env.getString("error_code"))
        }

        // Valid syntax but absent from authenticated peer table MUST return OfflineTarget (never synthesize raw entity).
        val absent = router.resolveRoute("POST", "/api/v1/files/upload", pinnedMachineHeader = "unregistered-node")
        assertTrue(absent is BridgeRouteDecision.OfflineTarget)
        assertEquals("unregistered-node", (absent as BridgeRouteDecision.OfflineTarget).targetMachine)
    }

    @Test
    fun primaryPreferenceExactEntityPinningAndTemporaryFailureBackoff() {
        var now = 500_000L
        val router = RelayBridgeRouter(nowMsProvider = { now })
        val gen = router.beginNewConnection()

        val authOk = JSONObject().put(
            "online_peers",
            JSONArray()
                .put(peerJson("P_train", "train-pc", "machine", listOf("L_catlink_rpc:train-pc")))
                .put(peerJson("P_dev", "dev-pc", "machine", listOf("L_catlink_rpc", "L_catlink_rpc:dev-pc")))
        )
        router.applyAuthOk(gen, listOf("presence_online_peers_v1"), authOk)

        // Primary dev-pc wins by default, pinned to its exact machine entity L_catlink_rpc:dev-pc.
        val r1 = router.resolveRoute("GET", "/api/v1/status") as BridgeRouteDecision.RouteTo
        assertEquals("P_dev", r1.peer.peerId)
        assertEquals("L_catlink_rpc:dev-pc", r1.targetRpcEntity)
        assertEquals(listOf("P_train"), r1.fallbackPeers.map { it.peerId })

        // Demoting dev-pc temporarily routes to healthy train-pc.
        router.recordTemporaryFailure("P_dev")
        assertTrue(router.isInTemporaryFailureCooldown("P_dev"))
        val r2 = router.resolveRoute("GET", "/api/v1/status") as BridgeRouteDecision.RouteTo
        assertEquals("P_train", r2.peer.peerId)
        assertEquals("L_catlink_rpc:train-pc", r2.targetRpcEntity)
        assertEquals(listOf("P_dev"), r2.fallbackPeers.map { it.peerId })

        // Demoting all online peers still falls back rather than starving traffic.
        router.recordTemporaryFailure("P_train")
        val r3 = router.resolveRoute("GET", "/api/v1/status") as BridgeRouteDecision.RouteTo
        assertEquals("P_dev", r3.peer.peerId)
        assertEquals(listOf("P_train"), r3.fallbackPeers.map { it.peerId })

        // Explicit clear restores dev-pc immediately.
        router.clearTemporaryFailure("P_dev")
        assertFalse(router.isInTemporaryFailureCooldown("P_dev"))
        val r4 = router.resolveRoute("GET", "/api/v1/status") as BridgeRouteDecision.RouteTo
        assertEquals("P_dev", r4.peer.peerId)

        // Cooldown expires automatically after 15s.
        router.recordTemporaryFailure("P_dev")
        now += RelayBridgeRouter.DEFAULT_TEMP_FAILURE_COOLDOWN_MS
        assertFalse(router.isInTemporaryFailureCooldown("P_dev"))
        assertFalse(router.isInTemporaryFailureCooldown("P_train"))

        // Snapshot JSON carries authoritative flag, generation, online_machines, and online_peers.
        val snap = JSONObject(router.buildOnlineSnapshotJson())
        assertTrue(snap.getBoolean("authoritative"))
        assertEquals(gen, snap.getLong("generation"))
        assertEquals("cloud_5g", snap.getString("source"))
        assertEquals(2, snap.getJSONArray("online_machines").length())
        assertEquals(2, snap.getJSONArray("online_peers").length())

        // Legacy primary peer subscribing only to bare L_catlink_rpc selects L_catlink_rpc cleanly.
        val genLegacyPeer = router.beginNewConnection()
        val legacyPrimaryAuth = JSONObject().put(
            "online_peers",
            JSONArray().put(peerJson("P_old_primary", "legacy-pc", "machine", listOf("L_catlink_rpc")))
        )
        router.applyAuthOk(genLegacyPeer, listOf("presence_online_peers_v1"), legacyPrimaryAuth)
        val rLegacyPeer = router.resolveRoute("POST", "/api/v1/messages", bodyJson = """{"target_entity":"conv:legacy-pc:1"}""") as BridgeRouteDecision.RouteTo
        assertEquals("L_catlink_rpc", rLegacyPeer.targetRpcEntity)
        assertNotNull(router.buildMachinePresenceEventJson("legacy-pc", true))
    }
}
