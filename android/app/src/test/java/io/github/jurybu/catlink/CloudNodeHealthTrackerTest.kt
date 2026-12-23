package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

class CloudNodeHealthTrackerTest {

    private val epSh = RelayEndpoint(
        url = "https://198.51.100.10:443",
        sni = "catrelay-v1.internal",
        label = "上海云",
        mode = "cloud_rpc",
        nodeId = "aliyun-sh-1",
    )

    private val epHz = RelayEndpoint(
        url = "https://198.51.100.20:443",
        sni = "catrelay-v1.internal",
        label = "杭州云",
        mode = "cloud_rpc",
        nodeId = "aliyun-hz-2",
    )

    private val dualEndpoints = listOf(epSh, epHz)

    @Test
    fun asymmetricBlackhole_consecutiveRpcTimeoutsSwitchImmediatelyFromDegradedCloud() {
        var now = 1_797_000_000_000L
        val tracker = CloudNodeHealthTracker(nowMsProvider = { now })
        val hzKey = tracker.endpointKey(epHz)
        val shKey = tracker.endpointKey(epSh)

        // Phone is stuck on Hangzhou while home PC -> Hangzhou uplink is stalled (phone -> HZ PONG works).
        tracker.onNewConnection(connGen = 10L, nodeKey = hzKey)

        // First read RPC timeout does not trip immediately (tolerates a single slow PC response).
        val first = tracker.recordRpcTimeout(
            connGen = 10L,
            nodeKey = hzKey,
            attemptedPeerCount = 1,
            exhaustedAllOnlinePeers = false,
            endpoints = dualEndpoints,
            rpcLabel = "GET /api/v1/messages",
        )
        assertFalse(first.shouldSwitch)
        assertFalse(tracker.isQuarantined(hzKey))

        // Second consecutive RPC timeout quarantines HZ and switches immediately to SH (index 0).
        val second = tracker.recordRpcTimeout(
            connGen = 10L,
            nodeKey = hzKey,
            attemptedPeerCount = 1,
            exhaustedAllOnlinePeers = false,
            endpoints = dualEndpoints,
            rpcLabel = "GET /api/v1/directory",
        )
        assertTrue(second.shouldSwitch)
        assertEquals(0, second.targetIndex)
        assertEquals(shKey, second.targetNodeKey)
        assertEquals(hzKey, second.quarantinedNodeKey)
        assertEquals(90_000L, second.quarantineDurationMs)
        assertTrue(tracker.isQuarantined(hzKey))

        // Concurrent 3rd timeout arriving 1ms later on the same connGen must be deduplicated.
        val dup = tracker.recordRpcTimeout(
            connGen = 10L,
            nodeKey = hzKey,
            attemptedPeerCount = 1,
            exhaustedAllOnlinePeers = false,
            endpoints = dualEndpoints,
            rpcLabel = "POST /api/v1/files/import-bundle",
        )
        assertFalse(dup.shouldSwitch)
        assertEquals("stale_or_already_switched", dup.reason)

        // After switching to SH, a single success keeps SH healthy and clears any prior strike.
        now += 400L
        tracker.onNewConnection(connGen = 11L, nodeKey = shKey)
        tracker.onBusinessSuccess(connGen = 11L, nodeKey = shKey)
        assertFalse(tracker.isQuarantined(shKey))
        assertTrue(tracker.isQuarantined(hzKey))
    }

    @Test
    fun cloudDirectFrameSuccess_neverResetsRpcTimeoutCounterAndImportBundleTripsImmediately() {
        val tracker = CloudNodeHealthTracker(nowMsProvider = { 1_797_000_000_000L })
        val hzKey = tracker.endpointKey(epHz)
        val shKey = tracker.endpointKey(epSh)

        // Reproduces real 16:51 split-brain photo upload: phone->HZ 0x20/0x22 succeed locally on HZ,
        // then PC-bound import-bundle / RPC times out.
        tracker.onNewConnection(connGen = 15L, nodeKey = hzKey)
        assertFalse(
            tracker.recordRpcTimeout(
                connGen = 15L,
                nodeKey = hzKey,
                attemptedPeerCount = 1,
                exhaustedAllOnlinePeers = false,
                endpoints = dualEndpoints,
                rpcLabel = "GET /api/v1/messages",
            ).shouldSwitch
        )

        // 0x20 and 0x22 succeed locally on HZ -> MUST NOT wipe consecutiveRpcTimeoutsOnConn!
        tracker.onCloudDirectFrameSuccess(connGen = 15L, nodeKey = hzKey)
        tracker.onCloudDirectFrameSuccess(connGen = 15L, nodeKey = hzKey)

        // Next RPC timeout reaches 2/2 and trips immediately.
        val tripped = tracker.recordRpcTimeout(
            connGen = 15L,
            nodeKey = hzKey,
            attemptedPeerCount = 1,
            exhaustedAllOnlinePeers = false,
            endpoints = dualEndpoints,
            rpcLabel = "GET /api/v1/directory",
        )
        assertTrue(tripped.shouldSwitch)
        assertEquals(0, tripped.targetIndex)
        assertEquals(shKey, tripped.targetNodeKey)

        // Even on a fresh connection with 0 prior RPC timeouts, a single import-bundle timeout trips immediately.
        val tracker2 = CloudNodeHealthTracker(nowMsProvider = { 1_797_000_000_000L })
        tracker2.onNewConnection(connGen = 16L, nodeKey = hzKey)
        tracker2.onCloudDirectFrameSuccess(connGen = 16L, nodeKey = hzKey)
        val importTrip = tracker2.recordRpcTimeout(
            connGen = 16L,
            nodeKey = hzKey,
            attemptedPeerCount = 1,
            exhaustedAllOnlinePeers = false,
            endpoints = dualEndpoints,
            rpcLabel = "POST /api/v1/files/import-bundle",
            singleLongOpTrip = true,
        )
        assertTrue(importTrip.shouldSwitch)
        assertEquals(0, importTrip.targetIndex)
        assertTrue(importTrip.reason.startsWith("rpc_long_op_timeout:"))
    }

    @Test
    fun invalidateConnection_blocksStaleTimeoutFromKillingNewCloudHandshake() {
        val tracker = CloudNodeHealthTracker(nowMsProvider = { 1_797_000_000_000L })
        val hzKey = tracker.endpointKey(epHz)

        tracker.onNewConnection(connGen = 10L, nodeKey = hzKey)
        // Cloud A disconnects and Cloud B begins handshake (connGen=11) before AUTH_OK completes
        tracker.invalidateConnection(nextGen = 11L)

        // Delayed timeout callback from Cloud A (connGen=10) arrives during Cloud B handshake
        val staleRpc = tracker.recordRpcTimeout(
            connGen = 10L,
            nodeKey = hzKey,
            attemptedPeerCount = 2,
            exhaustedAllOnlinePeers = true,
            endpoints = dualEndpoints,
        )
        assertFalse(staleRpc.shouldSwitch)
        assertEquals("stale_or_already_switched", staleRpc.reason)

        val staleFrame = tracker.recordCloudDirectFrameTimeout(
            connGen = 10L,
            nodeKey = hzKey,
            endpoints = dualEndpoints,
        )
        assertFalse(staleFrame.shouldSwitch)
        assertEquals("stale_or_already_switched", staleFrame.reason)
    }

    @Test
    fun directCloudFrameTimeout_switchesOnFirstTimeoutAndPreventsPingPongWhenAllQuarantined() {
        var now = 1_797_000_000_000L
        val tracker = CloudNodeHealthTracker(nowMsProvider = { now })
        val hzKey = tracker.endpointKey(epHz)
        val shKey = tracker.endpointKey(epSh)

        // 0x20 BUNDLE_UPLOAD_INIT timeout on HZ switches on the very first occurrence.
        tracker.onNewConnection(connGen = 20L, nodeKey = hzKey)
        val d1 = tracker.recordCloudDirectFrameTimeout(
            connGen = 20L,
            nodeKey = hzKey,
            endpoints = dualEndpoints,
            opLabel = "0x20 BUNDLE_UPLOAD_INIT",
        )
        assertTrue(d1.shouldSwitch)
        assertEquals(0, d1.targetIndex)
        assertEquals(shKey, d1.targetNodeKey)
        assertTrue(tracker.isQuarantined(hzKey))

        // If SH also fails while HZ is still quarantined, do NOT ping-pong back to HZ.
        now += 5_000L
        tracker.onNewConnection(connGen = 21L, nodeKey = shKey)
        val d2 = tracker.recordCloudDirectFrameTimeout(
            connGen = 21L,
            nodeKey = shKey,
            endpoints = dualEndpoints,
            opLabel = "0x20 BUNDLE_UPLOAD_INIT",
        )
        assertFalse(d2.shouldSwitch)
        assertEquals("all_nodes_quarantined", d2.reason)
        assertTrue(tracker.isQuarantined(shKey))

        // After HZ quarantine expires (90s), a subsequent failure on a new SH connection can try HZ again.
        now += 90_000L
        assertFalse(tracker.isQuarantined(hzKey))
        tracker.onNewConnection(connGen = 22L, nodeKey = shKey)
        val d3 = tracker.recordCloudDirectFrameTimeout(
            connGen = 22L,
            nodeKey = shKey,
            endpoints = dualEndpoints,
            opLabel = "0x20 BUNDLE_UPLOAD_INIT",
        )
        assertTrue(d3.shouldSwitch)
        assertEquals(1, d3.targetIndex)
        assertEquals(hzKey, d3.targetNodeKey)
        // SH had a second strike -> doubled backoff (180s)
        assertEquals(180_000L, d3.quarantineDurationMs)
    }

    @Test
    fun multiPeerReadExhaustion_tripsOnFirstCall() {
        val tracker = CloudNodeHealthTracker(nowMsProvider = { 1_000_000L })
        val hzKey = tracker.endpointKey(epHz)

        tracker.onNewConnection(connGen = 30L, nodeKey = hzKey)
        val decision = tracker.recordRpcTimeout(
            connGen = 30L,
            nodeKey = hzKey,
            attemptedPeerCount = 2,
            exhaustedAllOnlinePeers = true,
            endpoints = dualEndpoints,
            rpcLabel = "GET /api/v1/directory",
        )
        assertTrue(decision.shouldSwitch)
        assertEquals(0, decision.targetIndex)
        assertTrue(decision.reason.startsWith("rpc_multi_peer_timeout:"))
    }

    @Test
    fun emptyCloudProbe_switchesOnceToFindLivePcAndStaysQuietWhenAllCloudsEmpty() {
        var now = 2_000_000L
        val tracker = CloudNodeHealthTracker(nowMsProvider = { now })
        val hzKey = tracker.endpointKey(epHz)
        val shKey = tracker.endpointKey(epSh)

        // HZ reports 0 online bridges -> probe switches to SH.
        tracker.onNewConnection(connGen = 40L, nodeKey = hzKey)
        val d1 = tracker.evaluateEmptyCloudFailover(
            connGen = 40L,
            nodeKey = hzKey,
            onlineBridgeCount = 0,
            endpoints = dualEndpoints,
        )
        assertTrue(d1.shouldSwitch)
        assertEquals(0, d1.targetIndex)
        assertEquals(shKey, d1.targetNodeKey)

        // If SH also reports 0 online bridges (all home PCs genuinely powered off), stop switching!
        now += 4_000L
        tracker.onNewConnection(connGen = 41L, nodeKey = shKey)
        val d2 = tracker.evaluateEmptyCloudFailover(
            connGen = 41L,
            nodeKey = shKey,
            onlineBridgeCount = 0,
            endpoints = dualEndpoints,
        )
        assertFalse(d2.shouldSwitch)
        assertEquals("all_nodes_empty_or_quarantined", d2.reason)

        // Once a bridge comes online on SH, empty cooldown is cleared immediately.
        tracker.onOnlinePeersObserved(connGen = 41L, nodeKey = shKey, onlineCount = 1)
        now += 95_000L
        val d3 = tracker.evaluateEmptyCloudFailover(
            connGen = 41L,
            nodeKey = shKey,
            onlineBridgeCount = 1,
            endpoints = dualEndpoints,
        )
        assertFalse(d3.shouldSwitch)
        assertEquals("bridges_online", d3.reason)
    }

    @Test
    fun businessSuccessClearsConsecutiveTimeoutCountAndQuarantine() {
        val tracker = CloudNodeHealthTracker(nowMsProvider = { 3_000_000L })
        val hzKey = tracker.endpointKey(epHz)

        tracker.onNewConnection(connGen = 50L, nodeKey = hzKey)
        assertFalse(
            tracker.recordRpcTimeout(50L, hzKey, 1, false, dualEndpoints).shouldSwitch
        )
        // A successful direct end-to-end PC RPC resets the consecutive timeout counter.
        tracker.onBusinessSuccess(50L, hzKey)
        assertFalse(
            tracker.recordRpcTimeout(50L, hzKey, 1, false, dualEndpoints).shouldSwitch
        )
        assertFalse(tracker.isQuarantined(hzKey))
    }

    @Test
    fun manualReasonDetection_andNetworkChangeEndpointSelection() {
        var now = 4_000_000L
        val tracker = CloudNodeHealthTracker(nowMsProvider = { now })
        val shKey = tracker.endpointKey(epSh)
        val hzKey = tracker.endpointKey(epHz)

        assertTrue(CloudNodeHealthTracker.isManualReconnectReason("manual"))
        assertTrue(CloudNodeHealthTracker.isManualReconnectReason("settings_manual"))
        assertTrue(CloudNodeHealthTracker.isManualReconnectReason("js_manual"))
        assertTrue(CloudNodeHealthTracker.isManualReconnectReason("manual_history_retry"))
        assertTrue(CloudNodeHealthTracker.isManualReconnectReason("force_reconnect"))
        assertFalse(CloudNodeHealthTracker.isManualReconnectReason("net_available"))
        assertFalse(CloudNodeHealthTracker.isManualReconnectReason("net_changed"))
        assertFalse(CloudNodeHealthTracker.isManualReconnectReason("app_foreground"))
        assertFalse(CloudNodeHealthTracker.isManualReconnectReason("service_resume"))

        assertTrue(CloudNodeHealthTracker.isLocalNetworkUnreachableError(NoRouteToHostException("ENETUNREACH")))
        assertTrue(CloudNodeHealthTracker.isLocalNetworkUnreachableError(UnknownHostException("Unable to resolve host")))
        assertTrue(
            CloudNodeHealthTracker.isLocalNetworkUnreachableError(
                IOException("connect failed", SocketException("sendto failed: ENETUNREACH (Network is unreachable)"))
            )
        )
        assertFalse(CloudNodeHealthTracker.isLocalNetworkUnreachableError(SocketTimeoutException("Read timed out")))

        // Quarantine HZ; net_available / net_changed (preferAdvance=false) must pick healthy SH (0).
        tracker.onNewConnection(connGen = 60L, nodeKey = hzKey)
        assertTrue(tracker.recordCloudDirectFrameTimeout(60L, hzKey, dualEndpoints).shouldSwitch)

        val pickedOnNetChange = tracker.pickPreferredEndpointIndex(
            endpoints = dualEndpoints,
            currentIndex = 1,
            currentNodeKey = hzKey,
            preferAdvance = false,
        )
        assertEquals(0, pickedOnNetChange)

        val stayedOnNetChange = tracker.pickPreferredEndpointIndex(
            endpoints = dualEndpoints,
            currentIndex = 0,
            currentNodeKey = shKey,
            preferAdvance = false,
        )
        assertEquals(0, stayedOnNetChange)

        // Manual reconnect (preferAdvance=true) while on SH (0) actively advances to alternative HZ (1).
        val manualAdvanceFromSh = tracker.pickPreferredEndpointIndex(
            endpoints = dualEndpoints,
            currentIndex = 0,
            currentNodeKey = shKey,
            preferAdvance = true,
        )
        assertEquals(1, manualAdvanceFromSh)

        // Prune removed node clears stale quarantine entry while preserving live ones.
        tracker.pruneRemovedEndpoints(listOf(epSh))
        assertFalse(tracker.isQuarantined(hzKey))
        now += 1_000L
        assertEquals(0L, tracker.remainingQuarantineMs(hzKey))
    }
}
