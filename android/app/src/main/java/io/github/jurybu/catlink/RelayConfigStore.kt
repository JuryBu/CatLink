package io.github.jurybu.catlink

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class RelayEndpoint(
    val url: String,
    val sni: String = "",
    val certSha256: String = "",
    val label: String = "",
    val mode: String = "http",
)

data class ConnectionConfig(
    val endpoints: List<RelayEndpoint> = emptyList(),
    val authToken: String = "",
    val clusterSecret: String = "",
    val ownerPeerId: String = "P_owner",
    val mutedEntities: Set<String> = emptySet(),
    val notificationsEnabled: Boolean = true,
) {
    fun primaryEndpoint(): RelayEndpoint? = endpoints.firstOrNull { it.url.isNotBlank() }
    fun httpEndpoints(): List<RelayEndpoint> = endpoints.filter { it.url.isNotBlank() && it.mode != "cloud_rpc" }
    fun cloudRpcEndpoints(): List<RelayEndpoint> = endpoints.filter { it.url.isNotBlank() && it.mode == "cloud_rpc" }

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
                )
            } catch (_: Exception) {
                ConnectionConfig()
            }
        }
    }
}

class RelayConfigStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun loadConnectionConfig(): ConnectionConfig =
        ConnectionConfig.fromJsonString(prefs.getString(KEY_CONN_JSON, null))

    fun saveConnectionConfig(rawJson: String): ConnectionConfig {
        val parsed = ConnectionConfig.fromJsonString(rawJson)
        prefs.edit().putString(KEY_CONN_JSON, parsed.toJsonString()).apply()
        return parsed
    }

    fun loadUiPrefs(): String = prefs.getString(KEY_UI_PREFS, "") ?: ""

    fun saveUiPrefs(json: String) {
        prefs.edit().putString(KEY_UI_PREFS, json).apply()
    }

    companion object {
        private const val PREFS_NAME = "catlink_native_store_v1"
        private const val KEY_CONN_JSON = "connection_config_json"
        private const val KEY_UI_PREFS = "ui_prefs_json"
    }
}
