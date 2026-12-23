package io.github.jurybu.catlink

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Locale

data class RelayEndpoint(
    val url: String,
    val sni: String = "",
    val certSha256: String = "",
    val label: String = "",
    val mode: String = "http",
    val nodeId: String = "",
)

data class LightNotifyPrefs(
    val globalNotifyMode: String = "normal",
    val soundEnabled: Boolean = true,
    val showPreview: Boolean = true,
    val entityNotifyModesJson: String = "{}",
) {
    fun entityNotifyModeFor(entityId: String): String {
        if (entityId.isEmpty() || entityNotifyModesJson.isBlank() || entityNotifyModesJson == "{}") {
            return "notify"
        }
        return try {
            JSONObject(entityNotifyModesJson).optString(entityId, "notify").ifBlank { "notify" }
        } catch (_: Exception) {
            "notify"
        }
    }
}

data class ConnectionConfig(
    val endpoints: List<RelayEndpoint> = emptyList(),
    val authToken: String = "",
    val clusterSecret: String = "",
    val ownerPeerId: String = "P_owner",
    val mutedEntities: Set<String> = emptySet(),
    val notificationsEnabled: Boolean = true,
    val protocolVersion: Int = 0,
    val domainId: String = "",
    val tenantUid: String = "",
    val bridgePeerId: String = "",
    val manifestEpoch: Long = 0L,
    val manifestSignatureHmac: String = "",
) {
    fun primaryEndpoint(): RelayEndpoint? = endpoints.firstOrNull { it.url.isNotBlank() }
    fun httpEndpoints(): List<RelayEndpoint> = endpoints.filter { it.url.isNotBlank() && it.mode != "cloud_rpc" }
    fun cloudRpcEndpoints(): List<RelayEndpoint> = endpoints.filter { it.url.isNotBlank() && it.mode == "cloud_rpc" }

    /**
     * Derives a stable, secret-free account/domain isolation scope for persistent local attachment caches.
     * Deliberately excludes volatile endpoint URLs/ports and manifest epochs so LAN <-> 5G switches,
     * cloud hot-drifts, and app restarts keep hitting the exact same cached files while account/domain
     * switches stay strictly isolated.
     */
    fun computeAttachmentCacheScope(): String {
        val cleanDomain = domainId.trim().lowercase(Locale.ROOT)
        val cleanTenant = tenantUid.trim().lowercase(Locale.ROOT)
        val cleanOwner = ownerPeerId.trim().lowercase(Locale.ROOT).ifBlank { "p_owner" }
        val rawKey = when {
            cleanDomain.isNotEmpty() && cleanTenant.isNotEmpty() -> "v3:$cleanDomain:$cleanTenant"
            cleanDomain.isNotEmpty() -> "dom:$cleanDomain:$cleanOwner"
            clusterSecret.trim().isNotEmpty() -> "cs:${clusterSecret.trim()}:$cleanOwner"
            authToken.trim().isNotEmpty() -> "tok:${authToken.trim()}:$cleanOwner"
            else -> ""
        }
        if (rawKey.isEmpty()) return ""
        val digest = MessageDigest.getInstance("SHA-256").digest(rawKey.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(20)
        sb.append("sc_")
        for (i in 0 until 8) {
            sb.append(String.format(Locale.ROOT, "%02x", digest[i]))
        }
        return sb.toString()
    }

    fun hasTransportConfigChanged(other: ConnectionConfig): Boolean {
        if (authToken != other.authToken) return true
        if (clusterSecret != other.clusterSecret) return true
        if (ownerPeerId != other.ownerPeerId) return true
        if (protocolVersion != other.protocolVersion) return true
        if (domainId != other.domainId) return true
        if (tenantUid != other.tenantUid) return true
        if (bridgePeerId != other.bridgePeerId) return true
        if (endpoints.size != other.endpoints.size) return true
        for (i in endpoints.indices) {
            val a = endpoints[i]
            val b = other.endpoints[i]
            if (a.url != b.url || a.sni != b.sni || a.certSha256 != b.certSha256 || a.mode != b.mode || a.nodeId != b.nodeId) {
                return true
            }
        }
        return false
    }

    fun toJsonString(): String {
        val obj = JSONObject()
        val arr = JSONArray()
        for (ep in endpoints) {
            val item = JSONObject()
            item.put("url", ep.url)
            item.put("sni", ep.sni)
            item.put("cert_sha256", ep.certSha256)
            item.put("label", ep.label)
            item.put("mode", ep.mode)
            item.put("node_id", ep.nodeId)
            arr.put(item)
        }
        obj.put("endpoints", arr)
        obj.put("auth_token", authToken)
        obj.put("cluster_secret", clusterSecret)
        obj.put("owner_peer_id", ownerPeerId)
        val mutedArr = JSONArray()
        mutedEntities.forEach { mutedArr.put(it) }
        obj.put("muted_entities", mutedArr)
        obj.put("notifications_enabled", notificationsEnabled)
        if (protocolVersion > 0) obj.put("protocol_version", protocolVersion)
        if (domainId.isNotBlank()) obj.put("domain_id", domainId)
        if (tenantUid.isNotBlank()) obj.put("tenant_uid", tenantUid)
        if (bridgePeerId.isNotBlank()) obj.put("bridge_peer_id", bridgePeerId)
        if (manifestEpoch > 0L) obj.put("manifest_epoch", manifestEpoch)
        if (manifestSignatureHmac.isNotBlank()) obj.put("manifest_signature_hmac", manifestSignatureHmac)
        return obj.toString()
    }

    companion object {
        fun normalizeBaseUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return ""
            return if (
                trimmed.startsWith("http://", true) ||
                trimmed.startsWith("https://", true) ||
                trimmed.startsWith("tls://", true)
            ) {
                trimmed
            } else {
                "https://$trimmed"
            }
        }

        fun normalizeSha256(raw: String): String =
            raw.trim().replace(":", "").replace(" ", "").lowercase()

        fun fromJsonString(raw: String?): ConnectionConfig {
            if (raw.isNullOrBlank()) return ConnectionConfig()
            return try {
                val obj = JSONObject(raw)
                val list = mutableListOf<RelayEndpoint>()
                val arr = obj.optJSONArray("endpoints")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val item = arr.optJSONObject(i) ?: continue
                        val url = normalizeBaseUrl(item.optString("url", ""))
                        if (url.isNotEmpty()) {
                            list.add(
                                RelayEndpoint(
                                    url = url,
                                    sni = item.optString("sni", "").trim(),
                                    certSha256 = normalizeSha256(item.optString("cert_sha256", "")),
                                    label = item.optString("label", "").trim(),
                                    mode = item.optString("mode", "http").ifBlank { "http" },
                                    nodeId = item.optString("node_id", "").trim(),
                                )
                            )
                        }
                    }
                }
                // Compatibility with single gateway_url payload
                if (list.isEmpty()) {
                    val single = normalizeBaseUrl(obj.optString("gateway_url", ""))
                    if (single.isNotEmpty()) {
                        list.add(
                            RelayEndpoint(
                                url = single,
                                sni = obj.optString("sni", "").trim(),
                                certSha256 = normalizeSha256(obj.optString("cert_sha256", "")),
                                label = obj.optString("label", "主网关").trim(),
                                nodeId = obj.optString("node_id", "").trim(),
                            )
                        )
                    }
                }
                val muted = mutableSetOf<String>()
                val mutedArr = obj.optJSONArray("muted_entities")
                if (mutedArr != null) {
                    for (i in 0 until mutedArr.length()) {
                        val id = mutedArr.optString(i, "").trim()
                        if (id.isNotEmpty()) muted.add(id)
                    }
                }
                ConnectionConfig(
                    endpoints = list,
                    authToken = obj.optString("auth_token", "").trim(),
                    clusterSecret = obj.optString("cluster_secret", "").trim(),
                    ownerPeerId = obj.optString("owner_peer_id", "P_owner").ifBlank { "P_owner" },
                    mutedEntities = muted,
                    notificationsEnabled = obj.optBoolean("notifications_enabled", true),
                    protocolVersion = obj.optInt("protocol_version", 0),
                    domainId = obj.optString("domain_id", "").trim(),
                    tenantUid = obj.optString("tenant_uid", "").trim(),
                    bridgePeerId = obj.optString("bridge_peer_id", "").trim(),
                    manifestEpoch = obj.optLong("manifest_epoch", 0L).coerceAtLeast(0L),
                    manifestSignatureHmac = normalizeSha256(obj.optString("manifest_signature_hmac", "")),
                )
            } catch (_: Exception) {
                ConnectionConfig()
            }
        }
    }
}

class RelayConfigStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    data class CloudConfigUpdateResult(
        val applied: Boolean,
        val endpointsChanged: Boolean,
        val metadataChanged: Boolean,
        val config: ConnectionConfig,
        val reason: String = "ok",
    )

    fun loadConnectionConfig(): ConnectionConfig = synchronized(configWriteLock) {
        ConnectionConfig.fromJsonString(prefs.getString(KEY_CONN_JSON, null))
    }

    fun saveConnectionConfig(rawJson: String): ConnectionConfig = synchronized(configWriteLock) {
        val previous = ConnectionConfig.fromJsonString(prefs.getString(KEY_CONN_JSON, null))
        var parsed = ConnectionConfig.fromJsonString(rawJson)
        val sameClusterIdentity =
            parsed.clusterSecret == previous.clusterSecret &&
                parsed.domainId == previous.domainId &&
                parsed.protocolVersion == previous.protocolVersion

        if (!sameClusterIdentity) {
            // Fresh pairing into a different cluster/domain or protocol mode: reset stale manifest anchor
            parsed = parsed.copy(manifestEpoch = 0L, manifestSignatureHmac = "")
        } else if (previous.manifestEpoch > 0L) {
            val prevCloud = previous.cloudRpcEndpoints()
            val nextCloud = parsed.cloudRpcEndpoints()
            if (parsed.manifestEpoch == 0L &&
                CloudTopologyReconciler.isSameCloudEndpointList(nextCloud, prevCloud)
            ) {
                // Non-endpoint pref save with identical cloud nodes: keep monotonic manifest anchor
                parsed = parsed.copy(
                    manifestEpoch = previous.manifestEpoch,
                    manifestSignatureHmac = previous.manifestSignatureHmac,
                )
            } else if (parsed.manifestEpoch < previous.manifestEpoch &&
                nextCloud.isNotEmpty() &&
                prevCloud.isNotEmpty()
            ) {
                // Guard against stale WebView snapshots (e.g. toggling notifications/mute after a
                // background hot-drift update) rolling back newer signed cloud_rpc endpoints.
                val protectedEndpoints = ArrayList<RelayEndpoint>(parsed.httpEndpoints().size + prevCloud.size)
                protectedEndpoints.addAll(parsed.httpEndpoints())
                protectedEndpoints.addAll(prevCloud)
                parsed = parsed.copy(
                    endpoints = protectedEndpoints,
                    manifestEpoch = previous.manifestEpoch,
                    manifestSignatureHmac = previous.manifestSignatureHmac,
                )
            }
        }
        prefs.edit().putString(KEY_CONN_JSON, parsed.toJsonString()).apply()
        val prevScope = previous.computeAttachmentCacheScope()
        val nextScope = parsed.computeAttachmentCacheScope()
        if (prevScope.isNotEmpty() && prevScope != nextScope) {
            try {
                io.github.jurybu.catlink.files.CatLinkAttachmentManager.clearPersistentAttachmentCache(appContext)
            } catch (_: Throwable) {
            }
        }
        parsed
    }

    fun updateCloudRpcEndpoints(
        newCloudEndpoints: List<RelayEndpoint>,
        manifestEpoch: Long? = null,
        manifestSignatureHmac: String? = null,
        expectedClusterSecret: String? = null,
        expectedDomainId: String? = null,
        requireExistingCloudOrOwnerConfig: Boolean = true,
    ): CloudConfigUpdateResult = synchronized(configWriteLock) {
        val existing = ConnectionConfig.fromJsonString(prefs.getString(KEY_CONN_JSON, null))
        if (requireExistingCloudOrOwnerConfig) {
            val hasOwnerOrTenantTransport = existing.cloudRpcEndpoints().isNotEmpty() ||
                existing.clusterSecret.isNotBlank() ||
                existing.protocolVersion == 3 ||
                (existing.domainId.isNotBlank() && existing.authToken.isNotBlank())
            if (!hasOwnerOrTenantTransport) {
                return@synchronized CloudConfigUpdateResult(
                    applied = false,
                    endpointsChanged = false,
                    metadataChanged = false,
                    config = existing,
                    reason = "pure_friend_mode_skip",
                )
            }
        }
        if (!expectedClusterSecret.isNullOrBlank() && existing.clusterSecret != expectedClusterSecret) {
            return@synchronized CloudConfigUpdateResult(
                applied = false,
                endpointsChanged = false,
                metadataChanged = false,
                config = existing,
                reason = "cluster_secret_changed",
            )
        }
        if (!expectedDomainId.isNullOrBlank()) {
            // Never allow an external DomainTopology to overwrite a cluster_secret-only Owner config
            if (existing.clusterSecret.isNotBlank()) {
                return@synchronized CloudConfigUpdateResult(
                    applied = false,
                    endpointsChanged = false,
                    metadataChanged = false,
                    config = existing,
                    reason = "owner_cluster_manifest_authoritative",
                )
            }
            if (existing.domainId.isNotBlank() && existing.domainId != expectedDomainId) {
                return@synchronized CloudConfigUpdateResult(
                    applied = false,
                    endpointsChanged = false,
                    metadataChanged = false,
                    config = existing,
                    reason = "domain_id_mismatch",
                )
            }
        }
        if (manifestEpoch != null) {
            if (manifestEpoch < existing.manifestEpoch) {
                return@synchronized CloudConfigUpdateResult(
                    applied = false,
                    endpointsChanged = false,
                    metadataChanged = false,
                    config = existing,
                    reason = "stale_manifest_epoch",
                )
            }
            val normSig = ConnectionConfig.normalizeSha256(manifestSignatureHmac.orEmpty())
            if (manifestEpoch == existing.manifestEpoch &&
                normSig.isNotEmpty() &&
                normSig == existing.manifestSignatureHmac &&
                CloudTopologyReconciler.isSameCloudEndpointList(existing.cloudRpcEndpoints(), newCloudEndpoints)
            ) {
                return@synchronized CloudConfigUpdateResult(
                    applied = false,
                    endpointsChanged = false,
                    metadataChanged = false,
                    config = existing,
                    reason = "unchanged_manifest",
                )
            }
        }
        val merged = CloudTopologyReconciler.mergeCloudRpcEndpointsIntoConfig(
            existing = existing,
            newCloudEndpoints = newCloudEndpoints,
            manifestEpoch = manifestEpoch,
            manifestSignatureHmac = manifestSignatureHmac,
        )
        if (!merged.endpointsChanged && !merged.metadataChanged) {
            return@synchronized CloudConfigUpdateResult(
                applied = false,
                endpointsChanged = false,
                metadataChanged = false,
                config = existing,
                reason = "no_change",
            )
        }
        prefs.edit().putString(KEY_CONN_JSON, merged.config.toJsonString()).apply()
        CloudConfigUpdateResult(
            applied = true,
            endpointsChanged = merged.endpointsChanged,
            metadataChanged = merged.metadataChanged,
            config = merged.config,
            reason = "updated",
        )
    }

    fun loadUiPrefs(): String = prefs.getString(KEY_UI_PREFS, "") ?: ""

    fun saveUiPrefs(json: String) {
        val extracted = extractLightNotifyPrefsFromUiJson(json)
        val cleanMode = normalizeGlobalNotifyMode(extracted.globalNotifyMode)
        val cleanEntityModes = extracted.entityNotifyModesJson.trim().ifBlank { "{}" }
        prefs.edit()
            .putString(KEY_UI_PREFS, json)
            .putBoolean(KEY_LIGHT_NOTIFY_SYNCED, true)
            .putString(KEY_LIGHT_GLOBAL_NOTIFY_MODE, cleanMode)
            .putBoolean(KEY_LIGHT_SOUND_ENABLED, extracted.soundEnabled)
            .putBoolean(KEY_LIGHT_SHOW_PREVIEW, extracted.showPreview)
            .putString(KEY_LIGHT_ENTITY_NOTIFY_MODES, cleanEntityModes)
            .apply()
    }

    fun saveLightNotifyPrefs(
        globalNotifyMode: String,
        soundEnabled: Boolean,
        showPreview: Boolean,
        entityNotifyModesJson: String,
    ) {
        val cleanMode = normalizeGlobalNotifyMode(globalNotifyMode)
        val cleanEntityModes = entityNotifyModesJson.trim().ifBlank { "{}" }
        prefs.edit()
            .putBoolean(KEY_LIGHT_NOTIFY_SYNCED, true)
            .putString(KEY_LIGHT_GLOBAL_NOTIFY_MODE, cleanMode)
            .putBoolean(KEY_LIGHT_SOUND_ENABLED, soundEnabled)
            .putBoolean(KEY_LIGHT_SHOW_PREVIEW, showPreview)
            .putString(KEY_LIGHT_ENTITY_NOTIFY_MODES, cleanEntityModes)
            .apply()
    }

    fun loadLightNotifyPrefs(): LightNotifyPrefs {
        if (!prefs.getBoolean(KEY_LIGHT_NOTIFY_SYNCED, false)) {
            val extracted = extractLightNotifyPrefsFromUiJson(loadUiPrefs())
            saveLightNotifyPrefs(
                globalNotifyMode = extracted.globalNotifyMode,
                soundEnabled = extracted.soundEnabled,
                showPreview = extracted.showPreview,
                entityNotifyModesJson = extracted.entityNotifyModesJson,
            )
            return extracted
        }
        return LightNotifyPrefs(
            globalNotifyMode = normalizeGlobalNotifyMode(prefs.getString(KEY_LIGHT_GLOBAL_NOTIFY_MODE, "normal")),
            soundEnabled = prefs.getBoolean(KEY_LIGHT_SOUND_ENABLED, true),
            showPreview = prefs.getBoolean(KEY_LIGHT_SHOW_PREVIEW, true),
            entityNotifyModesJson = prefs.getString(KEY_LIGHT_ENTITY_NOTIFY_MODES, "{}") ?: "{}",
        )
    }

    fun loadBackgroundKeepAlive(): Boolean = prefs.getBoolean(KEY_BG_KEEP_ALIVE, false)

    fun saveBackgroundKeepAlive(enabled: Boolean): Boolean {
        prefs.edit().putBoolean(KEY_BG_KEEP_ALIVE, enabled).apply()
        return enabled
    }

    fun loadSoundStyle(): String =
        CatLinkNativeHelpers.normalizeSoundStyle(prefs.getString(KEY_SOUND_STYLE, CatLinkNativeHelpers.DEFAULT_SOUND_STYLE))

    fun saveSoundStyle(style: String): String {
        val normalized = CatLinkNativeHelpers.normalizeSoundStyle(style)
        prefs.edit().putString(KEY_SOUND_STYLE, normalized).apply()
        return normalized
    }

    companion object {
        private val configWriteLock = Any()
        private const val PREFS_NAME = "catlink_native_store_v1"
        private const val KEY_CONN_JSON = "connection_config_json"
        private const val KEY_UI_PREFS = "ui_prefs_json"
        private const val KEY_SOUND_STYLE = "notification_sound_style"
        private const val KEY_BG_KEEP_ALIVE = "background_keep_alive"
        private const val KEY_LIGHT_NOTIFY_SYNCED = "light_notify_synced"
        private const val KEY_LIGHT_GLOBAL_NOTIFY_MODE = "light_global_notify_mode"
        private const val KEY_LIGHT_SOUND_ENABLED = "light_sound_enabled"
        private const val KEY_LIGHT_SHOW_PREVIEW = "light_show_notif_preview"
        private const val KEY_LIGHT_ENTITY_NOTIFY_MODES = "light_entity_notify_modes"

        fun normalizeGlobalNotifyMode(raw: String?): String =
            if (raw?.trim().equals("dnd", ignoreCase = true)) "dnd" else "normal"

        fun extractLightNotifyPrefsFromUiJson(rawJson: String?): LightNotifyPrefs {
            if (rawJson.isNullOrBlank()) return LightNotifyPrefs()
            return try {
                val obj = JSONObject(rawJson)
                val mode = normalizeGlobalNotifyMode(obj.optString("global_notify_mode", "normal"))
                val soundEnabled = obj.optBoolean("sound_enabled", true)
                val showPreview = obj.optBoolean("show_notif_preview", true)
                val entityModesObj = obj.optJSONObject("entity_notify_modes")
                val entityModesJson = entityModesObj?.toString() ?: "{}"
                LightNotifyPrefs(
                    globalNotifyMode = mode,
                    soundEnabled = soundEnabled,
                    showPreview = showPreview,
                    entityNotifyModesJson = entityModesJson,
                )
            } catch (_: Exception) {
                LightNotifyPrefs()
            }
        }

        fun isValidSoundStyle(raw: String?): Boolean = CatLinkNativeHelpers.isValidSoundStyle(raw)

        fun normalizeSoundStyle(raw: String?): String = CatLinkNativeHelpers.normalizeSoundStyle(raw)

        fun channelIdForSoundStyle(style: String?): String = CatLinkNativeHelpers.channelIdForSoundStyle(style)
    }
}
