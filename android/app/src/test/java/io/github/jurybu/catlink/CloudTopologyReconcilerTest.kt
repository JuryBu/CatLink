package io.github.jurybu.catlink

import io.github.jurybu.catlink.social.SocialRelayEndpoint
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CloudTopologyReconcilerTest {

    @Test
    fun verifyClusterManifest_matchesRustAndNodeCrossLanguageGoldenVectors() {
        val secret = "cluster-sec-v180"

        // Golden vector #1 from mcps/cloud-relay/relay-server/src/crypto.rs:521-557
        val manifestNew = JSONObject(
            """
            {
              "epoch": 7,
              "updated_at_ms": 1796500000000,
              "nodes": [
                {
                  "node_id": "node-dyn",
                  "endpoints": [
                    {
                      "host": "198.51.100.10",
                      "port": 443,
                      "high_bandwidth": true,
                      "servername": "catrelay-v1.internal"
                    }
                  ],
                  "cert_sha256": "${"a".repeat(64)}",
                  "state": "ACTIVE",
                  "priority": 120,
                  "remote_relay": {
                    "port": 8443,
                    "sni": "catremote-v1.internal",
                    "cert_sha256": "${"b".repeat(64)}"
                  }
                }
              ],
              "entities": {
                "P_owner": { "pin_verifier_hash": null }
              },
              "tombstones": [],
              "signature_hmac": "8603c26d4af203cf09a06f9fb73281f1e8f9341972017dc57ad42cf904700dcf"
            }
            """.trimIndent()
        )
        assertEquals(
            "8603c26d4af203cf09a06f9fb73281f1e8f9341972017dc57ad42cf904700dcf",
            CloudTopologyReconciler.computeManifestHmac(secret, 7L, manifestNew),
        )
        assertTrue(CloudTopologyReconciler.verifyClusterManifest(secret, manifestNew))

        // Tampering with any node host/cert must fail verification
        val tampered = JSONObject(manifestNew.toString())
        tampered.getJSONArray("nodes").getJSONObject(0).put("priority", 121)
        assertFalse(CloudTopologyReconciler.verifyClusterManifest(secret, tampered))
        assertFalse(CloudTopologyReconciler.verifyClusterManifest("wrong-secret", manifestNew))

        // Golden vector #2 (null servername & null remote_relay must be omitted before HMAC)
        val manifestLegacy = JSONObject(
            """
            {
              "epoch": 7,
              "updated_at_ms": 1796500000000,
              "nodes": [
                {
                  "node_id": "node-legacy",
                  "endpoints": [
                    {
                      "host": "198.51.100.20",
                      "port": 80,
                      "high_bandwidth": false,
                      "servername": null
                    }
                  ],
                  "cert_sha256": "${"c".repeat(64)}",
                  "state": "ACTIVE",
                  "priority": 100,
                  "remote_relay": null
                }
              ],
              "entities": {},
              "tombstones": [],
              "signature_hmac": "f7e5248dd2157f633ba0c13e760dff1eb5bc3908bebbe794811175ea4a489ff2"
            }
            """.trimIndent()
        )
        assertEquals(
            "f7e5248dd2157f633ba0c13e760dff1eb5bc3908bebbe794811175ea4a489ff2",
            CloudTopologyReconciler.computeManifestHmac(secret, 7L, manifestLegacy),
        )
        assertTrue(CloudTopologyReconciler.verifyClusterManifest(secret, manifestLegacy))
    }

    @Test
    fun hotAddDrainAndRetireDrill_zeroJankWhenStayingOnHealthyAndFastSwitchOnDrain() {
        val secret = "drill-cluster-secret"
        val certSh = "1".repeat(64)
        val certHz1 = "2".repeat(64)
        val certHz2 = "3".repeat(64)

        fun buildSignedManifest(epoch: Long, nodes: List<JSONObject>): JSONObject {
            val mf = JSONObject()
                .put("epoch", epoch)
                .put("updated_at_ms", 1_797_000_000_000L + epoch * 1000L)
                .put("nodes", JSONArray(nodes))
                .put("entities", JSONObject().put("P_owner", JSONObject().put("pin_verifier_hash", JSONObject.NULL)))
                .put("tombstones", JSONArray())
            val sig = CloudTopologyReconciler.computeManifestHmac(secret, epoch, mf)
            mf.put("signature_hmac", sig)
            return mf
        }

        fun nodeJson(id: String, host: String, cert: String, state: String, priority: Int): JSONObject =
            JSONObject()
                .put("node_id", id)
                .put(
                    "endpoints",
                    JSONArray()
                        .put(JSONObject().put("host", host).put("port", 80).put("high_bandwidth", false))
                        .put(
                            JSONObject()
                                .put("host", host)
                                .put("port", 443)
                                .put("high_bandwidth", true)
                                .put("servername", "catrelay-v1.internal")
                        )
                )
                .put("cert_sha256", cert)
                .put("state", state)
                .put("priority", priority)

        // Initial config with LAN HTTP + old sh-1 & hz-1 (RFC5737 test IP)
        val lanEp = RelayEndpoint(url = "https://192.0.2.10:19843", certSha256 = "9".repeat(64), label = "LAN", mode = "http")
        val initialCfg = ConnectionConfig(
            endpoints = listOf(
                lanEp,
                RelayEndpoint("tls://198.51.100.1:443", "catrelay-v1.internal", certSh, "node-sh-1", "cloud_rpc", "node-sh-1"),
                RelayEndpoint("tls://198.51.100.2:443", "catrelay-v1.internal", certHz1, "node-hz-1", "cloud_rpc", "node-hz-1"),
            ),
            authToken = "tok-123",
            clusterSecret = secret,
            manifestEpoch = 1L,
        )

        // Stage 1: Hot-add node-hz-2 (epoch 2). Phone is currently connected to node-hz-1 (still ACTIVE).
        val mf2 = buildSignedManifest(
            2L,
            listOf(
                nodeJson("node-sh-1", "198.51.100.1", certSh, "ACTIVE", 120),
                nodeJson("node-hz-1", "198.51.100.2", certHz1, "ACTIVE", 110),
                nodeJson("node-hz-2", "198.51.100.3", certHz2, "ACTIVE", 115),
            ),
        )
        assertTrue(CloudTopologyReconciler.verifyClusterManifest(secret, mf2))
        val ex2 = CloudTopologyReconciler.extractCloudRpcEndpointsFromManifest(mf2)
        assertNotNull(ex2)
        assertEquals(listOf("node-sh-1", "node-hz-2", "node-hz-1"), ex2!!.activeEndpoints.map { it.nodeId })
        assertTrue(ex2.activeEndpoints.all { it.url.endsWith(":443") })

        val merged2 = CloudTopologyReconciler.mergeCloudRpcEndpointsIntoConfig(
            existing = initialCfg,
            newCloudEndpoints = ex2.activeEndpoints,
            manifestEpoch = ex2.epoch,
            manifestSignatureHmac = ex2.signatureHmac,
        )
        assertTrue(merged2.endpointsChanged)
        assertEquals(1, merged2.config.httpEndpoints().size)
        assertEquals(lanEp.url, merged2.config.httpEndpoints()[0].url)
        assertEquals(3, merged2.config.cloudRpcEndpoints().size)
        assertEquals(2L, merged2.config.manifestEpoch)

        val driftWhileHealthy = CloudTopologyReconciler.computeEndpointDriftDecision(
            currentEndpoints = initialCfg.cloudRpcEndpoints(),
            newEndpoints = ex2.activeEndpoints,
            isConnected = true,
            activeNodeId = "node-hz-1",
            activeEndpointUrl = "tls://198.51.100.2:443",
            drainingNodeIds = ex2.drainingNodeIds,
        )
        assertTrue(driftWhileHealthy.endpointsChanged)
        assertFalse("Must NOT drop healthy active socket when only adding new sibling node", driftWhileHealthy.shouldReconnectNow)
        assertEquals(2, driftWhileHealthy.preferredIndex)

        // Stage 2: Drain node-hz-1 (epoch 3). Phone is currently connected to node-hz-1 -> must hot-switch immediately!
        val mf3 = buildSignedManifest(
            3L,
            listOf(
                nodeJson("node-sh-1", "198.51.100.1", certSh, "ACTIVE", 120),
                nodeJson("node-hz-1", "198.51.100.2", certHz1, "DRAINING", 110),
                nodeJson("node-hz-2", "198.51.100.3", certHz2, "ACTIVE", 115),
            ),
        )
        val ex3 = CloudTopologyReconciler.extractCloudRpcEndpointsFromManifest(mf3)!!
        assertEquals(listOf("node-sh-1", "node-hz-2"), ex3.activeEndpoints.map { it.nodeId })
        assertEquals(setOf("node-hz-1"), ex3.drainingNodeIds)

        val driftOnDrain = CloudTopologyReconciler.computeEndpointDriftDecision(
            currentEndpoints = ex2.activeEndpoints,
            newEndpoints = ex3.activeEndpoints,
            isConnected = true,
            activeNodeId = "node-hz-1",
            activeEndpointUrl = "tls://198.51.100.2:443",
            drainingNodeIds = ex3.drainingNodeIds,
        )
        assertTrue(driftOnDrain.endpointsChanged)
        assertTrue("Must hot-switch immediately when active node enters DRAINING", driftOnDrain.shouldReconnectNow)
        assertEquals("active_node_draining", driftOnDrain.reason)
        assertEquals(0, driftOnDrain.preferredIndex)

        // Stage 3: Retire node-hz-1 (epoch 4). Phone is now on node-hz-2 -> stay connected zero-jank!
        val mf4 = buildSignedManifest(
            4L,
            listOf(
                nodeJson("node-sh-1", "198.51.100.1", certSh, "ACTIVE", 120),
                nodeJson("node-hz-1", "198.51.100.2", certHz1, "RETIRED", 110),
                nodeJson("node-hz-2", "198.51.100.3", certHz2, "ACTIVE", 115),
            ),
        )
        val ex4 = CloudTopologyReconciler.extractCloudRpcEndpointsFromManifest(mf4)!!
        assertEquals(listOf("node-sh-1", "node-hz-2"), ex4.activeEndpoints.map { it.nodeId })
        assertEquals(setOf("node-hz-1"), ex4.retiredNodeIds)
        val driftOnRetireWhileOnHz2 = CloudTopologyReconciler.computeEndpointDriftDecision(
            currentEndpoints = ex3.activeEndpoints,
            newEndpoints = ex4.activeEndpoints,
            isConnected = true,
            activeNodeId = "node-hz-2",
            activeEndpointUrl = "tls://198.51.100.3:443",
            drainingNodeIds = ex4.drainingNodeIds,
        )
        assertFalse(driftOnRetireWhileOnHz2.shouldReconnectNow)
    }

    @Test
    fun certRotationOnActiveNodeTriggersReconnect_andSocialRelayConversionRoundTrips() {
        val oldCert = "a".repeat(64)
        val newCert = "b".repeat(64)
        val cur = listOf(
            RelayEndpoint("tls://198.51.100.1:443", "catrelay-v1.internal", oldCert, "node-sh-1", "cloud_rpc", "node-sh-1"),
        )
        val rotated = listOf(
            RelayEndpoint("tls://198.51.100.1:443", "catrelay-v1.internal", newCert, "node-sh-1", "cloud_rpc", "node-sh-1"),
        )
        val decision = CloudTopologyReconciler.computeEndpointDriftDecision(
            currentEndpoints = cur,
            newEndpoints = rotated,
            isConnected = true,
            activeNodeId = "node-sh-1",
            activeEndpointUrl = "tls://198.51.100.1:443",
        )
        assertTrue(decision.endpointsChanged)
        assertTrue(decision.shouldReconnectNow)
        assertEquals("active_endpoint_rotated", decision.reason)

        val socialRelays = listOf(
            SocialRelayEndpoint("node-sh-1", "198.51.100.1", 443, newCert, "catrelay-v1.internal"),
            SocialRelayEndpoint("node-hz-2", "198.51.100.3", 443, "c".repeat(64), "catrelay-v1.internal"),
        )
        val cloudEps = CloudTopologyReconciler.extractCloudRpcEndpointsFromSocialRelays(socialRelays)
        assertEquals(2, cloudEps.size)
        assertEquals("tls://198.51.100.1:443", cloudEps[0].url)
        val back = CloudTopologyReconciler.extractSocialRelaysFromCloudEndpoints(cloudEps)
        assertEquals(socialRelays, back)
    }

    @Test
    fun legacyHttpsPairingVsTlsTopology_zeroJankAndStrictEpochAndIpv6Normalization() {
        val certSh = "a".repeat(64)
        val legacyPaired = listOf(
            RelayEndpoint("https://198.51.100.1:443", "catrelay-v1.internal", certSh, "node-sh-1", "cloud_rpc", "node-sh-1"),
        )
        val manifestTls = listOf(
            RelayEndpoint("tls://198.51.100.1:443", "catrelay-v1.internal", certSh, "node-sh-1", "cloud_rpc", "node-sh-1"),
        )
        // Scheme difference https:// vs tls:// must NEVER cause unnecessary reconnect jank on upgrade
        assertTrue(CloudTopologyReconciler.isSameCloudEndpointList(legacyPaired, manifestTls))
        val drift = CloudTopologyReconciler.computeEndpointDriftDecision(
            currentEndpoints = legacyPaired,
            newEndpoints = manifestTls,
            isConnected = true,
            activeNodeId = "node-sh-1",
            activeEndpointUrl = "https://198.51.100.1:443",
        )
        assertFalse(drift.endpointsChanged)
        assertFalse(drift.shouldReconnectNow)

        // Fractional BigDecimal epoch must be rejected strictly
        val badEpochObj = JSONObject().put("epoch", java.math.BigDecimal("7.0000000000000001"))
        assertEquals(null, CloudTopologyReconciler.parseValidManifestEpoch(badEpochObj))
        val okEpochObj = JSONObject().put("epoch", java.math.BigDecimal("12"))
        assertEquals(12L, CloudTopologyReconciler.parseValidManifestEpoch(okEpochObj))

        // IPv6 host bracket stripping on round-trip
        val ipv6Ep = RelayEndpoint("tls://[2001:db8::1]:443", "catrelay-v1.internal", certSh, "node-v6", "cloud_rpc", "node-v6")
        val converted = CloudTopologyReconciler.extractSocialRelaysFromCloudEndpoints(listOf(ipv6Ep))
        assertEquals(1, converted.size)
        assertEquals("2001:db8::1", converted[0].host)
    }
}
