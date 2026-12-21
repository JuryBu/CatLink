package io.github.jurybu.catlink

import io.github.jurybu.catlink.social.LogicalArrayCodec
import io.github.jurybu.catlink.social.SocialCrypto
import io.github.jurybu.catlink.social.SocialRelayEndpoint
import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.net.URI
import java.util.Locale

data class ManifestExtractionResult(
    val epoch: Long,
    val signatureHmac: String,
    val activeEndpoints: List<RelayEndpoint>,
    val activeSocialRelays: List<SocialRelayEndpoint>,
    val drainingNodeIds: Set<String>,
    val retiredNodeIds: Set<String>,
)

data class EndpointDriftDecision(
    val endpointsChanged: Boolean,
    val shouldReconnectNow: Boolean,
    val preferredIndex: Int,
    val reason: String,
)

data class ConfigMergeOutcome(
    val config: ConnectionConfig,
    val endpointsChanged: Boolean,
    val metadataChanged: Boolean,
)

/**
 * Pure-Kotlin verifier and reconciler for ClusterManifest (CRLY\x01 0x03/0x04) and
 * DomainTopology / PublicTopology hot-drift updates into Android 5G cloud_rpc endpoints.
 *
 * Strictly mirrors mcps/cloud-relay Rust `relay-server/src/crypto.rs` and Node `src/crypto.mjs`.
 */
object CloudTopologyReconciler {

    private val HEX_64_RE = Regex("^[0-9a-f]{64}$")
    private const val DEFAULT_RELAY_SNI = "catrelay-v1.internal"
    private const val MAX_MANIFEST_EPOCH = 9_007_199_254_740_991L

    private data class RankedActive(
        val priority: Int,
        val nodeId: String,
        val endpoint: RelayEndpoint,
        val socialRelay: SocialRelayEndpoint,
    )

    fun canonicalManifestBody(manifest: JSONObject): String {
        val rawNodes = manifest.optJSONArray("nodes")
        val sanitizedNodes = ArrayList<JSONObject>()
        if (rawNodes != null) {
            for (i in 0 until rawNodes.length()) {
                val n = rawNodes.optJSONObject(i) ?: continue
                sanitizedNodes.add(sanitizeManifestNodeForCanonical(n))
            }
        }
        sanitizedNodes.sortWith(Comparator { a, b ->
            compareAscii(a.optString("node_id", ""), b.optString("node_id", ""))
        })
        val nodesArr = JSONArray()
        for (n in sanitizedNodes) {
            nodesArr.put(n)
        }

        val entitiesObj = manifest.optJSONObject("entities") ?: JSONObject()

        val rawTombstones = manifest.optJSONArray("tombstones")
        val sortedTombstones = ArrayList<JSONObject>()
        if (rawTombstones != null) {
            for (i in 0 until rawTombstones.length()) {
                val t = rawTombstones.optJSONObject(i) ?: continue
                sortedTombstones.add(t)
            }
        }
        sortedTombstones.sortWith(Comparator { a, b ->
            val cmpKind = compareAscii(a.optString("kind", ""), b.optString("kind", ""))
            if (cmpKind != 0) return@Comparator cmpKind
            val cmpTarget = compareAscii(a.optString("target_id", ""), b.optString("target_id", ""))
            if (cmpTarget != 0) return@Comparator cmpTarget
            a.optLong("deleted_at_ms", 0L).compareTo(b.optLong("deleted_at_ms", 0L))
        })
        val tombstonesArr = JSONArray()
        for (t in sortedTombstones) {
            tombstonesArr.put(t)
        }

        val body = JSONObject()
        body.put("entities", entitiesObj)
        body.put("nodes", nodesArr)
        body.put("tombstones", tombstonesArr)
        return CatLinkRelayCrypto.canonicalJson(body)
    }

    fun computeManifestHmac(clusterSecret: String, epoch: Long, manifest: JSONObject): String {
        val canonicalBody = canonicalManifestBody(manifest)
        return CatLinkRelayCrypto.hmacSha256Hex(clusterSecret, "CAT-MANIFEST-V1|$epoch|$canonicalBody")
    }

    fun verifyClusterManifest(clusterSecret: String, manifest: JSONObject?): Boolean {
        if (clusterSecret.trim().isEmpty() || manifest == null) return false
        val epoch = parseValidManifestEpoch(manifest) ?: return false
        val sig = manifest.optString("signature_hmac", "").trim().lowercase(Locale.ROOT)
        if (!HEX_64_RE.matches(sig)) return false
        val expected = computeManifestHmac(clusterSecret, epoch, manifest)
        return CatLinkRelayCrypto.constantTimeHexEquals(expected, sig)
    }

    fun parseValidManifestEpoch(manifest: JSONObject): Long? {
        if (!manifest.has("epoch") || manifest.isNull("epoch")) return null
        val raw = manifest.opt("epoch")
        val epoch = when (raw) {
            is Int -> raw.toLong()
            is Long -> raw
            is BigDecimal -> {
                val stripped = raw.stripTrailingZeros()
                if (stripped.scale() > 0) return null
                try {
                    stripped.longValueExact()
                } catch (_: ArithmeticException) {
                    return null
                }
            }
            is Number -> {
                val d = raw.toDouble()
                if (!d.isFinite() || d != Math.floor(d)) return null
                raw.toLong()
            }
            else -> return null
        }
        if (epoch < 0L || epoch > MAX_MANIFEST_EPOCH) return null
        return epoch
    }

    fun extractCloudRpcEndpointsFromManifest(manifest: JSONObject): ManifestExtractionResult? {
        val epoch = parseValidManifestEpoch(manifest) ?: return null
        val sig = manifest.optString("signature_hmac", "").trim().lowercase(Locale.ROOT)
        val nodesArr = manifest.optJSONArray("nodes") ?: return null

        val ranked = ArrayList<RankedActive>()
        val draining = LinkedHashSet<String>()
        val retired = LinkedHashSet<String>()

        for (i in 0 until nodesArr.length()) {
            val n = nodesArr.optJSONObject(i) ?: continue
            val nodeId = LogicalArrayCodec.optCleanString(n, "node_id")
            if (nodeId.isEmpty()) continue
            val state = LogicalArrayCodec.optCleanString(n, "state")
                .ifBlank { "ACTIVE" }
                .uppercase(Locale.ROOT)
            when (state) {
                "DRAINING" -> {
                    draining.add(nodeId)
                    continue
                }
                "RETIRED", "IDLE" -> {
                    retired.add(nodeId)
                    continue
                }
                "ACTIVE" -> Unit
                else -> continue // JOINING or unknown states are not dialed
            }

            val cert = ConnectionConfig.normalizeSha256(LogicalArrayCodec.optCleanString(n, "cert_sha256"))
            if (!HEX_64_RE.matches(cert)) continue
            val eps = n.optJSONArray("endpoints") ?: continue
            val preferred = LogicalArrayCodec.selectPreferredEndpointJson(eps) ?: continue
            val host = LogicalArrayCodec.optCleanString(preferred, "host")
            val port = preferred.optInt("port", 443)
            if (host.isEmpty() || port !in 1..65535) continue
            val sni = LogicalArrayCodec.optCleanString(preferred, "servername")
                .ifBlank { LogicalArrayCodec.optCleanString(preferred, "sni") }
                .ifBlank { DEFAULT_RELAY_SNI }
            val priority = n.optInt("priority", 100)
            val url = formatTlsUrl(host, port)
            val relayEp = RelayEndpoint(
                url = url,
                sni = sni,
                certSha256 = cert,
                label = nodeId,
                mode = "cloud_rpc",
                nodeId = nodeId,
            )
            val socialEp = SocialRelayEndpoint(
                nodeId = nodeId,
                host = host,
                port = port,
                certSha256 = cert,
                sni = sni,
            )
            ranked.add(RankedActive(priority, nodeId, relayEp, socialEp))
        }

        ranked.sortWith(Comparator { a, b ->
            val cmpPrio = b.priority.compareTo(a.priority)
            if (cmpPrio != 0) cmpPrio else compareAscii(a.nodeId, b.nodeId)
        })

        val dedupedById = LinkedHashMap<String, RankedActive>()
        for (item in ranked) {
            dedupedById.putIfAbsent(item.nodeId, item)
        }

        return ManifestExtractionResult(
            epoch = epoch,
            signatureHmac = sig,
            activeEndpoints = dedupedById.values.map { it.endpoint },
            activeSocialRelays = dedupedById.values.map { it.socialRelay },
            drainingNodeIds = draining,
            retiredNodeIds = retired,
        )
    }

    fun extractDrainingNodeIdsFromDomainTopology(topology: JSONObject): Set<String> {
        val out = LinkedHashSet<String>()
        val nodes = topology.optJSONArray("nodes") ?: return out
        for (i in 0 until nodes.length()) {
            val n = nodes.optJSONObject(i) ?: continue
            val nodeId = LogicalArrayCodec.optCleanString(n, "node_id")
            val state = LogicalArrayCodec.optCleanString(n, "state").uppercase(Locale.ROOT)
            if (nodeId.isNotEmpty() && state == "DRAINING") {
                out.add(nodeId)
            }
        }
        return out
    }

    fun extractCloudRpcEndpointsFromSocialRelays(relays: List<SocialRelayEndpoint>): List<RelayEndpoint> {
        val out = ArrayList<RelayEndpoint>(relays.size)
        val seenIds = LinkedHashSet<String>()
        for (r in relays) {
            val nodeId = r.nodeId.trim()
            val host = r.host.trim()
            val cert = ConnectionConfig.normalizeSha256(r.certSha256)
            if (nodeId.isEmpty() || host.isEmpty() || r.port !in 1..65535 || !SocialCrypto.isHexExact(cert, 32)) {
                continue
            }
            if (!seenIds.add(nodeId)) continue
            val sni = r.sni.trim().ifBlank { DEFAULT_RELAY_SNI }
            out.add(
                RelayEndpoint(
                    url = formatTlsUrl(host, r.port),
                    sni = sni,
                    certSha256 = cert,
                    label = nodeId,
                    mode = "cloud_rpc",
                    nodeId = nodeId,
                )
            )
        }
        return out
    }

    fun extractSocialRelaysFromCloudEndpoints(endpoints: List<RelayEndpoint>): List<SocialRelayEndpoint> {
        val out = ArrayList<SocialRelayEndpoint>(endpoints.size)
        val seenIds = LinkedHashSet<String>()
        for ((idx, ep) in endpoints.withIndex()) {
            if (ep.mode != "cloud_rpc" || ep.url.isBlank()) continue
            val cert = ConnectionConfig.normalizeSha256(ep.certSha256)
            if (!SocialCrypto.isHexExact(cert, 32)) continue
            val parsed = parseHostPort(ep.url) ?: continue
            val nodeId = ep.nodeId.trim().ifBlank { ep.label.trim() }.ifBlank { "cloud-node-${idx + 1}" }
            if (!seenIds.add(nodeId)) continue
            val sni = ep.sni.trim().ifBlank { DEFAULT_RELAY_SNI }
            out.add(
                SocialRelayEndpoint(
                    nodeId = nodeId,
                    host = parsed.first,
                    port = parsed.second,
                    certSha256 = cert,
                    sni = sni,
                )
            )
        }
        return out
    }

    fun hasSameNormalizedEndpointIdentity(a: RelayEndpoint, b: RelayEndpoint): Boolean {
        if (a.mode != b.mode) return false
        if (ConnectionConfig.normalizeSha256(a.certSha256) != ConnectionConfig.normalizeSha256(b.certSha256)) {
            return false
        }
        val sniA = a.sni.trim().ifBlank { DEFAULT_RELAY_SNI }
        val sniB = b.sni.trim().ifBlank { DEFAULT_RELAY_SNI }
        if (!sniA.equals(sniB, ignoreCase = true)) return false
        val idA = a.nodeId.trim()
        val idB = b.nodeId.trim()
        if (idA.isNotEmpty() && idB.isNotEmpty() && !idA.equals(idB, ignoreCase = true)) {
            return false
        }
        val hpA = parseHostPort(a.url)
        val hpB = parseHostPort(b.url)
        if (hpA != null && hpB != null) {
            return hpA.first.equals(hpB.first, ignoreCase = true) && hpA.second == hpB.second
        }
        return ConnectionConfig.normalizeBaseUrl(a.url) == ConnectionConfig.normalizeBaseUrl(b.url)
    }

    fun isSameCloudEndpointList(a: List<RelayEndpoint>, b: List<RelayEndpoint>): Boolean {
        if (a.size != b.size) return false
        for (i in a.indices) {
            if (!hasSameNormalizedEndpointIdentity(a[i], b[i])) {
                return false
            }
            val idA = a[i].nodeId.trim()
            val idB = b[i].nodeId.trim()
            if (!idA.equals(idB, ignoreCase = true)) {
                return false
            }
        }
        return true
    }

    /**
     * Atomically replaces only `mode == "cloud_rpc"` endpoints while keeping every LAN HTTP endpoint,
     * auth token, cluster secret, muted entity, and notification flag untouched.
     */
    fun mergeCloudRpcEndpointsIntoConfig(
        existing: ConnectionConfig,
        newCloudEndpoints: List<RelayEndpoint>,
        manifestEpoch: Long? = null,
        manifestSignatureHmac: String? = null,
    ): ConfigMergeOutcome {
        val sanitizedCloud = newCloudEndpoints
            .filter { it.url.isNotBlank() && it.mode == "cloud_rpc" }
            .map { ep ->
                ep.copy(
                    url = ConnectionConfig.normalizeBaseUrl(ep.url),
                    sni = ep.sni.trim().ifBlank { DEFAULT_RELAY_SNI },
                    certSha256 = ConnectionConfig.normalizeSha256(ep.certSha256),
                    label = ep.label.trim().ifBlank { ep.nodeId.trim() },
                    mode = "cloud_rpc",
                    nodeId = ep.nodeId.trim(),
                )
            }
            .filter { it.url.isNotEmpty() && HEX_64_RE.matches(it.certSha256) }

        if (sanitizedCloud.isEmpty()) {
            return ConfigMergeOutcome(existing, endpointsChanged = false, metadataChanged = false)
        }

        val existingHttp = existing.httpEndpoints()
        val existingCloud = existing.cloudRpcEndpoints()
        val endpointsChanged = !isSameCloudEndpointList(existingCloud, sanitizedCloud)

        val nextEpoch = if (manifestEpoch != null && manifestEpoch >= existing.manifestEpoch) {
            manifestEpoch
        } else {
            existing.manifestEpoch
        }
        val normSig = manifestSignatureHmac?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val nextSig = if (manifestEpoch != null && manifestEpoch >= existing.manifestEpoch && HEX_64_RE.matches(normSig)) {
            normSig
        } else {
            existing.manifestSignatureHmac
        }
        val metadataChanged = nextEpoch != existing.manifestEpoch || nextSig != existing.manifestSignatureHmac

        if (!endpointsChanged && !metadataChanged) {
            return ConfigMergeOutcome(existing, endpointsChanged = false, metadataChanged = false)
        }

        val mergedEndpoints = ArrayList<RelayEndpoint>(existingHttp.size + sanitizedCloud.size)
        mergedEndpoints.addAll(existingHttp)
        mergedEndpoints.addAll(sanitizedCloud)

        val updated = existing.copy(
            endpoints = mergedEndpoints,
            manifestEpoch = nextEpoch,
            manifestSignatureHmac = nextSig,
        )
        return ConfigMergeOutcome(
            config = updated,
            endpointsChanged = endpointsChanged,
            metadataChanged = metadataChanged,
        )
    }

    /**
     * Decides whether updating the 5G candidate endpoint list should disrupt the active socket.
     *
     * Key zero-jank invariant:
     * - If the currently connected node is still ACTIVE in `newEndpoints` with identical URL/SNI/cert,
     *   update the hot candidate list silently without dropping the healthy TCP/TLS connection.
     * - If the currently connected node is DRAINING, RETIRED, removed, or rotated IP/cert/SNI,
     *   trigger an immediate graceful reconnect onto the best ACTIVE node.
     * - If currently disconnected and new endpoints appeared/changed, wake the backoff sleep immediately.
     */
    fun computeEndpointDriftDecision(
        currentEndpoints: List<RelayEndpoint>,
        newEndpoints: List<RelayEndpoint>,
        isConnected: Boolean,
        activeNodeId: String,
        activeEndpointUrl: String,
        drainingNodeIds: Set<String> = emptySet(),
    ): EndpointDriftDecision {
        val endpointsChanged = !isSameCloudEndpointList(currentEndpoints, newEndpoints)
        if (newEndpoints.isEmpty()) {
            return EndpointDriftDecision(
                endpointsChanged = false,
                shouldReconnectNow = false,
                preferredIndex = 0,
                reason = "empty_rejected",
            )
        }

        val normActiveNode = activeNodeId.trim()
        val normActiveUrl = ConnectionConfig.normalizeBaseUrl(activeEndpointUrl)

        if (!isConnected) {
            return EndpointDriftDecision(
                endpointsChanged = endpointsChanged,
                shouldReconnectNow = endpointsChanged,
                preferredIndex = 0,
                reason = if (endpointsChanged) "disconnected_endpoints_updated" else "unchanged_disconnected",
            )
        }

        if (normActiveNode.isNotEmpty() && drainingNodeIds.any { it.equals(normActiveNode, ignoreCase = true) }) {
            val nextIdx = newEndpoints.indexOfFirst { !it.nodeId.equals(normActiveNode, ignoreCase = true) }.coerceAtLeast(0)
            return EndpointDriftDecision(
                endpointsChanged = endpointsChanged,
                shouldReconnectNow = true,
                preferredIndex = nextIdx,
                reason = "active_node_draining",
            )
        }

        val activeHp = parseHostPort(normActiveUrl)
        val matchingNewIndex = newEndpoints.indexOfFirst { ep ->
            val epHp = parseHostPort(ep.url)
            val byHostPort = activeHp != null && epHp != null &&
                activeHp.first.equals(epHp.first, ignoreCase = true) && activeHp.second == epHp.second
            val byUrl = normActiveUrl.isNotEmpty() && ConnectionConfig.normalizeBaseUrl(ep.url) == normActiveUrl
            val byNode = normActiveNode.isNotEmpty() && ep.nodeId.equals(normActiveNode, ignoreCase = true)
            byHostPort || byUrl || byNode
        }

        if (matchingNewIndex < 0) {
            return EndpointDriftDecision(
                endpointsChanged = endpointsChanged,
                shouldReconnectNow = true,
                preferredIndex = 0,
                reason = "active_node_retired_or_removed",
            )
        }

        val prevMatch = currentEndpoints.firstOrNull { ep ->
            val epHp = parseHostPort(ep.url)
            val byHostPort = activeHp != null && epHp != null &&
                activeHp.first.equals(epHp.first, ignoreCase = true) && activeHp.second == epHp.second
            byHostPort ||
                (normActiveUrl.isNotEmpty() && ConnectionConfig.normalizeBaseUrl(ep.url) == normActiveUrl) ||
                (normActiveNode.isNotEmpty() && ep.nodeId.equals(normActiveNode, ignoreCase = true))
        }
        val nextMatch = newEndpoints[matchingNewIndex]
        val activeEndpointMutated = prevMatch != null && !hasSameNormalizedEndpointIdentity(prevMatch, nextMatch)
        if (activeEndpointMutated) {
            return EndpointDriftDecision(
                endpointsChanged = endpointsChanged,
                shouldReconnectNow = true,
                preferredIndex = matchingNewIndex,
                reason = "active_endpoint_rotated",
            )
        }

        return EndpointDriftDecision(
            endpointsChanged = endpointsChanged,
            shouldReconnectNow = false,
            preferredIndex = matchingNewIndex,
            reason = if (endpointsChanged) "background_pool_updated_keep_active" else "unchanged_active",
        )
    }

    private fun sanitizeManifestNodeForCanonical(node: JSONObject): JSONObject {
        val out = JSONObject()
        val it = node.keys()
        while (it.hasNext()) {
            val k = it.next()
            val v = node.opt(k)
            if (k == "remote_relay" && (v == null || v === JSONObject.NULL)) {
                continue
            }
            if (k == "endpoints" && v is JSONArray) {
                val cleanEps = JSONArray()
                for (i in 0 until v.length()) {
                    val ep = v.optJSONObject(i)
                    if (ep != null) {
                        val cleanEp = JSONObject()
                        val epIt = ep.keys()
                        while (epIt.hasNext()) {
                            val ek = epIt.next()
                            val ev = ep.opt(ek)
                            if (ek == "servername" && (ev == null || ev === JSONObject.NULL)) {
                                continue
                            }
                            cleanEp.put(ek, ev)
                        }
                        cleanEps.put(cleanEp)
                    } else {
                        cleanEps.put(v.opt(i))
                    }
                }
                out.put(k, cleanEps)
            } else {
                out.put(k, v)
            }
        }
        return out
    }

    private fun formatTlsUrl(host: String, port: Int): String {
        val cleanHost = host.trim()
        val bracketed = if (cleanHost.contains(':') && !cleanHost.startsWith("[")) "[$cleanHost]" else cleanHost
        return "tls://$bracketed:$port"
    }

    private fun parseHostPort(url: String): Pair<String, Int>? {
        return try {
            val uri = URI(url)
            val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]").orEmpty()
            val port = if (uri.port > 0) uri.port else 443
            if (host.isEmpty() || port !in 1..65535) null else (host to port)
        } catch (_: Throwable) {
            null
        }
    }

    private fun compareAscii(a: String, b: String): Int {
        val minLen = minOf(a.length, b.length)
        for (i in 0 until minLen) {
            val d = a[i].code - b[i].code
            if (d != 0) return d
        }
        return a.length - b.length
    }
}
