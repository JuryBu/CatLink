package io.github.jurybu.catlink.social

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SocialRelayDeduperTest {

    private val certSh = "a".repeat(64)
    private val certHz = "b".repeat(64)
    private val certNew = "c".repeat(64)

    @Test
    fun skipsSyntheticConfigAliasesWhenCanonicalRelaysAlreadyExist() {
        val existing = listOf(
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("aliyun-hz-1", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )
        val fromCfg = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )

        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        assertTrue("Synthetic duplicates must not be upserted", plan.toUpsert.isEmpty())
        assertTrue(plan.staleNodeIdsToDelete.isEmpty())
        assertEquals(listOf("aliyun-sh-1", "aliyun-hz-1"), plan.effectiveRelays.map { it.nodeId })
    }

    @Test
    fun purgesExistingSyntheticGhostRowsShadowedByCanonicalNodes() {
        val existing = listOf(
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("aliyun-hz-1", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 80, certHz, "catrelay-v1.internal"),
        )
        val fromCfg = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )

        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        assertTrue(plan.toUpsert.isEmpty())
        assertEquals(listOf("cloud-node-1", "cloud-node-2"), plan.staleNodeIdsToDelete)
        assertEquals(listOf("aliyun-sh-1", "aliyun-hz-1"), plan.effectiveRelays.map { it.nodeId })
    }

    @Test
    fun retainsBootstrapSyntheticRelaysOnFreshInstallBeforeTopologyArrives() {
        val fromCfg = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )

        val plan = SocialRelayDeduper.planMerge(existingRelays = emptyList(), configRelays = fromCfg)
        assertEquals(2, plan.toUpsert.size)
        assertTrue(plan.staleNodeIdsToDelete.isEmpty())
        assertEquals(listOf("cloud-node-1", "cloud-node-2"), plan.effectiveRelays.map { it.nodeId })
    }

    @Test
    fun keepsNewDistinctRelayAndPreventsPort443To80Downgrade() {
        val existing = listOf(
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
        )
        val fromCfg = listOf(
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 80, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "192.0.2.30", 443, certNew, "catrelay-v1.internal"),
        )

        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        assertEquals(listOf("cloud-node-2"), plan.toUpsert.map { it.nodeId })
        assertEquals(443, plan.effectiveRelays.first { it.nodeId == "aliyun-sh-1" }.port)
        assertEquals(listOf("aliyun-sh-1", "cloud-node-2"), plan.effectiveRelays.map { it.nodeId })
    }

    @Test
    fun deduplicateForWireDropsShadowedSyntheticAliases() {
        val dirty = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("aliyun-hz-1", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )
        val clean = SocialRelayDeduper.deduplicateForWire(dirty)
        assertEquals(listOf("aliyun-sh-1", "aliyun-hz-1"), clean.map { it.nodeId })
        assertTrue(SocialRelayDeduper.isSyntheticNodeId("cloud-node-1"))
        assertFalse(SocialRelayDeduper.isSyntheticNodeId("aliyun-sh-1"))
    }

    @Test
    fun allowsPortUpgradeOrMigrationOnSameHostAndCert() {
        val existing = listOf(
            SocialRelayEndpoint("aliyun-sh-1", "198.51.100.10", 80, certSh, "catrelay-v1.internal"),
        )
        val fromCfg = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
        )
        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        assertEquals(listOf("cloud-node-1"), plan.toUpsert.map { it.nodeId })
        assertTrue(plan.effectiveRelays.any { it.port == 443 })
    }

    @Test
    fun replacingAndReorderingSyntheticSlotsDoesNotDropValidNodes() {
        val existing = listOf(
            SocialRelayEndpoint("cloud-node-1", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "203.0.113.20", 443, certHz, "catrelay-v1.internal"),
        )
        // User swaps in a new node at slot 1 and shifts HostA to slot 2
        val fromCfg = listOf(
            SocialRelayEndpoint("cloud-node-1", "192.0.2.30", 443, certNew, "catrelay-v1.internal"),
            SocialRelayEndpoint("cloud-node-2", "198.51.100.10", 443, certSh, "catrelay-v1.internal"),
        )
        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        val hosts = plan.effectiveRelays.map { it.host }.toSet()
        assertEquals(setOf("192.0.2.30", "198.51.100.10"), hosts)
    }
}
