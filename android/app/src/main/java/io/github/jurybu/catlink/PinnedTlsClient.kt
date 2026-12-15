package io.github.jurybu.catlink

import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.EventListener
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

object PinnedTlsClientFactory {

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format(Locale.ROOT, "%02x", b))
        }
        return sb.toString()
    }

    fun matchesPinnedFingerprint(certDerBytes: ByteArray, expectedHex: String): Boolean {
        val norm = ConnectionConfig.normalizeSha256(expectedHex).lowercase(Locale.ROOT)
        if (norm.length != 64) return false
        val actual = sha256Hex(certDerBytes).lowercase(Locale.ROOT)
        return MessageDigest.isEqual(
            actual.toByteArray(Charsets.UTF_8),
            norm.toByteArray(Charsets.UTF_8),
        )
    }

    fun defaultSystemTrustManager(): X509TrustManager {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    fun buildClient(endpoint: RelayEndpoint): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(3500, TimeUnit.MILLISECONDS)
            .readTimeout(300, TimeUnit.SECONDS)
            .writeTimeout(300, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            // Keep idle pooled connections strictly shorter than Node.js's default 5s keepAliveTimeout
            // so the client gracefully retires idle sockets before the server sends a half-close FIN.
            .connectionPool(ConnectionPool(5, 2500, TimeUnit.MILLISECONDS))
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
 * Minimal 5G transport surface consumed by [LocalHttpProxyBridge], decoupling the loopback
 * proxy from concrete [CloudRelay5gTransport] instances for deterministic JVM testing.
 */
interface Proxy5gTransport {
    fun isConnected(): Boolean
    fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long = 15_000L,
    ): RpcHttpResponse

    fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
    ): RpcHttpResponse

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
    ): DownloadedFileResult
}

private class CloudRelay5gTransportAdapter(
    private val delegate: CloudRelay5gTransport,
) : Proxy5gTransport {
    override fun isConnected(): Boolean = delegate.isConnected()

    override fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long,
    ): RpcHttpResponse = delegate.dispatchRpc(method, path, query, bodyJson, timeoutMs)

    override fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
    ): RpcHttpResponse = delegate.uploadFileOver5g(input, contentLength, fileName, mimeType, scope, tempDir)

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
    ): DownloadedFileResult = delegate.downloadFileOver5g(fileId, query, tempDir)
}

/**
 * Lightweight loopback HTTP bridge so WebView can seamlessly call pure-IP TLS 443 endpoints
 * with custom SNI and SHA-256 certificate pinning, and stream up to 64 MiB attachments over
 * both LAN direct HTTP and 5G native binary CBIN-V1 bundle frames with bounded RAM.
 */
class LocalHttpProxyBridge(
    private val endpointProvider: () -> RelayEndpoint?,
    private val tokenProvider: () -> String,
    private val clientProvider: (RelayEndpoint) -> OkHttpClient,
    private val rpcFallbackProvider: () -> CloudRelay5gTransport? = { null },
    private val tempDirProvider: () -> File = { File(System.getProperty("java.io.tmpdir") ?: "/data/local/tmp") },
    private val rpcTransportProvider: (() -> Proxy5gTransport?)? = null,
    private val isLanConnectedProvider: () -> Boolean = { false },
) {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val workerThreadSeq = AtomicInteger(0)

    @Volatile
    internal var onWorkerFinishedForTest: (() -> Unit)? = null

    @Volatile
    internal var onWorkerUncaughtForTest: ((Throwable) -> Unit)? = null

    private val acceptExecutor = Executors.newSingleThreadExecutor()
    private val workerExecutor = ThreadPoolExecutor(
        12,
        32,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(64),
        ThreadFactory { runnable ->
            Thread(runnable, "catlink-proxy-worker-${workerThreadSeq.incrementAndGet()}").apply {
                uncaughtExceptionHandler = Thread.UncaughtExceptionHandler { thread, throwable ->
                    val hook = onWorkerUncaughtForTest
                    if (hook != null) {
                        hook.invoke(throwable)
                    } else {
                        val defaultHandler = Thread.getDefaultUncaughtExceptionHandler()
                        if (defaultHandler != null) {
                            defaultHandler.uncaughtException(thread, throwable)
                        } else {
                            thread.threadGroup?.uncaughtException(thread, throwable)
                        }
                    }
                }
            }
        },
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    private fun resolveRpc5g(): Proxy5gTransport? =
        rpcTransportProvider?.invoke() ?: rpcFallbackProvider()?.let { CloudRelay5gTransportAdapter(it) }

    /**
     * Briefly waits for an in-progress 5G cloud-array handshake (typically 80-250ms) so requests
     * fired right after app launch, network switch, or foreground resume do not needlessly fail
     * with 503 or fall through to an unreachable home LAN IP on campus/external Wi-Fi.
     */
    private fun awaitRpc5gConnected(
        maxWaitMs: Long = CLOUD_READY_WAIT_MS,
        clientSocket: Socket? = null,
    ): Proxy5gTransport? {
        val immediate = resolveRpc5g()
        if (immediate != null && immediate.isConnected()) return immediate
        if (immediate == null || maxWaitMs <= 0L) return null
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxWaitMs)
        while (running.get() && System.nanoTime() < deadline) {
            if (clientSocket != null && (clientSocket.isClosed || clientSocket.isInputShutdown)) {
                return null
            }
            try {
                Thread.sleep(50L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return null
            }
            val candidate = resolveRpc5g()
            if (candidate != null && candidate.isConnected()) return candidate
        }
        val finalCandidate = resolveRpc5g()
        return if (finalCandidate != null && finalCandidate.isConnected()) finalCandidate else null
    }

    @Volatile
    var localPort: Int = 0
        private set

    fun start(): Int {
        if (running.compareAndSet(false, true)) {
            val ss = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
            serverSocket = ss
            localPort = ss.localPort
            acceptExecutor.execute { acceptLoop(ss) }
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
        acceptExecutor.shutdownNow()
        workerExecutor.shutdownNow()
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (running.get() && !ss.isClosed) {
            try {
                val client = ss.accept()
                client.soTimeout = SOCKET_TIMEOUT_MS
                try {
                    workerExecutor.execute {
                        try {
                            handleSocket(client)
                        } catch (e: IOException) {
                            // Client WebView timed out, aborted fetch, or went to background before response write finished.
                            // Never let expected Broken pipe / Connection reset exceptions escape worker threads and crash the app.
                            if (!isExpectedClientDisconnect(e)) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Proxy",
                                    "Client socket I/O ended: ${e.javaClass.simpleName}: ${e.message ?: "io"}"
                                )
                            }
                        } catch (e: Exception) {
                            CatLinkDiagLogger.log(
                                "WARN",
                                "Proxy",
                                "Unhandled proxy worker error: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                            )
                        } finally {
                            onWorkerFinishedForTest?.invoke()
                        }
                    }
                } catch (_: RejectedExecutionException) {
                    try {
                        client.use { sock ->
                            writeJsonError(
                                sock.getOutputStream(),
                                503,
                                "Service Unavailable",
                                "BRIDGE_BUSY",
                                "本地代理并发繁忙，请稍后重试",
                            )
                        }
                    } catch (_: Exception) {
                    }
                }
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private fun handleSocket(socket: Socket) {
        socket.use { sock ->
            val input = BufferedInputStream(sock.getInputStream(), STREAM_BUF_BYTES)
            val output = sock.getOutputStream()
            val headBytes = readHeaderBlock(input) ?: return
            val headText = String(headBytes, Charsets.ISO_8859_1)
            val lines = headText.split("\r\n")
            if (lines.isEmpty()) return

            val reqParts = lines[0].split(" ")
            if (reqParts.size < 2) return
            val method = reqParts[0].uppercase(Locale.ROOT)
            val rawPath = reqParts[1]

            val headers = LinkedHashMap<String, String>()
            for (i in 1 until lines.size) {
                val line = lines[i]
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase(Locale.ROOT)] =
                        line.substring(colon + 1).trim()
                }
            }

            if (method == "OPTIONS") {
                writeSimpleResponse(output, 204, "No Content", "text/plain", ByteArray(0))
                return
            }

            val qIdx = rawPath.indexOf('?')
            val pathOnly = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
            val queryMap = parseQueryString(if (qIdx >= 0 && qIdx + 1 < rawPath.length) rawPath.substring(qIdx + 1) else "")

            // Constant-time strict caller token authentication before touching any 5G or LAN upstream
            val configuredToken = tokenProvider().trim()
            if (configuredToken.isNotEmpty() && pathOnly != "/api/v1/health") {
                val providedToken = extractCallerToken(method, pathOnly, headers, queryMap)
                val tokenOk = providedToken != null && MessageDigest.isEqual(
                    providedToken.toByteArray(Charsets.UTF_8),
                    configuredToken.toByteArray(Charsets.UTF_8),
                )
                if (!tokenOk) {
                    writeJsonError(output, 401, "Unauthorized", "UNAUTHORIZED", "Missing or invalid caller authorization")
                    return
                }
            }

            val transferEncoding = headers["transfer-encoding"]?.lowercase(Locale.ROOT).orEmpty()
            if (transferEncoding.contains("chunked")) {
                writeJsonError(
                    output,
                    411,
                    "Length Required",
                    "LENGTH_REQUIRED",
                    "Chunked transfer encoding is not supported; Content-Length is required",
                )
                return
            }

            val endpoint = endpointProvider()
            val rpc5g = resolveRpc5g()
            if ((endpoint == null || endpoint.url.isBlank()) && (rpc5g == null || !rpc5g.isConnected())) {
                writeJsonError(output, 503, "Service Unavailable", "NOT_CONFIGURED", "尚未配置猫猫连线网关地址")
                return
            }

            val contentLengthHeader = headers["content-length"]
            val contentLength = if (contentLengthHeader != null) {
                val parsed = contentLengthHeader.toLongOrNull()
                if (parsed == null || parsed < 0L) {
                    writeJsonError(output, 400, "Bad Request", "INVALID_CONTENT_LENGTH", "非法的 Content-Length")
                    return
                }
                parsed
            } else {
                0L
            }
            if (contentLength > MAX_FILE_UPLOAD_BYTES) {
                writeJsonError(output, 413, "Payload Too Large", "FILE_TOO_LARGE", "单文件大小不能超过 64 MiB")
                return
            }

            val isUploadRoute = method == "POST" && (pathOnly == "/api/v1/files/upload" || pathOnly == "/api/v1/uploads")
            val thumbUploadFileId = extractFileThumbUploadId(method, pathOnly)
            val downloadFileId = extractFileDownloadId(method, pathOnly)

            if (thumbUploadFileId != null) {
                val isJsonContent = headers["content-type"]?.lowercase(Locale.ROOT)?.contains("application/json") == true
                if (contentLength <= 0L) {
                    writeJsonError(output, 400, "Bad Request", "THUMB_INVALID", "缩略图内容不能为空")
                    return
                }
                val maxThumbBytes = if (isJsonContent) MAX_THUMB_JSON_BODY_BYTES else MAX_THUMB_UPLOAD_BYTES
                if (contentLength > maxThumbBytes) {
                    writeJsonError(output, 413, "Payload Too Large", "THUMB_TOO_LARGE", "缩略图大小不能超过 128 KiB")
                    return
                }
            }

            // 1. Primary 5G cloud-array mode (cloud_rpc endpoint or no LAN HTTP endpoint).
            //    When endpoint is cloud_rpc and 5G is mid-handshake (100-250ms), wait briefly before failing 503.
            val activeRpc5g = if (endpoint == null || endpoint.mode == "cloud_rpc") {
                awaitRpc5gConnected(if (endpoint?.mode == "cloud_rpc") CLOUD_READY_WAIT_MS else 0L, socket)
            } else {
                if (rpc5g != null && rpc5g.isConnected()) rpc5g else null
            }
            if (activeRpc5g != null && (endpoint == null || endpoint.mode == "cloud_rpc")) {
                if (isUploadRoute) {
                    handle5gFileUpload(
                        rpc5g = activeRpc5g,
                        input = BoundedInputStream(input, contentLength),
                        contentLength = contentLength,
                        headers = headers,
                        queryMap = queryMap,
                        output = output,
                    )
                    return
                }
                if (thumbUploadFileId != null) {
                    val rawBytes = readExact(input, contentLength.toInt())
                    if (rawBytes.size.toLong() != contentLength) {
                        writeJsonError(output, 400, "Bad Request", "THUMB_INVALID", "缩略图请求流提前中断")
                        return
                    }
                    handle5gThumbUpload(
                        rpc5g = activeRpc5g,
                        pathOnly = pathOnly,
                        headers = headers,
                        queryMap = queryMap,
                        rawBytes = rawBytes,
                        output = output,
                    )
                    return
                }
                if (downloadFileId != null) {
                    handle5gFileDownload(
                        rpc5g = activeRpc5g,
                        method = method,
                        fileId = downloadFileId,
                        headers = headers,
                        queryMap = queryMap,
                        output = output,
                    )
                    return
                }
                handle5gJsonRpc(
                    rpc5g = activeRpc5g,
                    method = method,
                    pathOnly = pathOnly,
                    queryMap = queryMap,
                    input = input,
                    contentLength = contentLength,
                    output = output,
                )
                return
            }

            if (endpoint == null) {
                writeJsonError(output, 503, "Service Unavailable", "UPSTREAM_UNREACHABLE", "无可用链路")
                return
            }
            if (endpoint.mode == "cloud_rpc") {
                CatLinkDiagLogger.log("WARN", "Proxy", "5G channel not ready (503) for $method $pathOnly")
                writeJsonError(output, 503, "Service Unavailable", "CLOUD_5G_CONNECTING", "云阵列 5G 加密通道正在重连，请稍候")
                return
            }

            // 2. LAN direct streaming mode with zero whole-body ByteArray buffering for large files
            //    and seamless 5G failover if LAN becomes unreachable before response headers are sent.
            val targetUrl = "${endpoint.url.trimEnd('/')}${if (rawPath.startsWith('/')) rawPath else "/$rawPath"}"
            val contentType = headers["content-type"]?.toMediaTypeOrNull()
            val hasRpc5gTransport = rpc5g != null

            var stagedUploadFile: File? = null
            var smallBodyBytes: ByteArray? = null
            var headersSent = false

            try {
                val reqBuilder = try {
                    Request.Builder().url(targetUrl)
                } catch (e: IllegalArgumentException) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "Proxy",
                        "Invalid upstream URL for $method $pathOnly: ${e.message ?: "bad_url"}"
                    )
                    writeJsonError(output, 400, "Bad Request", "INVALID_UPSTREAM_URL", "无效的网关请求地址")
                    return
                }

                headers["authorization"]?.let { reqBuilder.header("Authorization", it) }
                headers["x-filename"]?.let { reqBuilder.header("X-Filename", it) }
                headers["x-file-name"]?.let { reqBuilder.header("X-Filename", it) }
                headers["x-mime-type"]?.let { reqBuilder.header("X-Mime-Type", it) }
                headers["x-catlink-scope"]?.let { reqBuilder.header("X-CatLink-Scope", it) }
                headers["range"]?.let { reqBuilder.header("Range", it) }
                headers["if-none-match"]?.let { reqBuilder.header("If-None-Match", it) }

                val upstreamWriteStarted = AtomicBoolean(false)
                val shouldStageUploadForFailover = isUploadRoute &&
                    hasRpc5gTransport &&
                    (!isLanConnectedProvider() || contentLength <= MAX_LAN_STAGE_FAILOVER_BYTES)

                // Read replayable request body once upfront so a stale pooled Keep-Alive FIN can safely
                // retry on a fresh socket while still blocking blind replays after fresh-socket writes.
                var streamingBody: RequestBody? = null
                when (method) {
                    "GET", "HEAD" -> Unit
                    "DELETE" -> {
                        if (contentLength in 1L..MAX_JSON_RPC_BODY_BYTES) {
                            smallBodyBytes = readExact(input, contentLength.toInt())
                        } else if (contentLength > MAX_JSON_RPC_BODY_BYTES) {
                            streamingBody = StreamingInputRequestBody(BoundedInputStream(input, contentLength), contentLength, contentType)
                        }
                    }
                    else -> {
                        if (contentLength == 0L) {
                            smallBodyBytes = ByteArray(0)
                        } else if (shouldStageUploadForFailover) {
                            // Stream to app cacheDir temp file (64 KiB buffer, zero OOM) so LAN connect
                            // failure can seamlessly failover to 5G CBIN-V1 chunked upload even if 5G connects mid-flight.
                            stagedUploadFile = stageStreamToTempFile(BoundedInputStream(input, contentLength), contentLength)
                        } else if (isUploadRoute || contentLength > MAX_JSON_RPC_BODY_BYTES) {
                            // Direct 64 KiB streaming pipe from socket to OkHttp with zero ByteArray copy.
                            streamingBody = StreamingInputRequestBody(BoundedInputStream(input, contentLength), contentLength, contentType)
                        } else {
                            // Small JSON body (<= 2 MiB): keep in memory so LAN connect failure can failover to 5G RPC.
                            smallBodyBytes = readExact(input, contentLength.toInt())
                        }
                    }
                }

                fun buildUpstreamRequest(): Request {
                    val b = reqBuilder.build().newBuilder()
                    when (method) {
                        "GET", "HEAD" -> b.method(method, null)
                        "DELETE" -> {
                            val sb = smallBodyBytes
                            val st = streamingBody
                            when {
                                contentLength == 0L -> b.method(method, null)
                                sb != null -> b.method(method, TrackingRequestBody(sb.toRequestBody(contentType), upstreamWriteStarted))
                                st != null -> b.method(method, TrackingRequestBody(st, upstreamWriteStarted))
                                else -> b.method(method, null)
                            }
                        }
                        else -> {
                            val stage = stagedUploadFile
                            val sb = smallBodyBytes
                            val st = streamingBody
                            when {
                                stage != null -> b.method(
                                    method,
                                    TrackingRequestBody(FileStreamingRequestBody(stage, contentLength, contentType), upstreamWriteStarted),
                                )
                                st != null -> b.method(method, TrackingRequestBody(st, upstreamWriteStarted))
                                sb != null -> b.method(method, TrackingRequestBody(sb.toRequestBody(contentType), upstreamWriteStarted))
                                else -> b.method(method, TrackingRequestBody(ByteArray(0).toRequestBody(contentType), upstreamWriteStarted))
                            }
                        }
                    }
                    return b.build()
                }

                fun executeWithStalePoolRecovery(): Response {
                    val baseClient = clientProvider(endpoint)
                    val canRetryStalePool = streamingBody == null
                    var attempt = 0
                    while (true) {
                        attempt += 1
                        upstreamWriteStarted.set(false)
                        val usedFreshConnection = AtomicBoolean(false)
                        val callClient = baseClient.newBuilder()
                            .eventListener(object : EventListener() {
                                override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                                    usedFreshConnection.set(true)
                                }
                            })
                            .build()
                        try {
                            return callClient.newCall(buildUpstreamRequest()).execute()
                        } catch (e: IOException) {
                            // If a pooled Keep-Alive socket was silently closed by the server (e.g. Node 5s
                            // keepAliveTimeout FIN) before receiving this request, OkHttp never ran connectStart.
                            // Safely evict the stale socket and retry once on a brand-new connection.
                            val isStalePoolReuse = !usedFreshConnection.get()
                            if (attempt == 1 && canRetryStalePool && isStalePoolReuse) {
                                CatLinkDiagLogger.log(
                                    "INFO",
                                    "Proxy",
                                    "Stale pooled LAN connection hit ${e.javaClass.simpleName} for $method $pathOnly; retrying once on fresh socket"
                                )
                                try {
                                    baseClient.connectionPool.evictAll()
                                } catch (_: Exception) {
                                }
                                continue
                            }
                            throw e
                        }
                    }
                }

                val upstreamResp = try {
                    executeWithStalePoolRecovery()
                } catch (e: Exception) {
                    // Upstream execution failed before any response headers arrived.
                    // Never misclassify an upstream EOF/reset as a local client disconnect, and never
                    // replay non-idempotent writes once bytes have already been sent to the upstream socket.
                    val canFailover = CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                        method = method,
                        upstreamWriteStarted = upstreamWriteStarted.get(),
                        error = e,
                    )
                    val liveRpc5g = if (canFailover) awaitRpc5gConnected(CLOUD_FAILOVER_WAIT_MS, socket) else null
                    if (liveRpc5g != null) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "LAN failed for $method $pathOnly (${e.javaClass.simpleName}: ${e.message ?: "err"}), failover to 5G"
                        )
                        val stage = stagedUploadFile
                        if (isUploadRoute && stage != null && stage.exists()) {
                            FileInputStream(stage).use { fis ->
                                handle5gFileUpload(
                                    rpc5g = liveRpc5g,
                                    input = fis,
                                    contentLength = contentLength,
                                    headers = headers,
                                    queryMap = queryMap,
                                    output = output,
                                )
                            }
                            return
                        }
                        if (thumbUploadFileId != null && smallBodyBytes != null) {
                            handle5gThumbUpload(
                                rpc5g = liveRpc5g,
                                pathOnly = pathOnly,
                                headers = headers,
                                queryMap = queryMap,
                                rawBytes = smallBodyBytes,
                                output = output,
                            )
                            return
                        }
                        if (downloadFileId != null) {
                            handle5gFileDownload(
                                rpc5g = liveRpc5g,
                                method = method,
                                fileId = downloadFileId,
                                headers = headers,
                                queryMap = queryMap,
                                output = output,
                            )
                            return
                        }
                        if (contentLength == 0L || smallBodyBytes != null) {
                            try {
                                val bodyStr = smallBodyBytes?.let { String(it, Charsets.UTF_8) }
                                val rpcResp = liveRpc5g.dispatchRpc(method, pathOnly, queryMap, bodyStr, rpcTimeoutMsForPath(pathOnly))
                                if (rpcResp.status >= 500) {
                                    CatLinkDiagLogger.log(
                                        "WARN",
                                        "Proxy",
                                        "5G failover RPC $method $pathOnly returned HTTP ${rpcResp.status}"
                                    )
                                }
                                writeSimpleResponse(
                                    output,
                                    rpcResp.status,
                                    reasonPhrase(rpcResp.status),
                                    "application/json; charset=utf-8",
                                    rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
                                )
                                return
                            } catch (e5g: Exception) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Proxy",
                                    "5G failover RPC failed (502) for $method $pathOnly: ${e5g.javaClass.simpleName}: ${e5g.message ?: "err"}"
                                )
                            }
                        }
                    } else {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "LAN upstream failed (502, replaySafe=$canFailover) for $method $pathOnly: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                        )
                    }
                    writeJsonError(output, 502, "Bad Gateway", "UPSTREAM_UNREACHABLE", e.message ?: "upstream_error")
                    return
                }

                try {
                    upstreamResp.use { resp ->
                        streamOkHttpResponse(output, method, resp) { headersSent = true }
                    }
                } catch (e: Exception) {
                    if (headersSent || isExpectedClientDisconnect(e)) return
                    throw e
                }
            } catch (e: Exception) {
                if (!headersSent && !isExpectedClientDisconnect(e)) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "Proxy",
                        "LAN request preparation failed (502) for $method $pathOnly: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                    )
                    try {
                        writeJsonError(output, 502, "Bad Gateway", "PROXY_REQUEST_FAILED", e.message ?: "proxy_error")
                    } catch (_: Exception) {
                    }
                }
            } finally {
                stagedUploadFile?.let { f ->
                    try {
                        if (f.exists()) f.delete()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    private fun handle5gFileUpload(
        rpc5g: Proxy5gTransport,
        input: InputStream,
        contentLength: Long,
        headers: Map<String, String>,
        queryMap: Map<String, String>,
        output: OutputStream,
    ) {
        if (contentLength <= 0L) {
            writeJsonError(output, 400, "Bad Request", "FILE_EMPTY", "上传文件不能为空")
            return
        }
        val headerNameRaw = headers["x-filename"] ?: headers["x-file-name"] ?: ""
        val decodedHeaderName = if (headerNameRaw.isNotBlank()) tryUrlDecode(headerNameRaw) else ""
        val fileName = queryMap["filename"]?.takeIf { it.isNotBlank() }
            ?: decodedHeaderName.takeIf { it.isNotBlank() }
            ?: "upload.bin"
        val mimeType = headers["x-mime-type"]?.takeIf { it.isNotBlank() }
            ?: headers["content-type"]?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() }
            ?: "application/octet-stream"
        val scope = headers["x-catlink-scope"]?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() }
            ?: queryMap["scope"]?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() }
            ?: "uploads"

        try {
            val rpcResp = rpc5g.uploadFileOver5g(
                input = input,
                contentLength = contentLength,
                fileName = fileName,
                mimeType = mimeType,
                scope = scope,
                tempDir = resolveTempDir(),
            )
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
            )
        } catch (e: Exception) {
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G file upload failed (502) scope=$scope bytes=$contentLength: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_UPLOAD_FAILED", e.message ?: "5g_upload_error")
        }
    }

    private fun handle5gThumbUpload(
        rpc5g: Proxy5gTransport,
        pathOnly: String,
        headers: Map<String, String>,
        queryMap: Map<String, String>,
        rawBytes: ByteArray,
        output: OutputStream,
    ) {
        if (rawBytes.isEmpty()) {
            writeJsonError(output, 400, "Bad Request", "THUMB_INVALID", "缩略图内容不能为空")
            return
        }
        val bodyJson = CatLinkNativeHelpers.buildThumbRpcPayloadJson(
            rawBytes = rawBytes,
            contentTypeHeader = headers["content-type"].orEmpty(),
            explicitMimeHeader = headers["x-mime-type"].orEmpty(),
        )
        if (bodyJson == null) {
            writeJsonError(output, 413, "Payload Too Large", "THUMB_TOO_LARGE", "缩略图大小不能超过 128 KiB")
            return
        }
        try {
            val rpcResp = rpc5g.dispatchRpc("PUT", pathOnly, queryMap, bodyJson)
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
            )
        } catch (e: Exception) {
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G thumb upload failed (502) $pathOnly: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_THUMB_UPLOAD_FAILED", e.message ?: "5g_thumb_upload_error")
        }
    }

    private sealed class ByteRangeSpec {
        object None : ByteRangeSpec()
        object Invalid : ByteRangeSpec()
        data class Satisfiable(val start: Long, val end: Long) : ByteRangeSpec()
    }

    private fun parseSingleByteRange(rangeHeader: String?, totalLength: Long): ByteRangeSpec {
        val raw = rangeHeader?.trim().orEmpty()
        if (raw.isEmpty()) return ByteRangeSpec.None
        if (!raw.lowercase(Locale.ROOT).startsWith("bytes=")) return ByteRangeSpec.None
        val spec = raw.substring(6).trim()
        if (spec.isEmpty() || spec.contains(',')) {
            // Multi-range requests fall back to full 200 response per RFC 7233
            return ByteRangeSpec.None
        }
        if (totalLength <= 0L) return ByteRangeSpec.Invalid
        val dashIdx = spec.indexOf('-')
        if (dashIdx < 0) return ByteRangeSpec.Invalid
        val startPart = spec.substring(0, dashIdx).trim()
        val endPart = spec.substring(dashIdx + 1).trim()
        return if (startPart.isEmpty()) {
            val suffix = endPart.toLongOrNull() ?: return ByteRangeSpec.Invalid
            if (suffix <= 0L) return ByteRangeSpec.Invalid
            val start = maxOf(0L, totalLength - suffix)
            ByteRangeSpec.Satisfiable(start, totalLength - 1L)
        } else {
            val start = startPart.toLongOrNull() ?: return ByteRangeSpec.Invalid
            if (start < 0L || start >= totalLength) return ByteRangeSpec.Invalid
            val end = if (endPart.isEmpty()) {
                totalLength - 1L
            } else {
                val parsedEnd = endPart.toLongOrNull() ?: return ByteRangeSpec.Invalid
                if (parsedEnd < start) return ByteRangeSpec.Invalid
                minOf(parsedEnd, totalLength - 1L)
            }
            ByteRangeSpec.Satisfiable(start, end)
        }
    }

    private fun copyBoundedFromRaf(raf: RandomAccessFile, output: OutputStream, length: Long) {
        val buf = ByteArray(STREAM_BUF_BYTES)
        var remaining = length
        while (remaining > 0L) {
            val toRead = minOf(buf.size.toLong(), remaining).toInt()
            val n = raf.read(buf, 0, toRead)
            if (n < 0) break
            if (n > 0) {
                output.write(buf, 0, n)
                remaining -= n.toLong()
            }
        }
    }

    private fun handle5gFileDownload(
        rpc5g: Proxy5gTransport,
        method: String,
        fileId: String,
        headers: Map<String, String>,
        queryMap: Map<String, String>,
        output: OutputStream,
    ) {
        var headersSent = false
        try {
            rpc5g.downloadFileOver5g(fileId, queryMap, resolveTempDir()).use { dl ->
                if (dl.errorBodyJson != null) {
                    val errBytes = dl.errorBodyJson.toByteArray(Charsets.UTF_8)
                    headersSent = true
                    writeResponseHeaders(
                        output = output,
                        status = dl.status,
                        reason = reasonPhrase(dl.status),
                        contentType = "application/json; charset=utf-8",
                        contentLength = errBytes.size.toLong(),
                    )
                    if (method != "HEAD" && errBytes.isNotEmpty()) {
                        output.write(errBytes)
                    }
                    output.flush()
                    return
                }

                val inlineBytes = dl.inlineBytes
                val tempFile = dl.tempFile
                if (inlineBytes == null && (tempFile == null || !tempFile.isFile)) {
                    headersSent = true
                    writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_DOWNLOAD_EMPTY", "下载文件为空")
                    return
                }

                val totalLength = inlineBytes?.size?.toLong() ?: tempFile!!.length()
                val baseHeaders = mutableListOf(
                    "Content-Disposition" to buildContentDisposition(dl.fileName, dl.contentType),
                    "X-Content-Type-Options" to "nosniff",
                    "Accept-Ranges" to "bytes",
                )
                if (dl.variant.isNotBlank()) {
                    baseHeaders.add("X-CatLink-Variant" to dl.variant)
                }

                val rangeSpec = parseSingleByteRange(headers["range"], totalLength)
                when (rangeSpec) {
                    is ByteRangeSpec.Invalid -> {
                        baseHeaders.add("Content-Range" to "bytes */$totalLength")
                        headersSent = true
                        writeResponseHeaders(
                            output = output,
                            status = 416,
                            reason = reasonPhrase(416),
                            contentType = "text/plain; charset=utf-8",
                            contentLength = 0L,
                            extraHeaders = baseHeaders,
                        )
                        output.flush()
                        return
                    }

                    is ByteRangeSpec.Satisfiable -> {
                        val sliceLen = rangeSpec.end - rangeSpec.start + 1L
                        baseHeaders.add("Content-Range" to "bytes ${rangeSpec.start}-${rangeSpec.end}/$totalLength")
                        headersSent = true
                        writeResponseHeaders(
                            output = output,
                            status = 206,
                            reason = reasonPhrase(206),
                            contentType = dl.contentType,
                            contentLength = sliceLen,
                            extraHeaders = baseHeaders,
                        )
                        if (method != "HEAD") {
                            if (inlineBytes != null) {
                                output.write(inlineBytes, rangeSpec.start.toInt(), sliceLen.toInt())
                            } else {
                                RandomAccessFile(tempFile!!, "r").use { raf ->
                                    raf.seek(rangeSpec.start)
                                    copyBoundedFromRaf(raf, output, sliceLen)
                                }
                            }
                        }
                        output.flush()
                        return
                    }

                    is ByteRangeSpec.None -> {
                        headersSent = true
                        writeResponseHeaders(
                            output = output,
                            status = dl.status,
                            reason = reasonPhrase(dl.status),
                            contentType = dl.contentType,
                            contentLength = totalLength,
                            extraHeaders = baseHeaders,
                        )
                        if (method != "HEAD") {
                            if (inlineBytes != null) {
                                if (inlineBytes.isNotEmpty()) {
                                    output.write(inlineBytes)
                                }
                            } else {
                                FileInputStream(tempFile!!).use { fis ->
                                    copyStream(fis, output)
                                }
                            }
                        }
                        output.flush()
                        return
                    }
                }
            }
        } catch (e: Exception) {
            if (isExpectedClientDisconnect(e)) return
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G file download failed (502) $method /api/v1/files/$fileId: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            if (!headersSent) {
                try {
                    writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_DOWNLOAD_FAILED", e.message ?: "5g_download_error")
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handle5gJsonRpc(
        rpc5g: Proxy5gTransport,
        method: String,
        pathOnly: String,
        queryMap: Map<String, String>,
        input: InputStream,
        contentLength: Long,
        output: OutputStream,
    ) {
        if (contentLength > MAX_JSON_RPC_BODY_BYTES) {
            writeJsonError(output, 413, "Payload Too Large", "HTTP_BODY_TOO_LARGE", "5G JSON 请求体超过 2 MiB 限制")
            return
        }
        try {
            val bodyStr = if (contentLength > 0L) {
                String(readExact(input, contentLength.toInt()), Charsets.UTF_8)
            } else {
                null
            }
            val rpcResp = rpc5g.dispatchRpc(method, pathOnly, queryMap, bodyStr, rpcTimeoutMsForPath(pathOnly))
            if (rpcResp.status >= 500) {
                CatLinkDiagLogger.log("WARN", "Proxy", "5G RPC $method $pathOnly returned HTTP ${rpcResp.status}")
            }
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
            )
        } catch (e: Exception) {
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G RPC failed (502) $method $pathOnly: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_RPC_FAILED", e.message ?: "rpc_5g_error")
        }
    }

    private fun rpcTimeoutMsForPath(pathOnly: String): Long =
        when {
            pathOnly.endsWith("/adb/respond") -> 40_000L
            pathOnly.endsWith("/remote/session/prepare") ||
                pathOnly.endsWith("/remote/session/stop") -> 35_000L
            pathOnly.endsWith("/adb/revoke") ||
                pathOnly.endsWith("/adb/request") ||
                pathOnly.endsWith("/phone/diagnostics/request") ||
                pathOnly.endsWith("/terminal/open") ||
                pathOnly.endsWith("/terminal/poll") -> 25_000L
            else -> 15_000L
        }

    private fun streamOkHttpResponse(
        output: OutputStream,
        requestMethod: String,
        resp: Response,
        onHeadersSent: () -> Unit,
    ) {
        // Mark the upstream response as committed before writing to the local client socket so a
        // client-side Broken pipe / Connection reset during writeResponseHeaders() is never
        // misclassified as a LAN failure and replayed to 5G.
        onHeadersSent()

        val respType = resp.header("Content-Type") ?: "application/octet-stream"
        val extraHeaders = buildList {
            resp.header("Content-Disposition")?.let { add("Content-Disposition" to it) }
            resp.header("Content-Range")?.let { add("Content-Range" to it) }
            resp.header("Accept-Ranges")?.let { add("Accept-Ranges" to it) }
            resp.header("ETag")?.let { add("ETag" to it) }
            resp.header("X-Content-Type-Options")?.let { add("X-Content-Type-Options" to it) }
            resp.header("X-CatLink-Variant")?.let { add("X-CatLink-Variant" to it) }
        }
        val noBody = requestMethod == "HEAD" || resp.code == 204 || resp.code == 304
        val respBody = resp.body
        val respLen = if (noBody) 0L else (respBody?.contentLength() ?: -1L)

        writeResponseHeaders(
            output = output,
            status = resp.code,
            reason = resp.message.ifBlank { reasonPhrase(resp.code) },
            contentType = respType,
            contentLength = respLen,
            extraHeaders = extraHeaders,
        )

        if (!noBody && respBody != null) {
            respBody.byteStream().use { bodyIn ->
                copyStream(bodyIn, output)
            }
        }
        output.flush()
    }

    private fun resolveTempDir(): File {
        val dir = tempDirProvider()
        if (!dir.exists()) {
            dir.mkdirs()
        }
        return dir
    }

    private fun stageStreamToTempFile(input: InputStream, expectedBytes: Long): File {
        val dir = resolveTempDir()
        val f = File(dir, "catlink_lan_stage_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}.tmp")
        var ok = false
        try {
            FileOutputStream(f).use { fos ->
                val copied = copyStream(input, fos)
                fos.flush()
                if (copied != expectedBytes) {
                    throw EOFException("Staged upload truncated: copied=$copied expected=$expectedBytes")
                }
            }
            ok = true
            return f
        } finally {
            if (!ok) {
                try {
                    if (f.exists()) f.delete()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun copyStream(input: InputStream, output: OutputStream): Long {
        val buf = ByteArray(STREAM_BUF_BYTES)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (n > 0) {
                output.write(buf, 0, n)
                total += n.toLong()
            }
        }
        return total
    }

    private fun isFileOrBundleReadPath(pathOnly: String): Boolean {
        val decoded = tryUrlDecode(pathOnly)
        if (pathOnly.contains("..") || pathOnly.contains('\\') || decoded.contains("..") || decoded.contains('\\')) {
            return false
        }
        return (pathOnly.startsWith("/api/v1/files/") && pathOnly.length > "/api/v1/files/".length) ||
            (pathOnly.startsWith("/api/v1/bundles/") && pathOnly.length > "/api/v1/bundles/".length) ||
            (pathOnly.startsWith("/api/v1/remote/devices/") && pathOnly.endsWith("/wallpaper"))
    }

    private fun extractCallerToken(
        method: String,
        pathOnly: String,
        headers: Map<String, String>,
        queryMap: Map<String, String>,
    ): String? {
        val authHeader = headers["authorization"]?.trim().orEmpty()
        if (authHeader.length > 7 && authHeader.substring(0, 7).lowercase(Locale.ROOT) == "bearer ") {
            val bearer = authHeader.substring(7).trim()
            if (bearer.isNotEmpty()) return bearer
        }
        if ((method == "GET" || method == "HEAD") && isFileOrBundleReadPath(pathOnly)) {
            val qToken = queryMap["token"]?.trim().orEmpty()
            if (qToken.isNotEmpty()) return qToken
        }
        return null
    }

    private fun extractFileDownloadId(method: String, pathOnly: String): String? {
        if (method != "GET" && method != "HEAD") return null
        if (!pathOnly.startsWith("/api/v1/files/")) return null
        val remainder = pathOnly.removePrefix("/api/v1/files/")
        if (remainder.isEmpty() || remainder.contains('/') || remainder.contains('\\') || remainder.contains("..")) return null
        if (remainder == "upload" || remainder == "import-bundle") return null
        val decoded = tryUrlDecode(remainder)
        if (decoded.isBlank() || decoded.contains('/') || decoded.contains('\\') || decoded.contains("..")) return null
        return decoded
    }

    private fun parseQueryString(rawQuery: String): LinkedHashMap<String, String> {
        val map = LinkedHashMap<String, String>()
        if (rawQuery.isEmpty()) return map
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            if (eq > 0) {
                val k = tryUrlDecode(pair.substring(0, eq))
                val v = tryUrlDecode(pair.substring(eq + 1))
                map[k] = v
            }
        }
        return map
    }

    private fun tryUrlDecode(raw: String): String = try {
        URLDecoder.decode(raw, "UTF-8")
    } catch (_: Exception) {
        raw
    }

    private fun buildContentDisposition(rawName: String, contentType: String): String {
        val cleanName = rawName
            .replace("\r", "")
            .replace("\n", "")
            .replace("\"", "_")
            .trim()
            .ifBlank { "download.bin" }
        val lowerType = contentType.substringBefore(';').trim().lowercase(Locale.ROOT)
        val isInline = (lowerType.startsWith("image/") && !lowerType.contains("svg")) ||
            lowerType.startsWith("audio/") ||
            lowerType.startsWith("video/")
        val encoded = URLEncoder.encode(cleanName, "UTF-8").replace("+", "%20")
        return "${if (isInline) "inline" else "attachment"}; filename*=UTF-8''$encoded"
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

    private fun sanitizeHeaderValue(raw: String): String =
        raw.replace("\r", "").replace("\n", "")

    private fun writeJsonError(
        output: OutputStream,
        status: Int,
        reason: String,
        errorCode: String,
        errorMessage: String,
    ) {
        val body = JSONObject()
            .put("ok", false)
            .put("error_code", errorCode)
            .put("error_message", errorMessage)
            .toString()
            .toByteArray(Charsets.UTF_8)
        writeSimpleResponse(output, status, reason, "application/json; charset=utf-8", body)
    }

    private fun writeResponseHeaders(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        contentLength: Long,
        extraHeaders: List<Pair<String, String>> = emptyList(),
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(sanitizeHeaderValue(reason)).append("\r\n")
        sb.append("Content-Type: ").append(sanitizeHeaderValue(contentType)).append("\r\n")
        if (contentLength >= 0L) {
            sb.append("Content-Length: ").append(contentLength).append("\r\n")
        }
        sb.append("Access-Control-Allow-Origin: https://appassets.androidplatform.net\r\n")
        sb.append("Vary: Origin\r\n")
        sb.append("Access-Control-Allow-Methods: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS\r\n")
        sb.append("Access-Control-Allow-Headers: Authorization, Content-Type, X-Filename, X-File-Name, X-Mime-Type, X-CatLink-Scope, Range, If-None-Match\r\n")
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Disposition, ETag, X-CatLink-Variant\r\n")
        sb.append("Cache-Control: no-store\r\n")
        sb.append("Connection: close\r\n")
        for ((k, v) in extraHeaders) {
            val cleanKey = sanitizeHeaderValue(k).trim()
            if (cleanKey.isNotEmpty()) {
                sb.append(cleanKey).append(": ").append(sanitizeHeaderValue(v)).append("\r\n")
            }
        }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
    }

    private fun writeSimpleResponse(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: ByteArray,
        extraHeaders: List<Pair<String, String>> = emptyList(),
    ) {
        try {
            writeResponseHeaders(
                output = output,
                status = status,
                reason = reason,
                contentType = contentType,
                contentLength = body.size.toLong(),
                extraHeaders = extraHeaders,
            )
            if (body.isNotEmpty()) {
                output.write(body)
            }
            output.flush()
        } catch (e: IOException) {
            if (!isExpectedClientDisconnect(e)) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "Proxy",
                    "Failed writing local proxy response ($status): ${e.javaClass.simpleName}: ${e.message ?: "io"}"
                )
            }
        }
    }

    private fun reasonPhrase(status: Int): String = when (status) {
        200 -> "OK"
        201 -> "Created"
        204 -> "No Content"
        206 -> "Partial Content"
        304 -> "Not Modified"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        409 -> "Conflict"
        410 -> "Gone"
        411 -> "Length Required"
        413 -> "Payload Too Large"
        416 -> "Range Not Satisfiable"
        422 -> "Unprocessable Entity"
        429 -> "Too Many Requests"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        else -> "OK"
    }

    /**
     * Strict bounded InputStream wrapper over the client socket without closing the underlying socket.
     */
    private class BoundedInputStream(
        private val delegate: InputStream,
        private var remaining: Long,
    ) : InputStream() {
        override fun read(): Int {
            if (remaining <= 0L) return -1
            val b = delegate.read()
            if (b >= 0) remaining--
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            if (remaining <= 0L) return -1
            val toRead = minOf(len.toLong(), remaining).toInt()
            val n = delegate.read(b, off, toRead)
            if (n > 0) remaining -= n.toLong()
            return n
        }

        override fun available(): Int = minOf(delegate.available().toLong(), remaining).toInt()

        override fun close() {
            // Do not close underlying socket stream; response must still be written to output.
        }
    }

    private class StreamingInputRequestBody(
        private val input: InputStream,
        private val length: Long,
        private val mediaType: MediaType?,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = length
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val buf = ByteArray(STREAM_BUF_BYTES)
            var written = 0L
            while (written < length) {
                val toRead = minOf(buf.size.toLong(), length - written).toInt()
                val n = input.read(buf, 0, toRead)
                if (n < 0) throw EOFException("Request stream ended early at $written/$length")
                if (n > 0) {
                    sink.write(buf, 0, n)
                    written += n.toLong()
                }
            }
        }
    }

    private class TrackingRequestBody(
        private val delegate: RequestBody,
        private val writeStarted: AtomicBoolean,
    ) : RequestBody() {
        override fun contentType(): MediaType? = delegate.contentType()
        override fun contentLength(): Long = delegate.contentLength()
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            writeStarted.set(true)
            delegate.writeTo(sink)
        }
    }

    private class FileStreamingRequestBody(
        private val file: File,
        private val length: Long,
        private val mediaType: MediaType?,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = length
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val buf = ByteArray(STREAM_BUF_BYTES)
            FileInputStream(file).use { fis ->
                var remaining = length
                while (remaining > 0L) {
                    val toRead = minOf(buf.size.toLong(), remaining).toInt()
                    val n = fis.read(buf, 0, toRead)
                    if (n < 0) throw EOFException("Staged upload file ended early")
                    if (n > 0) {
                        sink.write(buf, 0, n)
                        remaining -= n.toLong()
                    }
                }
            }
        }
    }

    companion object {
        private const val STREAM_BUF_BYTES = 65_536
        private const val MAX_JSON_RPC_BODY_BYTES = 2L * 1024L * 1024L
        private const val MAX_LAN_STAGE_FAILOVER_BYTES = 16L * 1024L * 1024L
        private const val MAX_FILE_UPLOAD_BYTES = 64L * 1024L * 1024L
        private const val MAX_THUMB_UPLOAD_BYTES = CatLinkNativeHelpers.MAX_THUMB_UPLOAD_BYTES
        private const val MAX_THUMB_JSON_BODY_BYTES = CatLinkNativeHelpers.MAX_THUMB_JSON_BODY_BYTES
        private const val SOCKET_TIMEOUT_MS = 300_000
        private const val MAX_CAUSE_CHAIN_DEPTH = 8
        private const val CLOUD_READY_WAIT_MS = 1_500L
        private const val CLOUD_FAILOVER_WAIT_MS = 800L

        internal fun isExpectedClientDisconnect(e: Throwable): Boolean {
            var cur: Throwable? = e
            var depth = 0
            val visited = ArrayList<Throwable>(MAX_CAUSE_CHAIN_DEPTH)
            while (cur != null && depth < MAX_CAUSE_CHAIN_DEPTH) {
                if (visited.any { it === cur }) break
                visited.add(cur)
                if (cur is EOFException) return true
                val msg = cur.message?.lowercase(Locale.ROOT).orEmpty()
                if (
                    msg.contains("broken pipe") ||
                    msg.contains("connection reset") ||
                    msg.contains("socket closed") ||
                    msg.contains("eof") ||
                    msg.contains("connection aborted") ||
                    msg.contains("econnaborted") ||
                    msg.contains("epipe") ||
                    msg.contains("econnreset") ||
                    msg.contains("software caused connection abort")
                ) {
                    return true
                }
                cur = cur.cause
                depth++
            }
            return false
        }

        fun extractFileThumbUploadId(method: String, pathOnly: String): String? =
            CatLinkNativeHelpers.extractFileThumbUploadId(method, pathOnly)
    }
}
