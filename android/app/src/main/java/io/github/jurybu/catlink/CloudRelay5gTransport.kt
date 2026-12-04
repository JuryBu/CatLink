package io.github.jurybu.catlink

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.URI
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.Inflater
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class RpcHttpResponse(
    val status: Int,
    val bodyJson: String,
)

/**
 * Native 5G / off-LAN dual-cloud TCP 443 encrypted transport (CRLY\x01 + ChaCha20-Poly1305 + catlink_rpc).
 * Shares one low-power TLS connection for both RPC requests and real-time P_owner push notifications.
 */
class CloudRelay5gTransport(
    private val endpoints: List<RelayEndpoint>,
    private val clusterSecret: String,
    private val authToken: String,
    private val ownerEntity: String = "P_owner",
    private val rpcEntity: String = "L_catlink_rpc",
    private val peerId: String = "P_owner_android",
    private val machineId: String = "android",
    private val onRealtimeEvent: (String) -> Unit,
    private val onConnectionState: (Boolean, String) -> Unit,
) {
    private val running = AtomicBoolean(false)
    private val connected = AtomicBoolean(false)
    private val writeLock = Any()
    private val pendingRpcs = ConcurrentHashMap<String, CompletableFuture<RpcHttpResponse>>()
    private val random = SecureRandom()
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val pingExecutor = Executors.newSingleThreadScheduledExecutor()
    private var endpointCursor = 0

    @Volatile
    private var socket: SSLSocket? = null

    @Volatile
    private var outStream: OutputStream? = null

    fun isConnected(): Boolean = connected.get()

    fun start() {
        if (!running.compareAndSet(false, true)) return
        ioExecutor.execute { connectAndReadLoop() }
        pingExecutor.scheduleAtFixedRate({
            if (connected.get()) {
                try {
                    val ping = JSONObject().put("ts_ms", System.currentTimeMillis()).toString()
                    sendFrame(0x06, ping.toByteArray(Charsets.UTF_8))
                } catch (_: Exception) {
                }
            }
        }, 25, 25, TimeUnit.SECONDS)
    }

    fun stop() {
        running.set(false)
        connected.set(false)
        try {
            socket?.close()
        } catch (_: Exception) {
        }
        socket = null
        outStream = null
        for ((_, fut) in pendingRpcs) {
            fut.completeExceptionally(IllegalStateException("5G cloud transport closed"))
        }
        pendingRpcs.clear()
        pingExecutor.shutdownNow()
        ioExecutor.shutdownNow()
    }

    fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long = 15_000L,
    ): RpcHttpResponse {
        if (!connected.get()) {
            throw IllegalStateException("双云 443 加密通道尚未就绪")
        }
        val nowMs = System.currentTimeMillis()
        val reqId = "rpc_${nowMs}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val upperMethod = method.uppercase()
        val parsedBody: Any? = if (!bodyJson.isNullOrBlank()) {
            val trimmed = bodyJson.trim()
            try {
                when {
                    trimmed.startsWith("{") -> JSONObject(trimmed)
                    trimmed.startsWith("[") -> JSONArray(trimmed)
                    else -> bodyJson
                }
            } catch (_: Exception) {
                bodyJson
            }
        } else {
            null
        }
        val proofV2 = CatLinkRelayCrypto.computeRpcTokenProofV2(
            authToken = authToken,
            reqId = reqId,
            tsMs = nowMs,
            method = upperMethod,
            path = path,
            query = query,
            body = parsedBody,
            replyEntity = ownerEntity,
        )
        val future = CompletableFuture<RpcHttpResponse>()
        pendingRpcs[reqId] = future

        try {
            val reqObj = JSONObject()
            reqObj.put("req_id", reqId)
            reqObj.put("ts_ms", nowMs)
            reqObj.put("method", upperMethod)
            reqObj.put("path", path)
            val qObj = JSONObject()
            for ((k, v) in query) qObj.put(k, v)
            reqObj.put("query", qObj)
            reqObj.put("body", parsedBody ?: JSONObject.NULL)
            reqObj.put("reply_entity", ownerEntity)
            reqObj.put("token_proof_v2", proofV2)
            reqObj.put("token_proof", proofV2)

            val plainPayload = JSONObject()
                .put("op", "catlink_rpc")
                .put("source", peerId)
                .put("recipients", JSONArray().put(rpcEntity))
                .put("body", reqObj.toString())
                .toString()

            val msgId = "msg_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
            val createdAt = System.currentTimeMillis()
            val rawPlain = plainPayload.toByteArray(Charsets.UTF_8)
            val nonce = ByteArray(12).also { random.nextBytes(it) }
            val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, rpcEntity)
            val aad = CatLinkRelayCrypto.buildEnvelopeAad(msgId, peerId, rpcEntity, "system_control", createdAt)
            val encrypted = CatLinkRelayCrypto.chacha20Poly1305Encrypt(key, nonce, rawPlain, aad)

            val env = JSONObject()
                .put("msg_id", msgId)
                .put("dedupe_key", "catlink-rpc-req:$reqId")
                .put("from_peer", peerId)
                .put("from_machine", machineId)
                .put("target_entity", rpcEntity)
                .put("origin_kind", "system_control")
                .put("created_at_ms", createdAt)
                .put("compression", "none")
                .put("nonce_hex", CatLinkRelayCrypto.toHex(nonce))
                .put("ciphertext_b64", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .put("plain_sha256", CatLinkRelayCrypto.sha256Hex(rawPlain))

            sendFrame(0x10, env.toString().toByteArray(Charsets.UTF_8))
            return future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } finally {
            pendingRpcs.remove(reqId)
        }
    }

    private fun connectAndReadLoop() {
        if (endpoints.isEmpty()) return
        var backoffMs = 2000L
        while (running.get()) {
            val currentEp = endpoints[endpointCursor % endpoints.size]
            try {
                val uri = URI(currentEp.url)
                val host = uri.host ?: throw IllegalArgumentException("Invalid endpoint host")
                val port = if (uri.port > 0) uri.port else 443
                val sslSock = openPinnedSocket(currentEp, host, port)
                socket = sslSock
                val input = DataInputStream(BufferedInputStream(sslSock.inputStream))
                val output = sslSock.outputStream
                outStream = output

                // 1. Send CRLY\x01 preface
                synchronized(writeLock) {
                    output.write(CatLinkRelayCrypto.WIRE_PREFACE)
                    output.flush()
                }

                // 2. Read 0x01 SERVER_HELLO
                val (helloType, helloBytes) = readFrame(input)
                if (helloType != 0x01) throw IllegalStateException("Expected SERVER_HELLO, got $helloType")
                val hello = JSONObject(String(helloBytes, Charsets.UTF_8))
                val challenge = hello.getString("challenge")

                // 3. Send 0x02 CLIENT_AUTH
                val ts = System.currentTimeMillis()
                val hmac = CatLinkRelayCrypto.computeAuthHmac(
                    clusterSecret = clusterSecret,
                    challenge = challenge,
                    peerId = peerId,
                    machineId = machineId,
                    role = "client",
                    timestampMs = ts,
                )
                val authObj = JSONObject()
                    .put("peer_id", peerId)
                    .put("machine_id", machineId)
                    .put("role", "client")
                    .put("timestamp_ms", ts)
                    .put("auth_hmac", hmac)
                    .put("subscribed_entities", JSONArray().put(ownerEntity))
                sendFrame(0x02, authObj.toString().toByteArray(Charsets.UTF_8))

                // 4. Read 0x03 AUTH_OK
                val (okType, okBytes) = readFrame(input)
                if (okType != 0x03) {
                    throw SecurityException("Auth rejected (frame=$okType): ${String(okBytes, Charsets.UTF_8)}")
                }

                connected.set(true)
                backoffMs = 2000L
                onConnectionState(true, "${currentEp.label.ifBlank { "双云443" }} 5G加密直连")

                // 5. Frame dispatch loop
                while (running.get()) {
                    val (fType, fPayload) = readFrame(input)
                    handleIncomingFrame(fType, fPayload)
                }
            } catch (e: Exception) {
                connected.set(false)
                try {
                    socket?.close()
                } catch (_: Exception) {
                }
                socket = null
                outStream = null
                if (!running.get()) break
                if (endpoints.size > 1) {
                    endpointCursor = (endpointCursor + 1) % endpoints.size
                }
                onConnectionState(false, "双云切换重连中 (${e.message ?: "网络波动"})")
                try {
                    Thread.sleep(backoffMs)
                } catch (_: InterruptedException) {
                    break
                }
                backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
            }
        }
    }

    private fun handleIncomingFrame(frameType: Int, payloadBytes: ByteArray) {
        if (frameType == 0x10) {
            val env = JSONObject(String(payloadBytes, Charsets.UTF_8))
            val msgId = env.optString("msg_id", "")
            val fromPeer = env.optString("from_peer", "")
            val targetEntity = env.optString("target_entity", ownerEntity)
            val originKind = env.optString("origin_kind", "agent_peer")
            val createdAt = env.optLong("created_at_ms", System.currentTimeMillis())
            val nonceHex = env.optString("nonce_hex", "")
            val ctB64 = env.optString("ciphertext_b64", "")
            if (nonceHex.length != 24 || ctB64.isEmpty()) return

            val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, targetEntity)
            val aad = CatLinkRelayCrypto.buildEnvelopeAad(msgId, fromPeer, targetEntity, originKind, createdAt)
            val combined = Base64.decode(ctB64, Base64.DEFAULT)
            val compression = env.optString("compression", "none")
            val plainSha256 = env.optString("plain_sha256", "")
            val decrypted = CatLinkRelayCrypto.chacha20Poly1305Decrypt(
                key,
                CatLinkRelayCrypto.fromHex(nonceHex),
                combined,
                aad
            )
            val plainBytes = CatLinkRelayCrypto.decompressEnvelopePayload(
                decrypted = decrypted,
                compression = compression,
                expectedPlainSha256 = plainSha256,
                maxOutputBytes = 4 * 1024 * 1024,
            )
            val payloadObj = JSONObject(String(plainBytes, Charsets.UTF_8))
            val op = payloadObj.optString("op", "message")

            if (op == "catlink_rpc_reply") {
                val meta = payloadObj.optJSONObject("meta") ?: return
                val reqId = meta.optString("req_id", "")
                val status = meta.optInt("status", 200)
                val encoding = meta.optString("encoding", "json")
                var bodyStr = payloadObj.optString("body", "{}")
                if (encoding == "deflate-base64") {
                    bodyStr = inflateZlibBase64(bodyStr)
                }
                pendingRpcs.remove(reqId)?.complete(RpcHttpResponse(status, bodyStr))
                return
            }

            if (op == "catlink_read_sync") {
                val meta = payloadObj.optJSONObject("meta") ?: return
                val eid = meta.optString("entity_id", "")
                val ver = meta.optLong("read_cursor_seq", 0L).toString()
                val expected = CatLinkRelayCrypto.computeSyncProof(authToken, op, eid, ver)
                if (eid.isNotEmpty() && meta.optString("sync_proof", "").equals(expected, ignoreCase = true)) {
                    onRealtimeEvent(JSONObject().put("type", "read_sync").put("data", meta).toString())
                }
                return
            }

            if (op == "catlink_pref_sync") {
                val meta = payloadObj.optJSONObject("meta") ?: return
                val eid = meta.optString("entity_id", "")
                val ver = meta.optLong("updated_at_ms", 0L).toString()
                val expected = CatLinkRelayCrypto.computeSyncProof(authToken, op, eid, ver)
                if (eid.isNotEmpty() && meta.optString("sync_proof", "").equals(expected, ignoreCase = true)) {
                    onRealtimeEvent(JSONObject().put("type", "conversation_pref_updated").put("data", meta).toString())
                }
                return
            }

            if (op == "catlink_profile_sync") {
                val meta = payloadObj.optJSONObject("meta") ?: return
                val bodyStr = payloadObj.optString("body", "")
                val profileJson = try {
                    if (bodyStr.isNotBlank()) JSONObject(bodyStr) else meta.optJSONObject("profile")
                } catch (_: Exception) {
                    null
                }
                if (profileJson != null) {
                    onRealtimeEvent(JSONObject().put("type", "profile_sync").put("data", profileJson).toString())
                }
                return
            }

            val logicalTarget = payloadObj.optJSONObject("meta")?.optString("conversation_entity", targetEntity)
                ?.ifBlank { targetEntity } ?: targetEntity

            val clean = JSONObject()
                .put("msg_id", msgId)
                .put("dedupe_key", env.optString("dedupe_key", msgId))
                .put("target_entity", logicalTarget)
                .put("from_peer", fromPeer)
                .put("from_machine", env.optString("from_machine", ""))
                .put("origin_kind", originKind)
                .put("created_at_ms", createdAt)
                .put("op", op)
                .put("body", payloadObj.optString("body", ""))
                .put("meta", payloadObj.optJSONObject("meta") ?: JSONObject())
                .put("bundle_ref", payloadObj.opt("bundle_ref") ?: JSONObject.NULL)
                .put("sender_display", payloadObj.optJSONObject("sender_display") ?: JSONObject().put("title", fromPeer))
                .put("states", JSONArray())

            if (op == "owner_outbound" && (logicalTarget == "owner:inbox" || logicalTarget == "P_owner")) {
                onRealtimeEvent(JSONObject().put("type", "owner_notification").put("data", clean).toString())
            } else {
                onRealtimeEvent(JSONObject().put("type", "message").put("data", clean).toString())
            }
        } else if (frameType == 0x12) {
            val st = JSONObject(String(payloadBytes, Charsets.UTF_8))
            onRealtimeEvent(JSONObject().put("type", "state_update").put("data", st).toString())
        }
    }

    private fun openPinnedSocket(ep: RelayEndpoint, host: String, port: Int): SSLSocket {
        val expectedPin = ConnectionConfig.normalizeSha256(ep.certSha256)
        val tm: X509TrustManager = if (expectedPin.length == 64) {
            object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    if (chain.isEmpty()) throw CertificateException("Empty server certificate chain")
                    if (!PinnedTlsClientFactory.matchesPinnedFingerprint(chain[0].encoded, expectedPin)) {
                        throw CertificateException("Server certificate SHA-256 mismatch")
                    }
                }
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
        } else {
            PinnedTlsClientFactory.defaultSystemTrustManager()
        }
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf<TrustManager>(tm), random)
        val sock = ctx.socketFactory.createSocket() as SSLSocket
        val sni = ep.sni.trim()
        if (sni.isNotEmpty()) {
            val params = sock.sslParameters
            params.serverNames = listOf(SNIHostName(sni))
            sock.sslParameters = params
        }
        sock.connect(InetSocketAddress(host, port), 8000)
        sock.soTimeout = 0
        sock.startHandshake()
        return sock
    }

    private fun sendFrame(frameType: Int, payload: ByteArray) {
        val out = outStream ?: throw IllegalStateException("Socket not connected")
        val encoded = CatLinkRelayCrypto.encodeWireFrame(frameType, payload)
        synchronized(writeLock) {
            out.write(encoded)
            out.flush()
        }
    }

    private fun readFrame(input: DataInputStream): Pair<Int, ByteArray> {
        val frameType = input.readUnsignedByte()
        val len = input.readInt()
        if (len < 0 || len > 16 * 1024 * 1024) {
            throw IllegalStateException("Invalid frame length: $len")
        }
        val buf = ByteArray(len)
        input.readFully(buf)
        return frameType to buf
    }

    private fun inflateZlibBase64(b64: String): String {
        val compressed = Base64.decode(b64, Base64.DEFAULT)
        val inflated = CatLinkRelayCrypto.inflateBounded(compressed, nowrap = false, maxOutputBytes = 2 * 1024 * 1024)
        return String(inflated, Charsets.UTF_8)
    }
}
