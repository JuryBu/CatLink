package io.github.jurybu.catlink

import okhttp3.OkHttpClient
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

object PinnedTlsClientFactory {

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format("%02x", b))
        }
        return sb.toString()
    }

    fun matchesPinnedFingerprint(certDerBytes: ByteArray, expectedHex: String): Boolean {
        val norm = ConnectionConfig.normalizeSha256(expectedHex)
        if (norm.length != 64) return false
        return sha256Hex(certDerBytes).equals(norm, ignoreCase = true)
    }

    fun defaultSystemTrustManager(): X509TrustManager {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    fun buildClient(endpoint: RelayEndpoint): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(45, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)

        val expectedPin = ConnectionConfig.normalizeSha256(endpoint.certSha256)
        val customSni = endpoint.sni.trim()

        if (expectedPin.length == 64) {
            val trustManager = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    if (chain.isEmpty()) throw CertificateException("Empty server certificate chain")
                    if (!matchesPinnedFingerprint(chain[0].encoded, expectedPin)) {
                        throw CertificateException("Server certificate SHA-256 mismatch")
                    }
                }
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }

            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())
            val baseFactory = sslContext.socketFactory
            val wrappedFactory = if (customSni.isNotEmpty()) {
                SniInjectingSocketFactory(baseFactory, customSni)
            } else {
                baseFactory
            }

            builder.sslSocketFactory(wrappedFactory, trustManager)
            builder.hostnameVerifier(HostnameVerifier { _, _ -> true })
        } else if (customSni.isNotEmpty()) {
            // Without a 64-hex pin, strictly use the OS system TrustManager and normal hostname validation
            val sysTm = defaultSystemTrustManager()
            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf<TrustManager>(sysTm), SecureRandom())
            builder.sslSocketFactory(SniInjectingSocketFactory(sslContext.socketFactory, customSni), sysTm)
        }

        return builder.build()
    }

    private class SniInjectingSocketFactory(
        private val delegate: SSLSocketFactory,
        private val sniHost: String,
    ) : SSLSocketFactory() {
        private fun applySni(socket: Socket): Socket {
            if (socket is SSLSocket) {
                val params = socket.sslParameters
                params.serverNames = listOf(SNIHostName(sniHost))
                socket.sslParameters = params
            }
            return socket
        }

        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
        override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket =
            applySni(delegate.createSocket(s, host, port, autoClose))
        override fun createSocket(host: String, port: Int): Socket =
            applySni(delegate.createSocket(host, port))
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            applySni(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress, port: Int): Socket =
            applySni(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            applySni(delegate.createSocket(address, port, localAddress, localPort))
    }
}

/**
 * Lightweight loopback HTTP bridge so WebView can seamlessly call pure-IP TLS 443 endpoints
 * with custom SNI and SHA-256 certificate pinning without Chromium WebView TLS/CORS limitations.
 */
class LocalHttpProxyBridge(
    private val endpointProvider: () -> RelayEndpoint?,
    private val tokenProvider: () -> String,
    private val clientProvider: (RelayEndpoint) -> OkHttpClient,
    private val rpcFallbackProvider: () -> CloudRelay5gTransport? = { null },
) {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val executor = Executors.newCachedThreadPool()

    @Volatile
    var localPort: Int = 0
        private set

    fun start(): Int {
        if (running.compareAndSet(false, true)) {
            val ss = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
            serverSocket = ss
            localPort = ss.localPort
            executor.execute { acceptLoop(ss) }
        }
        return localPort
    }

    fun stop() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        localPort = 0
        executor.shutdownNow()
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (running.get() && !ss.isClosed) {
            try {
                val client = ss.accept()
                client.soTimeout = 30_000
                executor.execute { handleSocket(client) }
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private fun handleSocket(socket: Socket) {
        socket.use { sock ->
            val input = sock.getInputStream()
            val output = sock.getOutputStream()
            val headBytes = readHeaderBlock(input) ?: return
            val headText = String(headBytes, Charsets.ISO_8859_1)
            val lines = headText.split("\r\n")
            if (lines.isEmpty()) return

            val reqParts = lines[0].split(" ")
            if (reqParts.size < 2) return
            val method = reqParts[0].uppercase()
            val rawPath = reqParts[1]

            val headers = LinkedHashMap<String, String>()
            for (i in 1 until lines.size) {
                val line = lines[i]
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase()] =
                        line.substring(colon + 1).trim()
                }
            }

            if (method == "OPTIONS") {
                writeSimpleResponse(output, 204, "No Content", "text/plain", ByteArray(0))
                return
            }

            val endpoint = endpointProvider()
            val rpc5g = rpcFallbackProvider()
            if ((endpoint == null || endpoint.url.isBlank()) && (rpc5g == null || !rpc5g.isConnected())) {
                val body = """{"ok":false,"error_code":"NOT_CONFIGURED","error_message":"尚未配置猫猫连线网关地址"}"""
                    .toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, 503, "Service Unavailable", "application/json; charset=utf-8", body)
                return
            }

            val contentLength = headers["content-length"]?.toIntOrNull()?.coerceIn(0, 64 * 1024 * 1024) ?: 0
            val reqBodyBytes = if (contentLength > 0) readExact(input, contentLength) else ByteArray(0)

            // Route via 5G dual-cloud encrypted RPC if active endpoint is cloud_rpc or no LAN HTTP endpoint
            if (rpc5g != null && rpc5g.isConnected() && (endpoint == null || endpoint.mode == "cloud_rpc")) {
                val qIdx = rawPath.indexOf('?')
                val pathOnly = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
                if (pathOnly.startsWith("/api/v1/files/") || pathOnly.startsWith("/api/v1/bundles/")) {
                    val errBody = """{"ok":false,"error_code":"BINARY_UNSUPPORTED_OVER_5G_RPC","error_message":"出门 5G 极轻加密信道仅支持纯文字与实时通知，大文件传图请切回局域网直连"}"""
                        .toByteArray(Charsets.UTF_8)
                    writeSimpleResponse(output, 400, "Bad Request", "application/json; charset=utf-8", errBody)
                    return
                }
                try {
                    val queryMap = LinkedHashMap<String, String>()
                    if (qIdx >= 0 && qIdx + 1 < rawPath.length) {
                        for (pair in rawPath.substring(qIdx + 1).split('&')) {
                            val eq = pair.indexOf('=')
                            if (eq > 0) {
                                queryMap[java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8")] =
                                    java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                            }
                        }
                    }
                    val bodyStr = if (reqBodyBytes.isNotEmpty()) String(reqBodyBytes, Charsets.UTF_8) else null
                    val rpcResp = rpc5g.dispatchRpc(method, pathOnly, queryMap, bodyStr)
                    val respBytes = rpcResp.bodyJson.toByteArray(Charsets.UTF_8)
                    writeSimpleResponse(output, rpcResp.status, "OK", "application/json; charset=utf-8", respBytes)
                    return
                } catch (e: Exception) {
                    val msg = (e.message ?: "rpc_5g_error").replace("\"", "'")
                    val errBody = """{"ok":false,"error_code":"CLOUD_5G_RPC_FAILED","error_message":"$msg"}"""
                        .toByteArray(Charsets.UTF_8)
                    writeSimpleResponse(output, 502, "Bad Gateway", "application/json; charset=utf-8", errBody)
                    return
                }
            }

            if (endpoint == null) {
                val errBody = """{"ok":false,"error_code":"UPSTREAM_UNREACHABLE","error_message":"无可用链路"}"""
                    .toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, 503, "Service Unavailable", "application/json; charset=utf-8", errBody)
                return
            }

            // Require caller-provided token (header or query) instead of silently injecting credentials for arbitrary local callers
            val configuredToken = tokenProvider().trim()
            val hasCallerAuth = headers.containsKey("authorization") || rawPath.contains("token=")
            if (configuredToken.isNotEmpty() && !hasCallerAuth && !rawPath.startsWith("/api/v1/health")) {
                val errBody = """{"ok":false,"error_code":"UNAUTHORIZED","error_message":"Missing caller authorization"}"""
                    .toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, 401, "Unauthorized", "application/json; charset=utf-8", errBody)
                return
            }

            val targetUrl = "${endpoint.url.trimEnd('/')}${if (rawPath.startsWith('/')) rawPath else "/$rawPath"}"
            val reqBuilder = Request.Builder().url(targetUrl)

            headers["authorization"]?.let { reqBuilder.header("Authorization", it) }
            headers["x-filename"]?.let { reqBuilder.header("X-Filename", it) }
            headers["x-file-name"]?.let { reqBuilder.header("X-Filename", it) }
            headers["x-mime-type"]?.let { reqBuilder.header("X-Mime-Type", it) }
            headers["range"]?.let { reqBuilder.header("Range", it) }

            val contentType = headers["content-type"]?.toMediaTypeOrNull()
            when (method) {
                "GET", "HEAD" -> reqBuilder.method(method, null)
                else -> reqBuilder.method(method, reqBodyBytes.toRequestBody(contentType))
            }

            try {
                clientProvider(endpoint).newCall(reqBuilder.build()).execute().use { resp ->
                    val respBytes = resp.body?.bytes() ?: ByteArray(0)
                    val respType = resp.header("Content-Type") ?: "application/octet-stream"
                    writeSimpleResponse(
                        output = output,
                        status = resp.code,
                        reason = resp.message.ifBlank { "OK" },
                        contentType = respType,
                        body = respBytes,
                        extraHeaders = buildList {
                            resp.header("Content-Disposition")?.let { add("Content-Disposition" to it) }
                            resp.header("Content-Range")?.let { add("Content-Range" to it) }
                            resp.header("Accept-Ranges")?.let { add("Accept-Ranges" to it) }
                        }
                    )
                }
            } catch (e: Exception) {
                // Automatic 5G dual-cloud RPC failover if LAN HTTP endpoint is unreachable
                if (rpc5g != null && rpc5g.isConnected()) {
                    try {
                        val qIdx = rawPath.indexOf('?')
                        val pathOnly = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
                        val queryMap = LinkedHashMap<String, String>()
                        if (qIdx >= 0 && qIdx + 1 < rawPath.length) {
                            for (pair in rawPath.substring(qIdx + 1).split('&')) {
                                val eq = pair.indexOf('=')
                                if (eq > 0) {
                                    queryMap[java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8")] =
                                        java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                                }
                            }
                        }
                        val bodyStr = if (reqBodyBytes.isNotEmpty()) String(reqBodyBytes, Charsets.UTF_8) else null
                        val rpcResp = rpc5g.dispatchRpc(method, pathOnly, queryMap, bodyStr)
                        writeSimpleResponse(
                            output,
                            rpcResp.status,
                            "OK",
                            "application/json; charset=utf-8",
                            rpcResp.bodyJson.toByteArray(Charsets.UTF_8)
                        )
                        return
                    } catch (_: Exception) {
                    }
                }
                val msg = (e.message ?: "upstream_error").replace("\"", "'")
                val errBody = """{"ok":false,"error_code":"UPSTREAM_UNREACHABLE","error_message":"$msg"}"""
                    .toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, 502, "Bad Gateway", "application/json; charset=utf-8", errBody)
            }
        }
    }

    private fun readHeaderBlock(input: InputStream): ByteArray? {
        val baos = ByteArrayOutputStream()
        var state = 0
        while (baos.size() < 65536) {
            val b = input.read()
            if (b < 0) return if (baos.size() == 0) null else baos.toByteArray()
            baos.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> return baos.toByteArray()
                b == '\r'.code -> 1
                else -> 0
            }
        }
        return baos.toByteArray()
    }

    private fun readExact(input: InputStream, count: Int): ByteArray {
        val out = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val read = input.read(out, offset, count - offset)
            if (read <= 0) break
            offset += read
        }
        return if (offset == count) out else out.copyOf(offset)
    }

    private fun writeSimpleResponse(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: ByteArray,
        extraHeaders: List<Pair<String, String>> = emptyList(),
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        sb.append("Content-Type: ").append(contentType).append("\r\n")
        sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("Access-Control-Allow-Origin: https://appassets.androidplatform.net\r\n")
        sb.append("Vary: Origin\r\n")
        sb.append("Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n")
        sb.append("Access-Control-Allow-Headers: Authorization, Content-Type, X-Filename, X-File-Name, X-Mime-Type, Range\r\n")
        sb.append("Cache-Control: no-store\r\n")
        sb.append("Connection: close\r\n")
        for ((k, v) in extraHeaders) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (body.isNotEmpty()) {
            output.write(body)
        }
        output.flush()
    }
}
