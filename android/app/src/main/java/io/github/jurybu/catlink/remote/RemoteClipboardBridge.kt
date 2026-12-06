package io.github.jurybu.catlink.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.RelayPushService
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Bidirectional UTF-8 clipboard & control-plane helper talking strictly over CatLink's local
 * loopback proxy (127.0.0.1:$localBridgePort), transparently working over both LAN and 5G 443.
 */
class RemoteClipboardBridge(
    private val context: Context,
    private val authTokenProvider: () -> String,
    private val deviceId: String,
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var lastSyncedSha: String = ""

    private fun localBaseUrl(): String? {
        val port = RelayPushService.localBridgePort
        return if (port > 0) "http://127.0.0.1:$port" else null
    }

    fun readPhoneClipboardText(): String {
        return try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return ""
            val clip = cm.primaryClip ?: return ""
            if (clip.itemCount <= 0) return ""
            clip.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
        } catch (_: Exception) {
            ""
        }
    }

    fun writePhoneClipboardText(text: String) {
        if (text.isEmpty()) return
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
            lastSyncedSha = sha256Hex(text)
            cm.setPrimaryClip(ClipData.newPlainText("CatLink Remote", text))
        } catch (_: Exception) {
        }
    }

    fun pushPhoneClipboardToPc(forceText: String? = null): Boolean {
        val text = forceText ?: readPhoneClipboardText()
        if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > 256 * 1024) return false
        val sha = sha256Hex(text)
        if (forceText == null && sha == lastSyncedSha) return true
        val base = localBaseUrl() ?: return false
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return false
        return try {
            val payload = JSONObject()
                .put("text", text)
                .put("sha256", sha)
                .put("origin_device_id", deviceId)
                .toString()
            val req = Request.Builder()
                .url("$base/api/v1/remote/clipboard")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                if (resp.isSuccessful) {
                    lastSyncedSha = sha
                    true
                } else {
                    false
                }
            }
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemoteClip", "pushPhoneClipboard failed: ${e.message}")
            false
        }
    }

    fun pullPcClipboardToPhone(): String? {
        val base = localBaseUrl() ?: return null
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return null
        return try {
            val req = Request.Builder()
                .url("$base/api/v1/remote/clipboard")
                .header("Authorization", "Bearer $token")
                .get()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val body = resp.body?.string().orEmpty()
                val root = JSONObject(body)
                val data = root.optJSONObject("data") ?: root
                val text = data.optString("text", "")
                val origin = data.optString("origin_device_id", "")
                if (text.isNotEmpty() && origin != deviceId) {
                    val sha = sha256Hex(text)
                    if (sha != lastSyncedSha) {
                        writePhoneClipboardText(text)
                    }
                    text
                } else {
                    null
                }
            }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Submits a generated 4-digit pairing PIN via CatLink Bridge's session/prepare endpoint so the
     * host bridge automatically confirms it with local Apollo without manual PIN typing.
     */
    fun confirmPinViaBridge(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        pin: String,
        clientUuid: String,
        clientName: String,
    ): Boolean {
        val base = localBaseUrl() ?: return false
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return false
        return try {
            val body = JSONObject()
                .put("device_id", spec.deviceId)
                .put("display_mode", spec.displayMode.wireValue)
                .put("width", spec.width)
                .put("height", spec.height)
                .put("fps", spec.fps)
                .put("bitrate_kbps", spec.effectiveBitrateKbps())
                .put("client_uuid", clientUuid)
                .put("client_name", clientName)
                .put("pin", pin)
                .put(
                    "transport",
                    if (spec.transport == RemoteSessionConfig.TransportKind.RELAY_443) "relay"
                    else spec.transport.wireValue
                )
                .toString()
            val req = Request.Builder()
                .url("$base/api/v1/remote/session/prepare")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                CatLinkDiagLogger.log("INFO", "RemotePair", "Bridge PIN confirm HTTP ${resp.code}")
                resp.isSuccessful
            }
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemotePair", "Bridge PIN confirm failed: ${e.message}")
            false
        }
    }

    fun notifySessionStopped(sessionId: String, immediate: Boolean = false) {
        val base = localBaseUrl() ?: return
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return
        try {
            val body = JSONObject()
                .put("session_id", sessionId)
                .put("immediate", immediate)
                .put("idle_shutdown_sec", if (immediate) 0 else 120)
                .toString()
            val req = Request.Builder()
                .url("$base/api/v1/remote/session/stop")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().close()
        } catch (_: Exception) {
        }
    }

    fun shutdown() {
        try {
            http.dispatcher.cancelAll()
            http.connectionPool.evictAll()
        } catch (_: Exception) {
        }
    }

    private fun sha256Hex(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val bytes = md.digest(text.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            sb.append(String.format("%02x", b.toInt() and 0xFF))
        }
        return sb.toString()
    }
}
