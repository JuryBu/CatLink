package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.ConnectionConfig
import java.util.Locale

/**
 * Pure JVM helper for deduplicating configured bootstrap relays (`cloud-node-1`, `cloud-node-2`)
 * against authoritative topology-discovered relay nodes (`aliyun-sh-1`, `aliyun-hz-1`).
 *
 * Without physical `(host, port, certSha256)` deduplication, re-merging local pairing config
 * into `social_relays` injects synthetic `cloud-node-*` rows alongside canonical node IDs,
 * causing `SocialWireClient` to open duplicate TLS connections every 5s only for the server's
 * `public_topology` to immediately close them in an endless reconnect loop.
 */
object SocialRelayDeduper {

    private val SYNTHETIC_NODE_ID_REGEX = Regex("^cloud-node-\\d+$", RegexOption.IGNORE_CASE)

    data class RelayMergePlan(
        val toUpsert: List<SocialRelayEndpoint>,
        val staleNodeIdsToDelete: List<String>,
        val effectiveRelays: List<SocialRelayEndpoint>,
    )

    fun isSyntheticNodeId(nodeId: String?): Boolean =
        SYNTHETIC_NODE_ID_REGEX.matches(nodeId?.trim().orEmpty())

    private fun normalizedHost(host: String): String = host.trim().lowercase(Locale.ROOT)

    private fun normalizedCert(certSha256: String): String =
        ConnectionConfig.normalizeSha256(certSha256)

    private fun normalizedSni(sni: String): String =
        sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }.lowercase(Locale.ROOT)

    private fun exactEndpointKey(ep: SocialRelayEndpoint): String =
        "${normalizedHost(ep.host)}:${ep.port}:${normalizedCert(ep.certSha256)}"

    private fun hostCertKey(ep: SocialRelayEndpoint): String =
        "${normalizedHost(ep.host)}:${normalizedCert(ep.certSha256)}"

    private fun isValidEndpoint(ep: SocialRelayEndpoint): Boolean =
        ep.nodeId.isNotBlank() &&
            ep.host.isNotBlank() &&
            ep.port in 1..65535 &&
            normalizedCert(ep.certSha256).length == 64

    private fun isSameNormalized(a: SocialRelayEndpoint, b: SocialRelayEndpoint): Boolean =
        a.nodeId == b.nodeId &&
            normalizedHost(a.host) == normalizedHost(b.host) &&
            a.port == b.port &&
            normalizedCert(a.certSha256) == normalizedCert(b.certSha256) &&
            normalizedSni(a.sni) == normalizedSni(b.sni)

    private fun isPortDowngradeOnly(existing: SocialRelayEndpoint, candidate: SocialRelayEndpoint): Boolean =
        normalizedHost(existing.host) == normalizedHost(candidate.host) &&
            normalizedCert(existing.certSha256) == normalizedCert(candidate.certSha256) &&
            existing.port == 443 &&
            candidate.port == 80

    /**
     * Reconciles persisted relays ([existingRelays]) with config-derived relays ([configRelays]).
     *
     * Rules:
     * 1. Canonical (non-synthetic) node IDs win over synthetic `cloud-node-*` aliases pointing to
     *    the exact same `(host, port, certSha256)` or downgrading `443 -> 80` on the same
     *    `(host, certSha256)`, while still allowing deliberate port upgrades/migrations (e.g. `80 -> 443`
     *    or `443 -> 8443`).
     * 2. Existing synthetic ghost rows shadowed by a canonical node are scheduled for deletion
     *    so the SQLite `social_relays` table heals permanently.
     * 3. Config entries already covered by an identical existing node (or only downgrading `443 -> 80`)
     *    are skipped from [RelayMergePlan.toUpsert] to avoid redundant SQLite write churn.
     * 4. Reordering/replacing synthetic slots recalculates active keys from live [effectiveById]
     *    entries so valid nodes shifted to another slot are never dropped.
     */
    fun planMerge(
        existingRelays: List<SocialRelayEndpoint>,
        configRelays: List<SocialRelayEndpoint>,
    ): RelayMergePlan {
        val validExisting = existingRelays.filter { isValidEndpoint(it) }
        val validConfig = configRelays.filter { isValidEndpoint(it) }

        val canonicalExactKeys = HashSet<String>()
        val canonical443HostCertKeys = HashSet<String>()

        for (ep in validExisting) {
            if (!isSyntheticNodeId(ep.nodeId)) {
                canonicalExactKeys.add(exactEndpointKey(ep))
                if (ep.port == 443) {
                    canonical443HostCertKeys.add(hostCertKey(ep))
                }
            }
        }
        for (ep in validConfig) {
            if (!isSyntheticNodeId(ep.nodeId)) {
                canonicalExactKeys.add(exactEndpointKey(ep))
                if (ep.port == 443) {
                    canonical443HostCertKeys.add(hostCertKey(ep))
                }
            }
        }

        // Identify ghost synthetic rows in existing DB shadowed by a canonical node
        val staleDeleteIds = ArrayList<String>()
        val keptExisting = ArrayList<SocialRelayEndpoint>()
        val seenExistingExact = HashSet<String>()
        for (ep in validExisting) {
            val exactKey = exactEndpointKey(ep)
            val hcKey = hostCertKey(ep)
            val shadowedByCanonical = isSyntheticNodeId(ep.nodeId) && (
                exactKey in canonicalExactKeys ||
                    (ep.port == 80 && hcKey in canonical443HostCertKeys)
                )
            if (shadowedByCanonical) {
                staleDeleteIds.add(ep.nodeId)
                continue
            }
            if (isSyntheticNodeId(ep.nodeId) && !seenExistingExact.add(exactKey)) {
                staleDeleteIds.add(ep.nodeId)
                continue
            }
            seenExistingExact.add(exactKey)
            keptExisting.add(ep)
        }

        val effectiveById = LinkedHashMap<String, SocialRelayEndpoint>()
        for (ep in keptExisting) {
            effectiveById[ep.nodeId] = ep
        }

        fun isCoveredInEffective(cand: SocialRelayEndpoint): Boolean {
            val candExact = exactEndpointKey(cand)
            val candHc = hostCertKey(cand)
            for (cur in effectiveById.values) {
                if (cur.nodeId == cand.nodeId) continue
                if (exactEndpointKey(cur) == candExact) return true
                if (cand.port == 80 && cur.port == 443 && hostCertKey(cur) == candHc) return true
            }
            return false
        }

        val toUpsert = ArrayList<SocialRelayEndpoint>()
        for (cand in validConfig) {
            val exactKey = exactEndpointKey(cand)
            val hcKey = hostCertKey(cand)
            val synthetic = isSyntheticNodeId(cand.nodeId)

            if (synthetic) {
                if (exactKey in canonicalExactKeys ||
                    (cand.port == 80 && hcKey in canonical443HostCertKeys) ||
                    isCoveredInEffective(cand)
                ) {
                    continue
                }
            }

            val prevSameId = effectiveById[cand.nodeId]
            if (prevSameId != null) {
                if (isSameNormalized(prevSameId, cand) || isPortDowngradeOnly(prevSameId, cand)) {
                    continue
                }
            } else if (cand.port == 80 && isCoveredInEffective(cand)) {
                continue
            }

            effectiveById[cand.nodeId] = cand
            toUpsert.add(cand)
        }

        return RelayMergePlan(
            toUpsert = toUpsert,
            staleNodeIdsToDelete = staleDeleteIds.distinct(),
            effectiveRelays = deduplicateForWire(effectiveById.values.toList()),
        )
    }

    /**
     * Final defensive deduplication before opening TLS sessions in [SocialWireClient.updateRelays].
     * Ensures two node IDs targeting the exact same `(host, port, certSha256)` (or a synthetic
     * port-80 alias shadowed by a canonical port-443 node) never open duplicate sockets.
     */
    fun deduplicateForWire(relays: List<SocialRelayEndpoint>): List<SocialRelayEndpoint> {
        if (relays.size <= 1) return relays.filter { isValidEndpoint(it) }
        val valid = relays.filter { isValidEndpoint(it) }
        val canonicalExact = HashSet<String>()
        val canonical443Hc = HashSet<String>()
        for (ep in valid) {
            if (!isSyntheticNodeId(ep.nodeId)) {
                canonicalExact.add(exactEndpointKey(ep))
                if (ep.port == 443) {
                    canonical443Hc.add(hostCertKey(ep))
                }
            }
        }
        val out = ArrayList<SocialRelayEndpoint>(valid.size)
        val seenIds = HashSet<String>()
        val seenExact = HashSet<String>()
        for (ep in valid) {
            val exactKey = exactEndpointKey(ep)
            val hcKey = hostCertKey(ep)
            if (isSyntheticNodeId(ep.nodeId) &&
                (exactKey in canonicalExact || (ep.port == 80 && hcKey in canonical443Hc))
            ) {
                continue
            }
            if (!seenIds.add(ep.nodeId)) continue
            if (!seenExact.add(exactKey)) continue
            out.add(ep)
        }
        return out
    }
}
