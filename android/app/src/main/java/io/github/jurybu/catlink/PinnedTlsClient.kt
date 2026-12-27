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
import java.util.concurrent.ConcurrentHashMap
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

    fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long,
        pinnedMachineId: String?,
    ): RpcHttpResponse = dispatchRpc(method, path, query, bodyJson, timeoutMs)

    fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
    ): RpcHttpResponse

    fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
        pinnedMachineId: String?,
    ): RpcHttpResponse = uploadFileOver5g(input, contentLength, fileName, mimeType, scope, tempDir)

    fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
        pinnedMachineId: String?,
        isCancelled: (() -> Boolean)?,
        onWireBytesSent: ((Long) -> Unit)?,
    ): RpcHttpResponse = uploadFileOver5g(input, contentLength, fileName, mimeType, scope, tempDir, pinnedMachineId)

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
    ): DownloadedFileResult

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
    ): DownloadedFileResult = downloadFileOver5g(fileId, query, tempDir)

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String? = null,
    ): DownloadedFileResult = downloadFileOver5g(fileId, query, tempDir, pinnedMachineId)

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String?,
        isCancelled: (() -> Boolean)?,
    ): DownloadedFileResult = downloadFileOver5g(
        fileId = fileId,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        allowChunked413Passthrough = allowChunked413Passthrough,
        downloadId = downloadId,
    )

    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String?,
        isCancelled: (() -> Boolean)?,
        expectedBytesHint: Long,
    ): DownloadedFileResult = downloadFileOver5g(
        fileId = fileId,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        allowChunked413Passthrough = allowChunked413Passthrough,
        downloadId = downloadId,
        isCancelled = isCancelled,
    )

    fun streamLargeFileChunkedOver5g(
        method: String,
        fileId: String,
        rangeHeader: String?,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        output: OutputStream,
        downloadId: String? = null,
        writeHeaders: (
            status: Int,
            contentType: String,
            fileName: String,
            contentLength: Long,
            contentRange: String?,
            variant: String,
            errorBodyJson: String?,
        ) -> Unit,
    ): Boolean = false

    fun streamLargeFileChunkedOver5g(
        method: String,
        fileId: String,
        rangeHeader: String?,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        output: OutputStream,
        downloadId: String?,
        expectedTotalBytesHint: Long,
        isCancelled: (() -> Boolean)?,
        writeHeaders: (
            status: Int,
            contentType: String,
            fileName: String,
            contentLength: Long,
            contentRange: String?,
            variant: String,
            errorBodyJson: String?,
        ) -> Unit,
    ): Boolean = streamLargeFileChunkedOver5g(
        method = method,
        fileId = fileId,
        rangeHeader = rangeHeader,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        output = output,
        downloadId = downloadId,
        writeHeaders = writeHeaders,
    )

    fun uploadChunkPartOver5g(
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        partSha256: String?,
        tempDir: File,
        pinnedMachineId: String? = null,
    ): RpcHttpResponse = RpcHttpResponse(
        status = 501,
        bodyJson = """{"ok":false,"error_code":"CHUNKED_5G_NOT_SUPPORTED","error_message":"当前传输器不支持 5G 分片上传"}""",
    )

    fun uploadChunkPartOver5g(
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        partSha256: String?,
        tempDir: File,
        pinnedMachineId: String?,
        isCancelled: (() -> Boolean)?,
        onWireBytesSent: ((Long) -> Unit)?,
    ): RpcHttpResponse = uploadChunkPartOver5g(
        uploadId = uploadId,
        partIndex = partIndex,
        input = input,
        contentLength = contentLength,
        partSha256 = partSha256,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
    )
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
    ): RpcHttpResponse = delegate.dispatchRpc(method, path, query, bodyJson, timeoutMs, null)

    override fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long,
        pinnedMachineId: String?,
    ): RpcHttpResponse = delegate.dispatchRpc(method, path, query, bodyJson, timeoutMs, pinnedMachineId)

    override fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
    ): RpcHttpResponse = delegate.uploadFileOver5g(input, contentLength, fileName, mimeType, scope, tempDir, null)

    override fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
        pinnedMachineId: String?,
    ): RpcHttpResponse = delegate.uploadFileOver5g(input, contentLength, fileName, mimeType, scope, tempDir, pinnedMachineId)

    override fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
        pinnedMachineId: String?,
        isCancelled: (() -> Boolean)?,
        onWireBytesSent: ((Long) -> Unit)?,
    ): RpcHttpResponse = delegate.uploadFileOver5g(
        input = input,
        contentLength = contentLength,
        fileName = fileName,
        mimeType = mimeType,
        scope = scope,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        isCancelled = isCancelled,
        onWireBytesSent = onWireBytesSent,
    )

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
    ): DownloadedFileResult = delegate.downloadFileOver5g(fileId, query, tempDir, null)

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
    ): DownloadedFileResult = delegate.downloadFileOver5g(fileId, query, tempDir, pinnedMachineId)

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String?,
    ): DownloadedFileResult = delegate.downloadFileOver5g(
        fileId = fileId,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        allowChunked413Passthrough = allowChunked413Passthrough,
        downloadId = downloadId,
    )

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String?,
        isCancelled: (() -> Boolean)?,
    ): DownloadedFileResult = delegate.downloadFileOver5g(
        fileId = fileId,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        allowChunked413Passthrough = allowChunked413Passthrough,
        downloadId = downloadId,
        isCancelled = isCancelled,
    )

    override fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        allowChunked413Passthrough: Boolean,
        downloadId: String?,
        isCancelled: (() -> Boolean)?,
        expectedBytesHint: Long,
    ): DownloadedFileResult = delegate.downloadFileOver5g(
        fileId = fileId,
        query = query,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        allowChunked413Passthrough = allowChunked413Passthrough,
        downloadId = downloadId,
        isCancelled = isCancelled,
        expectedBytesHint = expectedBytesHint,
    )

    override fun streamLargeFileChunkedOver5g(
        method: String,
        fileId: String,
        rangeHeader: String?,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        output: OutputStream,
        downloadId: String?,
        writeHeaders: (
            status: Int,
            contentType: String,
            fileName: String,
            contentLength: Long,
            contentRange: String?,
            variant: String,
            errorBodyJson: String?,
        ) -> Unit,
    ): Boolean {
        delegate.streamLargeFileChunkedOver5g(
            method = method,
            fileId = fileId,
            rangeHeader = rangeHeader,
            query = query,
            tempDir = tempDir,
            pinnedMachineId = pinnedMachineId,
            output = output,
            downloadId = downloadId,
            writeHeaders = writeHeaders,
        )
        return true
    }

    override fun streamLargeFileChunkedOver5g(
        method: String,
        fileId: String,
        rangeHeader: String?,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        output: OutputStream,
        downloadId: String?,
        expectedTotalBytesHint: Long,
        isCancelled: (() -> Boolean)?,
        writeHeaders: (
            status: Int,
            contentType: String,
            fileName: String,
            contentLength: Long,
            contentRange: String?,
            variant: String,
            errorBodyJson: String?,
        ) -> Unit,
    ): Boolean {
        delegate.streamLargeFileChunkedOver5g(
            method = method,
            fileId = fileId,
            rangeHeader = rangeHeader,
            query = query,
            tempDir = tempDir,
            pinnedMachineId = pinnedMachineId,
            output = output,
            downloadId = downloadId,
            expectedTotalBytesHint = expectedTotalBytesHint,
            isCancelled = isCancelled,
            writeHeaders = writeHeaders,
        )
        return true
    }

    override fun uploadChunkPartOver5g(
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        partSha256: String?,
        tempDir: File,
        pinnedMachineId: String?,
    ): RpcHttpResponse = delegate.uploadChunkPartOver5g(
        uploadId = uploadId,
        partIndex = partIndex,
        input = input,
        contentLength = contentLength,
        partSha256 = partSha256,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
    )

    override fun uploadChunkPartOver5g(
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        partSha256: String?,
        tempDir: File,
        pinnedMachineId: String?,
        isCancelled: (() -> Boolean)?,
        onWireBytesSent: ((Long) -> Unit)?,
    ): RpcHttpResponse = delegate.uploadChunkPartOver5g(
        uploadId = uploadId,
        partIndex = partIndex,
        input = input,
        contentLength = contentLength,
        partSha256 = partSha256,
        tempDir = tempDir,
        pinnedMachineId = pinnedMachineId,
        isCancelled = isCancelled,
        onWireBytesSent = onWireBytesSent,
    )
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
    private val outboxVaultProvider: (() -> io.github.jurybu.catlink.files.NativeOutboxFileVault?) = { null },
    private val ensureCloud5gAwake: (() -> Unit) = {},
    private val hasConfigured5gProvider: () -> Boolean = { false },
    private val lanMachineIdProvider: () -> String? = { null },
    private val sharedInboxFileResolver: ((String, String) -> io.github.jurybu.catlink.files.IncomingShareManager.ResolvedStagedShareFile?) = { batchId, fileId ->
        io.github.jurybu.catlink.files.IncomingShareManager.resolveStagedShareFile(batchId, fileId)
    },
    private val uploadProgressEmitter: ((io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent) -> Unit) = { ev ->
        RelayPushService.broadcastRealtimeEvent(ev.toRealtimeEventJson())
    },
    private val backgroundUploadManagerProvider: (() -> io.github.jurybu.catlink.files.NativeBackgroundUploadManager?) = { null },
    private val persistentCachedFileResolver: ((canonicalPath: String) -> File?) = { null },
) {
    val localBridgeSecret: String = generateLocalBridgeSecret()
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val workerThreadSeq = AtomicInteger(0)
    private val activeUploadCancels = ConcurrentHashMap<String, AtomicBoolean>()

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
        allowNullWhileWaiting: Boolean = false,
    ): Proxy5gTransport? {
        val immediate = resolveRpc5g()
        if (immediate != null && immediate.isConnected()) return immediate
        if (maxWaitMs <= 0L || (immediate == null && !allowNullWhileWaiting)) return null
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

            // Local persistent outbox vault endpoints: intercepted BEFORE upstream availability checks
            // so attachments can be staged even in airplane mode / offline cold start.
            if (pathOnly.startsWith("/_local/outbox/")) {
                handleLocalOutboxRequest(
                    socket = sock,
                    method = method,
                    pathOnly = pathOnly,
                    queryMap = queryMap,
                    headers = headers,
                    input = input,
                    output = output,
                )
                return
            }

            // Local zero-WebView-RAM direct upload for Android system share staged files
            if (pathOnly.startsWith("/_local/shared-inbox/")) {
                handleLocalSharedInboxRequest(
                    socket = sock,
                    method = method,
                    pathOnly = pathOnly,
                    queryMap = queryMap,
                    headers = headers,
                    input = input,
                    output = output,
                )
                return
            }

            // Explicit upload cancellation endpoint: DELETE /_local/uploads/<clientUploadId>
            if (pathOnly.startsWith("/_local/uploads/")) {
                handleLocalUploadControlRequest(
                    method = method,
                    pathOnly = pathOnly,
                    headers = headers,
                    input = input,
                    output = output,
                )
                return
            }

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

            // Serve already-downloaded persistent owner attachments straight from local disk (0ms,
            // works offline & supports full HTTP Range scrubbing for inline <audio>/<video> players).
            // Runs strictly AFTER caller token authentication and NEVER serves friend E2EE media or
            // explicit `X-CatLink-Bypass-Cache: 1` redownload requests.
            val earlyDownloadFileId = extractFileDownloadId(method, pathOnly)
            val bypassLocalCache = headers["x-catlink-bypass-cache"]?.trim() == "1"
            val isThumbQueryEarly = queryMap["variant"]?.trim().equals("thumb", ignoreCase = true)
            if (earlyDownloadFileId != null && !bypassLocalCache && !isThumbQueryEarly) {
                val cachedFile = try {
                    persistentCachedFileResolver(pathOnly)
                } catch (_: Throwable) {
                    null
                }
                if (cachedFile != null && cachedFile.isFile && cachedFile.length() > 0L) {
                    if (serveLocalCachedFileResponse(sock, method, cachedFile, headers, output)) {
                        return
                    }
                }
            }

            val endpoint = endpointProvider()
            val rpc5g = resolveRpc5g()
            val hasConfigured5g = hasConfigured5gProvider()
            if ((endpoint == null || endpoint.url.isBlank()) && (rpc5g == null || !rpc5g.isConnected()) && !hasConfigured5g) {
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
            val chunkPartRoute = io.github.jurybu.catlink.files.ChunkedTransferEngine.extractChunkPartRoute(method, pathOnly)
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

            // 1. Primary 5G cloud-array mode (cloud_rpc endpoint, no LAN HTTP endpoint, or explicit
            //    X-CatLink-Target-Machine pointing to a different desktop than the current LAN host).
            val pinnedMachineHeader = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
            if (pinnedMachineHeader != null && !RelayBridgeRouter.isValidMachineId(pinnedMachineHeader)) {
                writeJsonError(output, 400, "Bad Request", "INVALID_TARGET_MACHINE", "非法的目标机器标识")
                return
            }
            val lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() }
            val force5gForTargetMachine = pinnedMachineHeader != null &&
                (lanMachineId == null || pinnedMachineHeader != lanMachineId) &&
                (rpc5g != null || hasConfigured5g)
            val routeDirectTo5g = endpoint == null || endpoint.mode == "cloud_rpc" || force5gForTargetMachine

            val activeRpc5g = if (routeDirectTo5g) {
                if (resolveRpc5g() == null && hasConfigured5g) {
                    ensureCloud5gAwake()
                }
                val waitMs = if (endpoint?.mode == "cloud_rpc" || force5gForTargetMachine || hasConfigured5g) {
                    CLOUD_READY_WAIT_MS
                } else {
                    0L
                }
                awaitRpc5gConnected(waitMs, socket, allowNullWhileWaiting = hasConfigured5g)
            } else {
                if (rpc5g != null && rpc5g.isConnected()) rpc5g else null
            }
            if (activeRpc5g != null && routeDirectTo5g) {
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
                if (chunkPartRoute != null) {
                    handle5gChunkPartUpload(
                        rpc5g = activeRpc5g,
                        uploadId = chunkPartRoute.uploadId,
                        partIndex = chunkPartRoute.partIndex,
                        input = BoundedInputStream(input, contentLength),
                        contentLength = contentLength,
                        headers = headers,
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
                        socket = sock,
                        rpc5g = activeRpc5g,
                        method = method,
                        fileId = downloadFileId,
                        headers = headers,
                        queryMap = queryMap,
                        output = output,
                    )
                    return
                }
                if (contentLength > MAX_JSON_RPC_BODY_BYTES) {
                    writeJsonError(output, 413, "Payload Too Large", "HTTP_BODY_TOO_LARGE", "5G JSON 请求体超过 2 MiB 限制")
                    return
                }
                val bodyBytes = if (contentLength > 0L) readExact(input, contentLength.toInt()) else null
                handle5gJsonRpc(
                    rpc5g = activeRpc5g,
                    method = method,
                    pathOnly = pathOnly,
                    queryMap = queryMap,
                    headers = headers,
                    bodyBytes = bodyBytes,
                    output = output,
                )
                return
            }

            if (force5gForTargetMachine) {
                CatLinkDiagLogger.log("WARN", "Proxy", "5G channel not ready (503) for directed target=$pinnedMachineHeader $method $pathOnly")
                writeJsonError(output, 503, "Service Unavailable", "CLOUD_5G_CONNECTING", "云阵列 5G 加密通道正在重连，请稍候")
                return
            }
            if (endpoint == null) {
                if (hasConfigured5g) {
                    writeJsonError(output, 503, "Service Unavailable", "CLOUD_5G_CONNECTING", "云阵列 5G 加密通道正在重连，请稍候")
                } else {
                    writeJsonError(output, 503, "Service Unavailable", "UPSTREAM_UNREACHABLE", "无可用链路")
                }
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
            val hasRpc5gTransport = rpc5g != null || hasConfigured5g

            var stagedUploadFile: File? = null
            var smallBodyBytes: ByteArray? = null
            var headersSent = false
            val lanClientUploadId = if (isUploadRoute && contentLength > 0L) {
                headers["x-catlink-client-upload-id"]?.trim()?.takeIf {
                    io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidClientUploadId(it)
                }
            } else {
                null
            }
            val lanUploadCancelFlag = if (lanClientUploadId != null) AtomicBoolean(false) else null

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
                headers["x-catlink-target-machine"]?.let { reqBuilder.header("X-CatLink-Target-Machine", it) }
                headers["x-part-sha256"]?.let { reqBuilder.header("X-Part-Sha256", it) }
                headers["x-catlink-client-upload-id"]?.let { reqBuilder.header("X-CatLink-Client-Upload-Id", it) }
                headers["range"]?.let { reqBuilder.header("Range", it) }
                headers["if-none-match"]?.let { reqBuilder.header("If-None-Match", it) }

                val upstreamWriteStarted = AtomicBoolean(false)
                if (lanClientUploadId != null && lanUploadCancelFlag != null) {
                    activeUploadCancels.put(lanClientUploadId, lanUploadCancelFlag)?.set(true)
                }
                val lanUploadStartedMs = System.currentTimeMillis()
                val lanUploadedBytes = java.util.concurrent.atomic.AtomicLong(0L)
                val lanLastEmitMs = java.util.concurrent.atomic.AtomicLong(0L)
                val lanUploadFileName = if (lanClientUploadId != null) {
                    val hdrName = headers["x-filename"] ?: headers["x-file-name"] ?: ""
                    queryMap["filename"]?.takeIf { it.isNotBlank() }
                        ?: (if (hdrName.isNotBlank()) tryUrlDecode(hdrName) else "").takeIf { it.isNotBlank() }
                        ?: "upload.bin"
                } else {
                    ""
                }
                fun emitLanSingleProgress(uploaded: Long, phase: String, force: Boolean = false) {
                    if (lanClientUploadId == null) return
                    val now = System.currentTimeMillis()
                    if (!force && now - lanLastEmitMs.get() < 120L) return
                    lanLastEmitMs.set(now)
                    val clamped = uploaded.coerceIn(0L, contentLength)
                    val elapsedMs = (now - lanUploadStartedMs).coerceAtLeast(200L)
                    val speed = if (phase == "uploading" || phase == "done") (clamped * 1000L) / elapsedMs else 0L
                    try {
                        uploadProgressEmitter(
                            io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent(
                                clientUploadId = lanClientUploadId,
                                fileName = lanUploadFileName,
                                uploadedBytes = clamped,
                                totalBytes = contentLength,
                                confirmedParts = if (phase == "done") 1 else 0,
                                totalParts = 1,
                                speedBps = speed,
                                transport = "lan",
                                phase = phase,
                            )
                        )
                    } catch (_: Throwable) {
                    }
                }
                val lanUploadIsCancelled: (() -> Boolean)? = if (lanUploadCancelFlag != null) {
                    { lanUploadCancelFlag.get() || socket.isClosed || Thread.currentThread().isInterrupted }
                } else {
                    null
                }
                val lanUploadOnDelta: ((Long) -> Unit)? = if (lanClientUploadId != null) {
                    { delta ->
                        if (delta > 0L) {
                            val cur = lanUploadedBytes.addAndGet(delta)
                            emitLanSingleProgress(cur, "uploading", force = false)
                        }
                    }
                } else {
                    null
                }
                val shouldStageUploadForFailover = (isUploadRoute || chunkPartRoute != null) &&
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
                            streamingBody = StreamingInputRequestBody(
                                BoundedInputStream(input, contentLength),
                                contentLength,
                                contentType,
                                isCancelled = lanUploadIsCancelled,
                                onBytesSent = lanUploadOnDelta,
                            )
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
                                    TrackingRequestBody(
                                        FileStreamingRequestBody(
                                            stage,
                                            contentLength,
                                            contentType,
                                            isCancelled = lanUploadIsCancelled,
                                            onBytesSent = lanUploadOnDelta,
                                        ),
                                        upstreamWriteStarted,
                                    ),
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
                    val lanExpectedBytesHint = headers["x-catlink-expected-bytes"]?.trim()?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
                    val lanReadTimeoutMs = CatLinkNativeHelpers.computeLanRequestReadTimeoutMs(
                        method = method,
                        pathOnly = pathOnly,
                        contentLength = contentLength,
                        expectedBytesHint = lanExpectedBytesHint,
                    )
                    var attempt = 0
                    if (lanClientUploadId != null) {
                        emitLanSingleProgress(0L, "uploading", force = true)
                    }
                    while (true) {
                        attempt += 1
                        upstreamWriteStarted.set(false)
                        lanUploadedBytes.set(0L)
                        val usedFreshConnection = AtomicBoolean(false)
                        val callClient = baseClient.newBuilder()
                            .readTimeout(lanReadTimeoutMs, TimeUnit.MILLISECONDS)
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
                    // Chunked PUT /uploads/:id/parts/:idx is strictly idempotent with X-Part-Sha256 and
                    // staged to disk, so mid-write LAN failure can safely fail over to 5G.
                    val isIdempotentChunkPart = chunkPartRoute != null &&
                        stagedUploadFile != null &&
                        stagedUploadFile.exists()
                    val canFailover = isIdempotentChunkPart || CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                        method = method,
                        upstreamWriteStarted = upstreamWriteStarted.get(),
                        error = e,
                    )
                    val liveRpc5g = if (canFailover) {
                        val current5g = resolveRpc5g()
                        if (current5g == null && hasConfigured5g) {
                            ensureCloud5gAwake()
                            awaitRpc5gConnected(
                                maxWaitMs = maxOf(CLOUD_FAILOVER_WAIT_MS, CLOUD_READY_WAIT_MS),
                                clientSocket = socket,
                                allowNullWhileWaiting = true,
                            )
                        } else {
                            awaitRpc5gConnected(CLOUD_FAILOVER_WAIT_MS, socket)
                        }
                    } else {
                        null
                    }
                    if (liveRpc5g != null) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "LAN failed for $method $pathOnly (${e.javaClass.simpleName}: ${e.message ?: "err"}), failover to 5G"
                        )
                        val stage = stagedUploadFile
                        if (isUploadRoute && stage != null && stage.exists()) {
                            if (lanClientUploadId != null && lanUploadCancelFlag != null) {
                                activeUploadCancels.remove(lanClientUploadId, lanUploadCancelFlag)
                            }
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
                        if (chunkPartRoute != null && stage != null && stage.exists()) {
                            FileInputStream(stage).use { fis ->
                                handle5gChunkPartUpload(
                                    rpc5g = liveRpc5g,
                                    uploadId = chunkPartRoute.uploadId,
                                    partIndex = chunkPartRoute.partIndex,
                                    input = fis,
                                    contentLength = contentLength,
                                    headers = headers,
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
                                socket = sock,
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
                            handle5gJsonRpc(
                                rpc5g = liveRpc5g,
                                method = method,
                                pathOnly = pathOnly,
                                queryMap = queryMap,
                                headers = headers,
                                bodyBytes = smallBodyBytes,
                                output = output,
                            )
                            return
                        }
                    } else {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "LAN upstream failed (502, replaySafe=$canFailover) for $method $pathOnly: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                        )
                    }
                    if (e is io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException || lanUploadCancelFlag?.get() == true) {
                        emitLanSingleProgress(lanUploadedBytes.get(), "error", force = true)
                        writeJsonError(output, 499, "Client Closed Request", "UPLOAD_CANCELLED", "上传已取消")
                        return
                    }
                    emitLanSingleProgress(lanUploadedBytes.get(), "error", force = true)
                    writeJsonError(output, 502, "Bad Gateway", "UPSTREAM_UNREACHABLE", e.message ?: "upstream_error")
                    return
                }

                try {
                    upstreamResp.use { resp ->
                        if (lanClientUploadId != null) {
                            emitLanSingleProgress(
                                if (resp.code in 200..299) contentLength else lanUploadedBytes.get(),
                                if (resp.code in 200..299) "done" else "error",
                                force = true,
                            )
                        }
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
                if (lanClientUploadId != null && lanUploadCancelFlag != null) {
                    activeUploadCancels.remove(lanClientUploadId, lanUploadCancelFlag)
                }
                stagedUploadFile?.let { f ->
                    try {
                        if (f.exists()) f.delete()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    private fun buildHandledMachineHeaders(resp: RpcHttpResponse): Map<String, String> {
        val out = LinkedHashMap<String, String>(2)
        resp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }?.let {
            out["X-CatLink-Handled-Machine"] = it
        }
        resp.handledByPeerId?.trim()?.takeIf { it.isNotEmpty() }?.let {
            out["X-CatLink-Handled-Peer"] = it
        }
        return out
    }

    private fun injectHandledMachineIntoUploadJson(bodyJson: String, machineId: String): String {
        return try {
            val root = JSONObject(bodyJson)
            val dataObj = root.optJSONObject("data")
            if (dataObj != null) {
                if (dataObj.isNull("handled_by_machine") || dataObj.optString("handled_by_machine", "").trim().isEmpty()) {
                    dataObj.put("handled_by_machine", machineId)
                }
                root.toString()
            } else {
                bodyJson
            }
        } catch (_: Exception) {
            bodyJson
        }
    }

    private fun extractUploadDataField(bodyJson: String, field: String): String? {
        return try {
            val root = JSONObject(bodyJson)
            if (!root.optBoolean("ok", true)) return null
            val dataObj = root.optJSONObject("data") ?: return null
            if (!dataObj.has(field) || dataObj.isNull(field)) return null
            dataObj.optString(field, "").trim().takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
    }

    private fun handleLocalOutboxRequest(
        socket: Socket,
        method: String,
        pathOnly: String,
        queryMap: Map<String, String>,
        headers: Map<String, String>,
        input: InputStream,
        output: OutputStream,
    ) {
        // 1. Fail-Closed security checks: strict Origin allowlist (if present) + constant-time local secret header.
        //    Never accept query tokens (?token= / ?secret=) for local vault endpoints.
        if (headers.containsKey("origin")) {
            val origin = headers["origin"]?.trim().orEmpty()
            if (origin != ALLOWED_WEBVIEW_ORIGIN) {
                writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_OUTBOX", "非法来源访问本地待发箱")
                return
            }
        }
        val providedSecret = headers["x-catlink-local-secret"]?.trim().orEmpty()
        val secretOk = providedSecret.isNotEmpty() &&
            localBridgeSecret.isNotEmpty() &&
            MessageDigest.isEqual(
                providedSecret.toByteArray(Charsets.UTF_8),
                localBridgeSecret.toByteArray(Charsets.UTF_8),
            )
        if (!secretOk) {
            writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_OUTBOX", "缺少或无效的本地待发箱访问密钥")
            return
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

        // Route C: Native Background Upload Task Control Plane (does not depend on outboxVaultProvider;
        // enforce Bearer auth BEFORE checking bgManager availability so unauthenticated callers always get 401).
        // - POST   /_local/outbox/dispatch
        // - GET    /_local/outbox/tasks
        // - DELETE /_local/outbox/tasks/<taskId>
        // - POST   /_local/outbox/tasks/<taskId>/ack
        if (pathOnly == "/_local/outbox/dispatch" || pathOnly == "/_local/outbox/tasks" || pathOnly.startsWith("/_local/outbox/tasks/")) {
            val configuredToken = tokenProvider().trim()
            val providedAuthHeader = headers["authorization"]?.trim().orEmpty()
            if (configuredToken.isNotEmpty()) {
                val bearer = if (providedAuthHeader.length > 7 && providedAuthHeader.substring(0, 7).lowercase(Locale.ROOT) == "bearer ") {
                    providedAuthHeader.substring(7).trim()
                } else {
                    ""
                }
                val tokenOk = bearer.isNotEmpty() && MessageDigest.isEqual(
                    bearer.toByteArray(Charsets.UTF_8),
                    configuredToken.toByteArray(Charsets.UTF_8),
                )
                if (!tokenOk) {
                    writeJsonError(output, 401, "Unauthorized", "UNAUTHORIZED", "Missing or invalid caller authorization")
                    return
                }
            }
            val bgManager = backgroundUploadManagerProvider()
            if (bgManager == null) {
                writeJsonError(output, 503, "Service Unavailable", "BG_UPLOAD_UNAVAILABLE", "原生后台上传管理器尚未就绪")
                return
            }

            if (method == "POST" && pathOnly == "/_local/outbox/dispatch") {
                if (contentLength <= 0L) {
                    writeJsonError(output, 400, "Bad Request", "EMPTY_BODY", "后台上传任务参数不能为空")
                    return
                }
                if (contentLength > MAX_JSON_RPC_BODY_BYTES) {
                    writeJsonError(output, 413, "Payload Too Large", "BODY_TOO_LARGE", "后台上传任务参数超过 2 MiB 限制")
                    return
                }
                val rawBytes = readExact(input, contentLength.toInt())
                if (rawBytes.size.toLong() != contentLength) {
                    writeJsonError(output, 400, "Bad Request", "BODY_TRUNCATED", "请求体提前中断")
                    return
                }
                val effectiveAuth = providedAuthHeader.ifBlank {
                    if (configuredToken.isNotEmpty()) "Bearer $configuredToken" else ""
                }.takeIf { it.isNotEmpty() }
                val res = bgManager.dispatchTask(String(rawBytes, Charsets.UTF_8), effectiveAuth)
                if (!res.ok) {
                    writeJsonError(
                        output,
                        res.httpStatus,
                        reasonPhrase(res.httpStatus),
                        res.errorCode ?: "DISPATCH_FAILED",
                        res.errorMessage ?: "派发后台上传任务失败",
                    )
                    return
                }
                val dataObj = JSONObject()
                    .put("task_id", res.taskId)
                    .put("status", res.status)
                if (res.alreadyDelivered) {
                    dataObj.put("already_delivered", true)
                }
                val body = JSONObject().put("ok", true).put("data", dataObj).toString().toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, res.httpStatus, reasonPhrase(res.httpStatus), "application/json; charset=utf-8", body)
                return
            }

            if (method == "GET" && pathOnly == "/_local/outbox/tasks") {
                val body = bgManager.listTasksJson().toByteArray(Charsets.UTF_8)
                writeSimpleResponse(output, 200, "OK", "application/json; charset=utf-8", body)
                return
            }

            val tasksPrefix = "/_local/outbox/tasks/"
            if (pathOnly.startsWith(tasksPrefix)) {
                if (contentLength in 1L..65_536L) {
                    readExact(input, contentLength.toInt())
                } else if (contentLength > 65_536L) {
                    writeJsonError(output, 413, "Payload Too Large", "BODY_NOT_ALLOWED", "任务控制接口不接受大请求体")
                    return
                }
                val remainder = pathOnly.removePrefix(tasksPrefix)
                if (method == "POST" && remainder.endsWith("/ack")) {
                    val rawTaskId = tryUrlDecode(remainder.removeSuffix("/ack")).trim()
                    if (rawTaskId.isEmpty() || rawTaskId.contains('/')) {
                        writeJsonError(output, 400, "Bad Request", "INVALID_TASK_ID", "非法的后台上传任务标识")
                        return
                    }
                    val acked = bgManager.ackTask(rawTaskId)
                    val body = JSONObject().put("ok", true).put("acked", acked).toString().toByteArray(Charsets.UTF_8)
                    writeSimpleResponse(output, 200, "OK", "application/json; charset=utf-8", body)
                    return
                }
                if (method == "DELETE" && !remainder.contains('/')) {
                    val rawTaskId = tryUrlDecode(remainder).trim()
                    if (rawTaskId.isEmpty()) {
                        writeJsonError(output, 400, "Bad Request", "INVALID_TASK_ID", "非法的后台上传任务标识")
                        return
                    }
                    val cancelled = bgManager.cancelTask(rawTaskId)
                    val body = JSONObject().put("ok", true).put("cancelled", cancelled).toString().toByteArray(Charsets.UTF_8)
                    writeSimpleResponse(output, 200, "OK", "application/json; charset=utf-8", body)
                    return
                }
            }
            writeJsonError(output, 404, "Not Found", "NOT_FOUND", "未知的本地待发箱接口路径")
            return
        }

        val vault = outboxVaultProvider()
        if (vault == null) {
            writeJsonError(output, 503, "Service Unavailable", "OUTBOX_VAULT_UNAVAILABLE", "本地待发附件保险箱尚未初始化")
            return
        }

        // Route A: POST /_local/outbox/files (offline/airplane-safe streaming staging)
        if (method == "POST" && pathOnly == "/_local/outbox/files") {
            if (contentLength <= 0L) {
                writeJsonError(output, 400, "Bad Request", "FILE_EMPTY", "待暂存文件不能为空")
                return
            }
            if (contentLength > MAX_OUTBOX_STAGE_BYTES) {
                writeJsonError(output, 413, "Payload Too Large", "VAULT_QUOTA_EXCEEDED", "单文件大小不能超过 4 GiB")
                return
            }
            try {
                socket.soTimeout = 0
            } catch (_: Exception) {
            }
            val headerNameRaw = headers["x-filename"] ?: headers["x-file-name"] ?: ""
            val decodedHeaderName = if (headerNameRaw.isNotBlank()) tryUrlDecode(headerNameRaw) else ""
            val fileName = queryMap["filename"]?.takeIf { it.isNotBlank() }
                ?: decodedHeaderName.takeIf { it.isNotBlank() }
                ?: "attachment.bin"
            val mimeType = headers["x-mime-type"]?.takeIf { it.isNotBlank() }
                ?: headers["content-type"]?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() }
                ?: "application/octet-stream"

            try {
                val meta = vault.stageStream(
                    input = BoundedInputStream(input, contentLength),
                    expectedBytes = contentLength,
                    fileName = fileName,
                    mimeType = mimeType,
                )
                if (meta.sizeBytes != contentLength) {
                    vault.delete(meta.vaultId)
                    writeJsonError(output, 400, "Bad Request", "UPLOAD_TRUNCATED", "暂存附件数据流提前中断")
                    return
                }
                val data = JSONObject()
                    .put("vault_id", meta.vaultId)
                    .put("name", meta.fileName)
                    .put("mime_type", meta.mimeType)
                    .put("size_bytes", meta.sizeBytes)
                    .put("sha256", meta.sha256)
                val body = JSONObject()
                    .put("ok", true)
                    .put("data", data)
                    .toString()
                writeSimpleResponse(
                    output = output,
                    status = 200,
                    reason = "OK",
                    contentType = "application/json; charset=utf-8",
                    body = body.toByteArray(Charsets.UTF_8),
                )
            } catch (e: io.github.jurybu.catlink.files.VaultQuotaExceededException) {
                writeJsonError(output, 413, "Payload Too Large", "VAULT_QUOTA_EXCEEDED", e.message ?: "本地待发箱空间已满")
            } catch (e: Exception) {
                if (isExpectedClientDisconnect(e)) return
                CatLinkDiagLogger.log(
                    "WARN",
                    "Proxy",
                    "Local outbox stage failed: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                )
                writeJsonError(output, 500, "Internal Server Error", "OUTBOX_STAGE_FAILED", e.message ?: "本地暂存附件失败")
            }
            return
        }

        // Route B: POST /_local/outbox/upload/<vaultId>
        val uploadPrefix = "/_local/outbox/upload/"
        if (method == "POST" && pathOnly.startsWith(uploadPrefix)) {
            val configuredToken = tokenProvider().trim()
            if (configuredToken.isNotEmpty()) {
                val authHeader = headers["authorization"]?.trim().orEmpty()
                val bearer = if (authHeader.length > 7 && authHeader.substring(0, 7).lowercase(Locale.ROOT) == "bearer ") {
                    authHeader.substring(7).trim()
                } else {
                    ""
                }
                val tokenOk = bearer.isNotEmpty() && MessageDigest.isEqual(
                    bearer.toByteArray(Charsets.UTF_8),
                    configuredToken.toByteArray(Charsets.UTF_8),
                )
                if (!tokenOk) {
                    writeJsonError(output, 401, "Unauthorized", "UNAUTHORIZED", "Missing or invalid caller authorization")
                    return
                }
            }

            // Drain any tiny unexpected request body safely so client socket stays clean.
            if (contentLength in 1L..65_536L) {
                readExact(input, contentLength.toInt())
            } else if (contentLength > 65_536L) {
                writeJsonError(output, 413, "Payload Too Large", "BODY_NOT_ALLOWED", "本地待发箱补传接口不接受请求体")
                return
            }

            val rawVaultId = pathOnly.removePrefix(uploadPrefix)
            if (rawVaultId.contains('/') || rawVaultId.contains('\\') || rawVaultId.contains('%') ||
                !io.github.jurybu.catlink.files.NativeOutboxFileVault.isValidVaultId(rawVaultId)
            ) {
                writeJsonError(output, 400, "Bad Request", "INVALID_VAULT_ID", "非法的本地待发附件标识")
                return
            }

            val meta = vault.getMeta(rawVaultId)
            val dataFile = vault.resolveDataFile(rawVaultId)
            if (meta == null || dataFile == null || !dataFile.isFile) {
                writeJsonError(output, 404, "Not Found", "VAULT_FILE_NOT_FOUND", "本地待发附件不存在或已被清理")
                return
            }
            val fileLen = dataFile.length()
            if (fileLen <= 0L) {
                writeJsonError(output, 400, "Bad Request", "FILE_EMPTY", "本地待发附件为空")
                return
            }

            val scope = if (queryMap["scope"]?.trim().equals("transfer", ignoreCase = true)) "transfer" else "uploads"
            val includeThumb = queryMap["thumb"]?.trim() == "1" ||
                queryMap["thumb"]?.trim().equals("true", ignoreCase = true)
            val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
            if (pinnedMachine != null && !RelayBridgeRouter.isValidMachineId(pinnedMachine)) {
                writeJsonError(output, 400, "Bad Request", "INVALID_TARGET_MACHINE", "非法的目标机器标识")
                return
            }
            val requestedClientUploadId = headers["x-catlink-client-upload-id"]?.trim()?.takeIf { it.isNotEmpty() }
                ?: queryMap["client_upload_id"]?.trim()?.takeIf { it.isNotEmpty() }
            val clientUploadId = if (requestedClientUploadId != null &&
                io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidClientUploadId(requestedClientUploadId)
            ) {
                requestedClientUploadId
            } else {
                "vault_${rawVaultId}"
            }

            try {
                socket.soTimeout = 0
            } catch (_: Exception) {
            }

            val uploadOutcome = uploadLocalDiskFileWithChunkedSupport(
                socket = socket,
                dataFile = dataFile,
                fileName = meta.fileName,
                mimeType = meta.mimeType,
                fileSha256 = meta.sha256.takeIf { it.length == 64 },
                scope = scope,
                pinnedMachine = pinnedMachine,
                clientUploadId = clientUploadId,
                authHeader = headers["authorization"],
                logTag = rawVaultId,
            )
            if (uploadOutcome.errorStatus != null) {
                writeJsonError(
                    output,
                    uploadOutcome.errorStatus,
                    reasonPhrase(uploadOutcome.errorStatus),
                    uploadOutcome.errorCode ?: "UPLOAD_FAILED",
                    uploadOutcome.errorMessage ?: "上传待发附件失败",
                )
                return
            }
            val effectiveResp = uploadOutcome.response!!
            val usedLan = uploadOutcome.usedLan
            val endpoint = endpointProvider()
            val lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() }
            val effectiveHandledMachine = effectiveResp.handledByMachine

            // Best-effort native thumbnail upload pinned to the same handled machine (never blocks/fails main upload).
            if (includeThumb && effectiveResp.status in 200..299) {
                val uploadedFileId = extractUploadDataField(effectiveResp.bodyJson, "file_id")
                if (!uploadedFileId.isNullOrBlank()) {
                    uploadOutboxThumbnailBestEffort(
                        vault = vault,
                        vaultId = rawVaultId,
                        fileId = uploadedFileId,
                        targetMachine = effectiveHandledMachine ?: pinnedMachine,
                        preferLan = usedLan,
                        endpoint = endpoint,
                        lanMachineId = lanMachineId,
                        authHeader = headers["authorization"],
                    )
                }
            }

            writeSimpleResponse(
                output = output,
                status = effectiveResp.status,
                reason = reasonPhrase(effectiveResp.status),
                contentType = "application/json; charset=utf-8",
                body = effectiveResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(effectiveResp),
            )
            return
        }

        writeJsonError(output, 404, "Not Found", "NOT_FOUND", "未知的本地待发箱接口路径")
    }

    private data class DiskUploadOutcome(
        val response: RpcHttpResponse? = null,
        val usedLan: Boolean = false,
        val errorStatus: Int? = null,
        val errorCode: String? = null,
        val errorMessage: String? = null,
    )

    /**
     * Explicit cancellation control plane for in-flight native chunked disk uploads:
     * `DELETE /_local/uploads/<clientUploadId>`
     */
    private fun handleLocalUploadControlRequest(
        method: String,
        pathOnly: String,
        headers: Map<String, String>,
        input: InputStream,
        output: OutputStream,
    ) {
        if (headers.containsKey("origin")) {
            val origin = headers["origin"]?.trim().orEmpty()
            if (origin != ALLOWED_WEBVIEW_ORIGIN) {
                writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_UPLOAD_CONTROL", "非法来源访问本地上传控制接口")
                return
            }
        }
        val providedSecret = headers["x-catlink-local-secret"]?.trim().orEmpty()
        val secretOk = providedSecret.isNotEmpty() &&
            localBridgeSecret.isNotEmpty() &&
            MessageDigest.isEqual(
                providedSecret.toByteArray(Charsets.UTF_8),
                localBridgeSecret.toByteArray(Charsets.UTF_8),
            )
        if (!secretOk) {
            writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_UPLOAD_CONTROL", "缺少或无效的本地访问密钥")
            return
        }
        val configuredToken = tokenProvider().trim()
        if (configuredToken.isNotEmpty()) {
            val authHeader = headers["authorization"]?.trim().orEmpty()
            val bearer = if (authHeader.length > 7 && authHeader.substring(0, 7).lowercase(Locale.ROOT) == "bearer ") {
                authHeader.substring(7).trim()
            } else {
                ""
            }
            val tokenOk = bearer.isNotEmpty() && MessageDigest.isEqual(
                bearer.toByteArray(Charsets.UTF_8),
                configuredToken.toByteArray(Charsets.UTF_8),
            )
            if (!tokenOk) {
                writeJsonError(output, 401, "Unauthorized", "UNAUTHORIZED", "Missing or invalid caller authorization")
                return
            }
        }
        val transferEncoding = headers["transfer-encoding"]?.lowercase(Locale.ROOT).orEmpty()
        if (transferEncoding.contains("chunked")) {
            writeJsonError(output, 411, "Length Required", "LENGTH_REQUIRED", "Chunked transfer encoding is not supported")
            return
        }
        val clHeader = headers["content-length"]
        val cl = if (clHeader != null) {
            val parsed = clHeader.toLongOrNull()
            if (parsed == null || parsed < 0L) {
                writeJsonError(output, 400, "Bad Request", "INVALID_CONTENT_LENGTH", "非法的 Content-Length")
                return
            }
            parsed
        } else 0L
        if (cl in 1L..65_536L) {
            readExact(input, cl.toInt())
        } else if (cl > 65_536L) {
            writeJsonError(output, 413, "Payload Too Large", "BODY_NOT_ALLOWED", "本地取消接口不接受请求体")
            return
        }

        val prefix = "/_local/uploads/"
        if (method != "DELETE" || !pathOnly.startsWith(prefix)) {
            writeJsonError(output, 404, "Not Found", "NOT_FOUND", "Unknown local upload control endpoint")
            return
        }
        val rawId = tryUrlDecode(pathOnly.removePrefix(prefix)).trim()
        if (!io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidClientUploadId(rawId)) {
            writeJsonError(output, 400, "Bad Request", "INVALID_CLIENT_UPLOAD_ID", "非法的上传任务标识")
            return
        }
        val flag = activeUploadCancels[rawId]
        val cancelled = if (flag != null) {
            flag.set(true)
            true
        } else {
            false
        }
        val body = JSONObject().put("ok", true).put("cancelled", cancelled).toString().toByteArray(Charsets.UTF_8)
        writeSimpleResponse(output, 200, "OK", "application/json; charset=utf-8", body)
    }

    /**
     * Zero-WebView-RAM direct uploader for Android system share staged files:
     * `POST /_local/shared-inbox/upload/<batchId>/<fileId>?scope=uploads|transfer&thumb=1`
     */
    private fun handleLocalSharedInboxRequest(
        socket: Socket,
        method: String,
        pathOnly: String,
        queryMap: Map<String, String>,
        headers: Map<String, String>,
        input: InputStream,
        output: OutputStream,
    ) {
        if (headers.containsKey("origin")) {
            val origin = headers["origin"]?.trim().orEmpty()
            if (origin != ALLOWED_WEBVIEW_ORIGIN) {
                writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_SHARE", "非法来源访问本地分享直传接口")
                return
            }
        }
        val providedSecret = headers["x-catlink-local-secret"]?.trim().orEmpty()
        val secretOk = providedSecret.isNotEmpty() &&
            localBridgeSecret.isNotEmpty() &&
            MessageDigest.isEqual(
                providedSecret.toByteArray(Charsets.UTF_8),
                localBridgeSecret.toByteArray(Charsets.UTF_8),
            )
        if (!secretOk) {
            writeJsonError(output, 403, "Forbidden", "FORBIDDEN_LOCAL_SHARE", "缺少或无效的本地分享访问密钥")
            return
        }

        val configuredToken = tokenProvider().trim()
        if (configuredToken.isNotEmpty()) {
            val authHeader = headers["authorization"]?.trim().orEmpty()
            val bearer = if (authHeader.length > 7 && authHeader.substring(0, 7).lowercase(Locale.ROOT) == "bearer ") {
                authHeader.substring(7).trim()
            } else {
                ""
            }
            val tokenOk = bearer.isNotEmpty() && MessageDigest.isEqual(
                bearer.toByteArray(Charsets.UTF_8),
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

        val uploadPrefix = "/_local/shared-inbox/upload/"
        if (method != "POST" || !pathOnly.startsWith(uploadPrefix)) {
            writeJsonError(output, 404, "Not Found", "NOT_FOUND", "Unknown local shared-inbox endpoint")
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
        if (contentLength in 1L..65_536L) {
            readExact(input, contentLength.toInt())
        } else if (contentLength > 65_536L) {
            writeJsonError(output, 413, "Payload Too Large", "BODY_NOT_ALLOWED", "本地分享直传接口不接受请求体")
            return
        }

        val remainder = pathOnly.removePrefix(uploadPrefix)
        val segs = remainder.split('/')
        if (segs.size != 2 || segs[0].isBlank() || segs[1].isBlank()) {
            writeJsonError(output, 400, "Bad Request", "INVALID_SHARE_FILE_PATH", "非法的本地分享文件路径")
            return
        }
        val batchId = tryUrlDecode(segs[0]).trim()
        val shareFileId = tryUrlDecode(segs[1]).trim()
        if (!SAFE_SHARE_SEGMENT_RE.matches(batchId) || !SAFE_SHARE_SEGMENT_RE.matches(shareFileId)) {
            writeJsonError(output, 400, "Bad Request", "INVALID_SHARE_FILE_PATH", "非法的本地分享文件路径")
            return
        }
        val resolved = sharedInboxFileResolver(batchId, shareFileId)
        if (resolved == null) {
            writeJsonError(output, 404, "Not Found", "SHARE_FILE_NOT_FOUND", "分享临时文件已失效，请重新从原应用分享")
            return
        }

        resolved.use { staged ->
            if (!staged.file.isFile || staged.sizeBytes <= 0L) {
                writeJsonError(output, 404, "Not Found", "SHARE_FILE_NOT_FOUND", "分享临时文件已失效，请重新从原应用分享")
                return
            }

            val scope = if (queryMap["scope"]?.trim().equals("transfer", ignoreCase = true)) "transfer" else "uploads"
            val includeThumb = queryMap["thumb"]?.trim() == "1" ||
                queryMap["thumb"]?.trim().equals("true", ignoreCase = true)
            val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
            if (pinnedMachine != null && !RelayBridgeRouter.isValidMachineId(pinnedMachine)) {
                writeJsonError(output, 400, "Bad Request", "INVALID_TARGET_MACHINE", "非法的目标机器标识")
                return
            }
            val requestedClientUploadId = headers["x-catlink-client-upload-id"]?.trim()?.takeIf { it.isNotEmpty() }
                ?: queryMap["client_upload_id"]?.trim()?.takeIf { it.isNotEmpty() }
            val clientUploadId = if (requestedClientUploadId != null &&
                io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidClientUploadId(requestedClientUploadId)
            ) {
                requestedClientUploadId
            } else {
                io.github.jurybu.catlink.files.ChunkedTransferEngine.buildDeterministicClientUploadId(
                    seed = "share:$batchId:$shareFileId",
                    fileName = staged.fileName,
                    totalBytes = staged.sizeBytes,
                    scope = scope,
                    targetMachine = pinnedMachine,
                )
            }

            try {
                socket.soTimeout = 0
            } catch (_: Exception) {
            }

            val outcome = uploadLocalDiskFileWithChunkedSupport(
                socket = socket,
                dataFile = staged.file,
                fileName = staged.fileName,
                mimeType = staged.mimeType,
                fileSha256 = null,
                scope = scope,
                pinnedMachine = pinnedMachine,
                clientUploadId = clientUploadId,
                authHeader = headers["authorization"],
                logTag = "share:$shareFileId",
            )
            if (outcome.errorStatus != null) {
                writeJsonError(
                    output,
                    outcome.errorStatus,
                    reasonPhrase(outcome.errorStatus),
                    outcome.errorCode ?: "SHARE_UPLOAD_FAILED",
                    outcome.errorMessage ?: "分享文件上传失败",
                )
                return
            }
            val effectiveResp = outcome.response!!
            if (includeThumb && effectiveResp.status in 200..299) {
                val uploadedFileId = extractUploadDataField(effectiveResp.bodyJson, "file_id")
                if (!uploadedFileId.isNullOrBlank()) {
                    val thumbBytes = io.github.jurybu.catlink.files.NativeOutboxFileVault.generateThumbnailBytesForFile(
                        dataFile = staged.file,
                        mimeType = staged.mimeType,
                        fileName = staged.fileName,
                    )
                    if (thumbBytes != null && thumbBytes.isNotEmpty()) {
                        uploadThumbnailBytesBestEffort(
                            thumbBytes = thumbBytes,
                            fileId = uploadedFileId,
                            targetMachine = effectiveResp.handledByMachine ?: pinnedMachine,
                            preferLan = outcome.usedLan,
                            endpoint = endpointProvider(),
                            lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() },
                            authHeader = headers["authorization"],
                        )
                    }
                }
            }
            writeSimpleResponse(
                output = output,
                status = effectiveResp.status,
                reason = reasonPhrase(effectiveResp.status),
                contentType = "application/json; charset=utf-8",
                body = effectiveResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(effectiveResp),
            )
        }
    }

    internal fun createBackgroundUploadTransport(): io.github.jurybu.catlink.files.NativeBackgroundUploadManager.Transport {
        return object : io.github.jurybu.catlink.files.NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: io.github.jurybu.catlink.files.NativeOutboxFileVault,
                vaultId: String,
                dataFile: File,
                fileName: String,
                mimeType: String,
                fileSha256: String?,
                scope: String,
                pinnedMachine: String?,
                clientUploadId: String,
                authHeader: String?,
                includeThumb: Boolean,
                outboxItemId: String,
                entityId: String,
                fileIndex: Int,
                fileCount: Int,
                cancelFlag: AtomicBoolean,
                onProgress: (io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): io.github.jurybu.catlink.files.NativeBackgroundUploadManager.UploadAttachmentResult {
                val effectiveAuth = authHeader?.takeIf { it.isNotBlank() } ?: run {
                    val tok = tokenProvider().trim()
                    if (tok.isNotEmpty()) "Bearer $tok" else null
                }
                val outcome = uploadLocalDiskFileWithChunkedSupport(
                    socket = null,
                    dataFile = dataFile,
                    fileName = fileName,
                    mimeType = mimeType,
                    fileSha256 = fileSha256,
                    scope = scope,
                    pinnedMachine = pinnedMachine,
                    clientUploadId = clientUploadId,
                    authHeader = effectiveAuth,
                    logTag = "bg:$vaultId",
                    externalCancelFlag = cancelFlag,
                    onProgressOverride = onProgress,
                    outboxItemId = outboxItemId,
                    entityId = entityId,
                    fileIndex = fileIndex,
                    fileCount = fileCount,
                )
                val resp = outcome.response
                if (includeThumb && outcome.errorStatus == null && resp != null && resp.status in 200..299 && !cancelFlag.get()) {
                    val uploadedFileId = extractUploadDataField(resp.bodyJson, "file_id")
                    if (!uploadedFileId.isNullOrBlank()) {
                        uploadOutboxThumbnailBestEffort(
                            vault = vault,
                            vaultId = vaultId,
                            fileId = uploadedFileId,
                            targetMachine = resp.handledByMachine ?: pinnedMachine,
                            preferLan = outcome.usedLan,
                            endpoint = endpointProvider(),
                            lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() },
                            authHeader = effectiveAuth,
                        )
                    }
                }
                return io.github.jurybu.catlink.files.NativeBackgroundUploadManager.UploadAttachmentResult(
                    response = outcome.response,
                    usedLan = outcome.usedLan,
                    errorStatus = outcome.errorStatus,
                    errorCode = outcome.errorCode,
                    errorMessage = outcome.errorMessage,
                )
            }

            override fun sendJsonRequest(
                method: String,
                path: String,
                bodyJson: String?,
                authHeader: String?,
                pinnedMachine: String?,
                timeoutMs: Long,
            ): RpcHttpResponse {
                return executeInternalJsonRequest(
                    method = method,
                    path = path,
                    bodyJson = bodyJson,
                    authHeader = authHeader,
                    pinnedMachine = pinnedMachine,
                    timeoutMs = timeoutMs,
                )
            }
        }
    }

    internal fun executeInternalJsonRequest(
        method: String,
        path: String,
        bodyJson: String?,
        authHeader: String?,
        pinnedMachine: String?,
        timeoutMs: Long = 25_000L,
    ): RpcHttpResponse {
        val upperMethod = method.uppercase(Locale.ROOT)
        val effectiveAuth = authHeader?.takeIf { it.isNotBlank() } ?: run {
            val tok = tokenProvider().trim()
            if (tok.isNotEmpty()) "Bearer $tok" else null
        }
        val endpoint = endpointProvider()
        val hasConfigured5g = hasConfigured5gProvider()
        val lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() }
        val canUseLan = endpoint != null &&
            endpoint.url.isNotBlank() &&
            endpoint.mode != "cloud_rpc" &&
            (pinnedMachine == null ||
                (lanMachineId != null && pinnedMachine == lanMachineId) ||
                (lanMachineId == null && !hasConfigured5g && resolveRpc5g() == null))

        if (canUseLan && endpoint != null) {
            val url = "${endpoint.url.trimEnd('/')}${if (path.startsWith('/')) path else "/$path"}"
            val jsonMedia = "application/json; charset=utf-8".toMediaTypeOrNull()
            val baseClient = clientProvider(endpoint)
            val upstreamWriteStarted = AtomicBoolean(false)
            try {
                var attempt = 0
                while (true) {
                    attempt += 1
                    upstreamWriteStarted.set(false)
                    val usedFreshConn = AtomicBoolean(false)
                    val callClient = baseClient.newBuilder()
                        .callTimeout(timeoutMs.coerceAtLeast(5_000L), TimeUnit.MILLISECONDS)
                        .eventListener(object : EventListener() {
                            override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                                usedFreshConn.set(true)
                            }
                        })
                        .build()
                    val reqBuilder = Request.Builder().url(url)
                    if (!effectiveAuth.isNullOrBlank()) reqBuilder.header("Authorization", effectiveAuth)
                    if (!pinnedMachine.isNullOrBlank()) reqBuilder.header("X-CatLink-Target-Machine", pinnedMachine)
                    when (upperMethod) {
                        "GET" -> reqBuilder.get()
                        "POST" -> reqBuilder.post(TrackingRequestBody((bodyJson ?: "{}").toRequestBody(jsonMedia), upstreamWriteStarted))
                        "DELETE" -> reqBuilder.delete(bodyJson?.let { TrackingRequestBody(it.toRequestBody(jsonMedia), upstreamWriteStarted) })
                        else -> reqBuilder.method(upperMethod, bodyJson?.let { TrackingRequestBody(it.toRequestBody(jsonMedia), upstreamWriteStarted) })
                    }
                    try {
                        callClient.newCall(reqBuilder.build()).execute().use { resp ->
                            val text = resp.body?.string().orEmpty()
                            val handledMachine = resp.header("X-CatLink-Handled-Machine")?.trim()?.takeIf { it.isNotEmpty() }
                                ?: lanMachineId
                            val handledPeer = resp.header("X-CatLink-Handled-Peer")?.trim()?.takeIf { it.isNotEmpty() }
                            return RpcHttpResponse(
                                status = resp.code,
                                bodyJson = text,
                                handledByMachine = handledMachine,
                                handledByPeerId = handledPeer,
                            )
                        }
                    } catch (ioEx: IOException) {
                        if (attempt == 1 && !usedFreshConn.get()) {
                            try {
                                baseClient.connectionPool.evictAll()
                            } catch (_: Exception) {
                            }
                            continue
                        }
                        throw ioEx
                    }
                }
            } catch (e: Exception) {
                val canFailover = CatLinkNativeHelpers.isSafeToFailoverAfterLanError(
                    method = upperMethod,
                    upstreamWriteStarted = upstreamWriteStarted.get(),
                    error = e,
                ) && (resolveRpc5g() != null || hasConfigured5g)
                if (!canFailover) {
                    throw e
                }
                CatLinkDiagLogger.log(
                    "WARN",
                    "Proxy",
                    "Internal LAN JSON $upperMethod $path failed (${e.javaClass.simpleName}), failover to 5G"
                )
            }
        }

        if (resolveRpc5g() == null && hasConfigured5g) {
            ensureCloud5gAwake()
        }
        val live5g = awaitRpc5gConnected(
            maxWaitMs = maxOf(CLOUD_FAILOVER_WAIT_MS, CLOUD_READY_WAIT_MS),
            clientSocket = null,
            allowNullWhileWaiting = hasConfigured5g,
        ) ?: return RpcHttpResponse(
            status = 503,
            bodyJson = """{"ok":false,"error_code":"CLOUD_5G_CONNECTING","error_message":"云阵列 5G 加密通道正在重连，请稍候"}""",
        )

        return live5g.dispatchRpc(
            method = upperMethod,
            path = path,
            query = emptyMap(),
            bodyJson = bodyJson,
            timeoutMs = timeoutMs,
            pinnedMachineId = pinnedMachine,
        )
    }

    /**
     * Unified disk-backed file uploader shared by outbox vault, background upload manager, and Android system share inbox:
     * - Files > 16 MiB automatically use parallel sliding-window chunked transfer (face-to-face LAN
     *   direct streaming when available, 5G parallel cloud-relayed part import otherwise) with real-time
     *   progress events and `client_upload_id` resume.
     * - Files <= 16 MiB (or <= 64 MiB against legacy gateways without chunked_transfer_v1) use the
     *   zero-extra-RTT single-request fast path with real-time wire byte progress.
     */
    private fun uploadLocalDiskFileWithChunkedSupport(
        socket: Socket?,
        dataFile: File,
        fileName: String,
        mimeType: String,
        fileSha256: String?,
        scope: String,
        pinnedMachine: String?,
        clientUploadId: String,
        authHeader: String?,
        logTag: String,
        externalCancelFlag: AtomicBoolean? = null,
        onProgressOverride: ((io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent) -> Unit)? = null,
        outboxItemId: String? = null,
        entityId: String? = null,
        fileIndex: Int = 0,
        fileCount: Int = 0,
    ): DiskUploadOutcome {
        val fileLen = dataFile.length()
        if (fileLen <= 0L) {
            return DiskUploadOutcome(errorStatus = 400, errorCode = "FILE_EMPTY", errorMessage = "待上传文件为空")
        }

        val effectiveProgressEmitter = onProgressOverride ?: uploadProgressEmitter
        val endpoint = endpointProvider()
        val hasConfigured5g = hasConfigured5gProvider()
        val lanMachineId = lanMachineIdProvider()?.trim()?.takeIf { it.isNotEmpty() }
        val canUseLan = endpoint != null &&
            endpoint.url.isNotBlank() &&
            endpoint.mode != "cloud_rpc" &&
            (pinnedMachine == null ||
                (lanMachineId != null && pinnedMachine == lanMachineId) ||
                (lanMachineId == null && !hasConfigured5g && resolveRpc5g() == null))

        if (fileLen > io.github.jurybu.catlink.files.ChunkedTransferEngine.CHUNKED_THRESHOLD_BYTES) {
            if (!canUseLan) {
                if (resolveRpc5g() == null && hasConfigured5g) {
                    ensureCloud5gAwake()
                }
                val live5g = awaitRpc5gConnected(
                    maxWaitMs = CLOUD_READY_WAIT_MS,
                    clientSocket = socket,
                    allowNullWhileWaiting = hasConfigured5g,
                )
                if (live5g == null) {
                    return if (!hasConfigured5g && endpoint == null) {
                        DiskUploadOutcome(errorStatus = 503, errorCode = "NOT_CONFIGURED", errorMessage = "尚未配置电脑网关或云阵列 5G 通道")
                    } else {
                        DiskUploadOutcome(errorStatus = 503, errorCode = "CLOUD_5G_CONNECTING", errorMessage = "云阵列 5G 加密通道正在重连，请稍候")
                    }
                }
            }

            val cancelFlag = AtomicBoolean(false)
            activeUploadCancels.put(clientUploadId, cancelFlag)?.set(true)
            try {
                val chunkRes = io.github.jurybu.catlink.files.ChunkedTransferEngine.uploadFileChunked(
                    file = dataFile,
                    fileName = fileName,
                    mimeType = mimeType,
                    scope = scope,
                    clientUploadId = clientUploadId,
                    fileSha256 = fileSha256,
                    authHeader = authHeader,
                    pinnedMachine = pinnedMachine,
                    preferLan = canUseLan,
                    endpoint = endpoint,
                    lanMachineId = lanMachineId,
                    clientProvider = clientProvider,
                    rpc5gProvider = {
                        val cur = resolveRpc5g()
                        if (cur != null && cur.isConnected()) {
                            cur
                        } else {
                            if (cur == null && hasConfigured5g) ensureCloud5gAwake()
                            awaitRpc5gConnected(
                                maxWaitMs = maxOf(CLOUD_FAILOVER_WAIT_MS, CLOUD_READY_WAIT_MS),
                                clientSocket = socket,
                                allowNullWhileWaiting = hasConfigured5g,
                            )
                        }
                    },
                    tempDir = resolveTempDir(),
                    isCancelled = {
                        cancelFlag.get() ||
                            (externalCancelFlag?.get() == true) ||
                            (socket != null && socket.isClosed) ||
                            Thread.currentThread().isInterrupted
                    },
                    onProgress = effectiveProgressEmitter,
                    outboxItemId = outboxItemId,
                    entityId = entityId,
                    fileIndex = fileIndex,
                    fileCount = fileCount,
                )
                if (!chunkRes.fallbackLegacyNeeded) {
                    val rawResp = chunkRes.response
                    val effectiveHandledMachine = rawResp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }
                        ?: extractUploadDataField(rawResp.bodyJson, "handled_machine")
                        ?: extractUploadDataField(rawResp.bodyJson, "handled_by_machine")
                        ?: if (chunkRes.usedLan) lanMachineId else null
                    val finalResp = rawResp.copy(
                        handledByMachine = effectiveHandledMachine,
                        bodyJson = if (rawResp.status in 200..299 && !effectiveHandledMachine.isNullOrBlank()) {
                            injectHandledMachineIntoUploadJson(rawResp.bodyJson, effectiveHandledMachine)
                        } else {
                            rawResp.bodyJson
                        },
                    )
                    return DiskUploadOutcome(response = finalResp, usedLan = chunkRes.usedLan)
                }
                CatLinkDiagLogger.log("INFO", "Proxy", "Gateway lacks chunked_transfer_v1, falling back to legacy single-upload for $logTag ($fileLen B)")
            } catch (ce: io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
                return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = ce.message ?: "上传已取消")
            } catch (e: Exception) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "Proxy",
                    "Chunked disk upload failed for $logTag ($fileLen B): ${e.javaClass.simpleName}: ${e.message ?: "err"}"
                )
                return DiskUploadOutcome(errorStatus = 502, errorCode = "CHUNKED_UPLOAD_FAILED", errorMessage = e.message ?: "分片上传失败")
            } finally {
                activeUploadCancels.remove(clientUploadId, cancelFlag)
            }
        }

        if (fileLen > MAX_FILE_UPLOAD_BYTES) {
            return DiskUploadOutcome(
                errorStatus = 413,
                errorCode = "CHUNKED_UPLOAD_UNSUPPORTED",
                errorMessage = "电脑端猫猫连线底座尚未升级，更新底座后即可不限大小分片传大文件",
            )
        }

        val singleCancelFlag = AtomicBoolean(false)
        activeUploadCancels.put(clientUploadId, singleCancelFlag)?.set(true)
        val isSingleCancelled: () -> Boolean = {
            singleCancelFlag.get() ||
                (externalCancelFlag?.get() == true) ||
                (socket != null && socket.isClosed) ||
                Thread.currentThread().isInterrupted
        }
        val singleStartedMs = System.currentTimeMillis()
        val singleUploadedBytes = java.util.concurrent.atomic.AtomicLong(0L)
        val singleLastEmitMs = java.util.concurrent.atomic.AtomicLong(0L)
        val singleTransportRef = java.util.concurrent.atomic.AtomicReference(if (canUseLan) "lan" else "5g")

        fun emitSingleProgress(uploaded: Long, phase: String, force: Boolean = false) {
            val now = System.currentTimeMillis()
            if (!force && now - singleLastEmitMs.get() < 120L) return
            singleLastEmitMs.set(now)
            val clamped = uploaded.coerceIn(0L, fileLen)
            val elapsedMs = (now - singleStartedMs).coerceAtLeast(200L)
            val speed = if (phase == "uploading" || phase == "done") (clamped * 1000L) / elapsedMs else 0L
            try {
                effectiveProgressEmitter(
                    io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent(
                        clientUploadId = clientUploadId,
                        fileName = fileName,
                        uploadedBytes = clamped,
                        totalBytes = fileLen,
                        confirmedParts = if (phase == "done") 1 else 0,
                        totalParts = 1,
                        speedBps = speed,
                        transport = singleTransportRef.get(),
                        phase = phase,
                        outboxItemId = outboxItemId,
                        entityId = entityId,
                        fileIndex = fileIndex,
                        fileCount = fileCount,
                    )
                )
            } catch (_: Throwable) {
            }
        }

        val onSingleWireDelta: (Long) -> Unit = { delta ->
            if (delta > 0L) {
                val cur = singleUploadedBytes.addAndGet(delta)
                emitSingleProgress(cur, "uploading", force = false)
            }
        }

        try {
            if (isSingleCancelled()) {
                return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = "上传已取消")
            }
            emitSingleProgress(0L, "uploading", force = true)

            var uploadResp: RpcHttpResponse? = null
            var usedLan = false
            var lanFailure: Exception? = null

            if (canUseLan && endpoint != null) {
                val encodedName = try {
                    URLEncoder.encode(fileName, "UTF-8").replace("+", "%20")
                } catch (_: Exception) {
                    "attachment.bin"
                }
                val scopeQuery = if (scope == "transfer") "&scope=transfer" else ""
                val uploadUrl = "${endpoint.url.trimEnd('/')}/api/v1/files/upload?filename=$encodedName$scopeQuery"
                val upstreamWriteStarted = AtomicBoolean(false)
                val mediaType = mimeType.toMediaTypeOrNull()

                val baseClient = clientProvider(endpoint)
                val lanUploadReadTimeoutMs = CatLinkNativeHelpers.computeLanRequestReadTimeoutMs(
                    method = "POST",
                    pathOnly = "/api/v1/files/upload",
                    contentLength = fileLen,
                )
                fun executeLanSingleUpload(): Response {
                    var attempt = 0
                    while (true) {
                        attempt += 1
                        upstreamWriteStarted.set(false)
                        singleUploadedBytes.set(0L)
                        val usedFreshConn = AtomicBoolean(false)
                        val callClient = baseClient.newBuilder()
                            .readTimeout(lanUploadReadTimeoutMs, TimeUnit.MILLISECONDS)
                            .eventListener(object : EventListener() {
                                override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                                    usedFreshConn.set(true)
                                }
                            })
                            .build()
                        val reqBuilder = Request.Builder().url(uploadUrl)
                        authHeader?.let { reqBuilder.header("Authorization", it) }
                        reqBuilder.header("X-Filename", encodedName)
                        reqBuilder.header("X-Mime-Type", mimeType)
                        if (scope == "transfer") {
                            reqBuilder.header("X-CatLink-Scope", "transfer")
                        }
                        if (pinnedMachine != null) {
                            reqBuilder.header("X-CatLink-Target-Machine", pinnedMachine)
                        }
                        val reqBody = TrackingRequestBody(
                            FileStreamingRequestBody(
                                file = dataFile,
                                length = fileLen,
                                mediaType = mediaType,
                                isCancelled = isSingleCancelled,
                                onBytesSent = onSingleWireDelta,
                            ),
                            upstreamWriteStarted,
                        )
                        try {
                            return callClient.newCall(reqBuilder.post(reqBody).build()).execute()
                        } catch (ioEx: IOException) {
                            if (ioEx is io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
                                throw ioEx
                            }
                            if (attempt == 1 && !usedFreshConn.get()) {
                                try {
                                    baseClient.connectionPool.evictAll()
                                } catch (_: Exception) {
                                }
                                continue
                            }
                            throw ioEx
                        }
                    }
                }
                try {
                    executeLanSingleUpload().use { resp ->
                        val bodyText = resp.body?.string().orEmpty()
                        val handledMachine = resp.header("X-CatLink-Handled-Machine")?.trim()?.takeIf { it.isNotEmpty() }
                            ?: lanMachineId
                        val handledPeer = resp.header("X-CatLink-Handled-Peer")?.trim()?.takeIf { it.isNotEmpty() }
                        uploadResp = RpcHttpResponse(
                            status = resp.code,
                            bodyJson = bodyText,
                            handledByMachine = handledMachine,
                            handledByPeerId = handledPeer,
                        )
                        usedLan = true
                    }
                } catch (ce: io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
                    emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                    return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = ce.message ?: "上传已取消")
                } catch (e: Exception) {
                    if (isSingleCancelled()) {
                        emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                        return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = "上传已取消")
                    }
                    lanFailure = e
                    val canFailover = !upstreamWriteStarted.get() &&
                        CatLinkNativeHelpers.isSafeToFailoverAfterLanError("POST", false, e) &&
                        (resolveRpc5g() != null || hasConfigured5g)
                    if (canFailover) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "Local disk LAN upload failed (${e.javaClass.simpleName}), seamlessly switching to 5G for $logTag"
                        )
                        singleTransportRef.set("5g")
                        singleUploadedBytes.set(0L)
                        if (resolveRpc5g() == null && hasConfigured5g) {
                            ensureCloud5gAwake()
                        }
                        val live5g = awaitRpc5gConnected(
                            maxWaitMs = maxOf(CLOUD_FAILOVER_WAIT_MS, CLOUD_READY_WAIT_MS),
                            clientSocket = socket,
                            allowNullWhileWaiting = hasConfigured5g,
                        )
                        if (live5g != null) {
                            try {
                                uploadResp = FileInputStream(dataFile).use { fis ->
                                    live5g.uploadFileOver5g(
                                        input = fis,
                                        contentLength = fileLen,
                                        fileName = fileName,
                                        mimeType = mimeType,
                                        scope = scope,
                                        tempDir = resolveTempDir(),
                                        pinnedMachineId = pinnedMachine,
                                        isCancelled = isSingleCancelled,
                                        onWireBytesSent = onSingleWireDelta,
                                    )
                                }
                            } catch (ce: io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
                                emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                                return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = ce.message ?: "上传已取消")
                            } catch (e5g: Exception) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Proxy",
                                    "Local disk 5G failover upload failed for $logTag: ${e5g.javaClass.simpleName}: ${e5g.message}"
                                )
                                emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                                return DiskUploadOutcome(errorStatus = 502, errorCode = "CLOUD_5G_UPLOAD_FAILED", errorMessage = e5g.message ?: "5g_upload_error")
                            }
                        }
                    }
                }
            } else {
                singleTransportRef.set("5g")
                if (resolveRpc5g() == null && hasConfigured5g) {
                    ensureCloud5gAwake()
                }
                val live5g = awaitRpc5gConnected(
                    maxWaitMs = CLOUD_READY_WAIT_MS,
                    clientSocket = socket,
                    allowNullWhileWaiting = hasConfigured5g,
                )
                if (live5g == null) {
                    emitSingleProgress(0L, "error", force = true)
                    return if (!hasConfigured5g && endpoint == null) {
                        DiskUploadOutcome(errorStatus = 503, errorCode = "NOT_CONFIGURED", errorMessage = "尚未配置电脑网关或云阵列 5G 通道")
                    } else {
                        DiskUploadOutcome(errorStatus = 503, errorCode = "CLOUD_5G_CONNECTING", errorMessage = "云阵列 5G 加密通道正在重连，请稍候")
                    }
                }
                try {
                    uploadResp = FileInputStream(dataFile).use { fis ->
                        live5g.uploadFileOver5g(
                            input = fis,
                            contentLength = fileLen,
                            fileName = fileName,
                            mimeType = mimeType,
                            scope = scope,
                            tempDir = resolveTempDir(),
                            pinnedMachineId = pinnedMachine,
                            isCancelled = isSingleCancelled,
                            onWireBytesSent = onSingleWireDelta,
                        )
                    }
                } catch (ce: io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
                    emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                    return DiskUploadOutcome(errorStatus = 499, errorCode = "UPLOAD_CANCELLED", errorMessage = ce.message ?: "上传已取消")
                } catch (e5g: Exception) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "Proxy",
                        "Local disk 5G upload failed for $logTag: ${e5g.javaClass.simpleName}: ${e5g.message}"
                    )
                    emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                    return DiskUploadOutcome(errorStatus = 502, errorCode = "CLOUD_5G_UPLOAD_FAILED", errorMessage = e5g.message ?: "5g_upload_error")
                }
            }

            val finalResp = uploadResp
            if (finalResp == null) {
                emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
                return DiskUploadOutcome(errorStatus = 502, errorCode = "UPSTREAM_UNREACHABLE", errorMessage = lanFailure?.message ?: "无可用链路上传附件")
            }

            val effectiveHandledMachine = finalResp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }
                ?: extractUploadDataField(finalResp.bodyJson, "handled_machine")
                ?: extractUploadDataField(finalResp.bodyJson, "handled_by_machine")
                ?: if (usedLan) lanMachineId else null
            val effectiveResp = finalResp.copy(
                handledByMachine = effectiveHandledMachine,
                bodyJson = if (finalResp.status in 200..299 && !effectiveHandledMachine.isNullOrBlank()) {
                    injectHandledMachineIntoUploadJson(finalResp.bodyJson, effectiveHandledMachine)
                } else {
                    finalResp.bodyJson
                },
            )
            if (effectiveResp.status in 200..299) {
                emitSingleProgress(fileLen, "done", force = true)
            } else {
                emitSingleProgress(singleUploadedBytes.get(), "error", force = true)
            }
            return DiskUploadOutcome(response = effectiveResp, usedLan = usedLan)
        } finally {
            activeUploadCancels.remove(clientUploadId, singleCancelFlag)
        }
    }

    private fun uploadOutboxThumbnailBestEffort(
        vault: io.github.jurybu.catlink.files.NativeOutboxFileVault,
        vaultId: String,
        fileId: String,
        targetMachine: String?,
        preferLan: Boolean,
        endpoint: RelayEndpoint?,
        lanMachineId: String?,
        authHeader: String?,
    ) {
        try {
            val thumbBytes = vault.generateThumbnailBytes(vaultId) ?: return
            if (thumbBytes.isEmpty()) return
            uploadThumbnailBytesBestEffort(
                thumbBytes = thumbBytes,
                fileId = fileId,
                targetMachine = targetMachine,
                preferLan = preferLan,
                endpoint = endpoint,
                lanMachineId = lanMachineId,
                authHeader = authHeader,
            )
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "Best-effort outbox thumbnail upload skipped for $fileId: ${t.javaClass.simpleName}"
            )
        }
    }

    private fun uploadThumbnailBytesBestEffort(
        thumbBytes: ByteArray,
        fileId: String,
        targetMachine: String?,
        preferLan: Boolean,
        endpoint: RelayEndpoint?,
        lanMachineId: String?,
        authHeader: String?,
    ) {
        try {
            if (thumbBytes.isEmpty()) return
            val canThumbLan = preferLan &&
                endpoint != null &&
                endpoint.url.isNotBlank() &&
                endpoint.mode != "cloud_rpc" &&
                (targetMachine == null || lanMachineId == null || targetMachine == lanMachineId)
            if (canThumbLan && endpoint != null) {
                val encodedFileId = try {
                    URLEncoder.encode(fileId, "UTF-8").replace("+", "%20")
                } catch (_: Exception) {
                    fileId
                }
                val thumbUrl = "${endpoint.url.trimEnd('/')}/api/v1/files/$encodedFileId/thumb"
                val reqBuilder = Request.Builder()
                    .url(thumbUrl)
                    .put(thumbBytes.toRequestBody("image/jpeg".toMediaTypeOrNull()))
                if (!authHeader.isNullOrBlank()) {
                    reqBuilder.header("Authorization", authHeader)
                }
                if (!targetMachine.isNullOrBlank()) {
                    reqBuilder.header("X-CatLink-Target-Machine", targetMachine)
                }
                clientProvider(endpoint).newCall(reqBuilder.build()).execute().use { _ -> }
                return
            }
            val live5g = resolveRpc5g()?.takeIf { it.isConnected() } ?: return
            val thumbPayload = CatLinkNativeHelpers.buildThumbRpcPayloadJson(
                rawBytes = thumbBytes,
                contentTypeHeader = "image/jpeg",
                explicitMimeHeader = "image/jpeg",
            ) ?: return
            val encodedFileId5g = try {
                URLEncoder.encode(fileId, "UTF-8").replace("+", "%20")
            } catch (_: Exception) {
                fileId
            }
            live5g.dispatchRpc(
                method = "PUT",
                path = "/api/v1/files/$encodedFileId5g/thumb",
                query = emptyMap(),
                bodyJson = thumbPayload,
                timeoutMs = 15_000L,
                pinnedMachineId = targetMachine,
            )
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "Best-effort thumbnail upload skipped for $fileId: ${t.javaClass.simpleName}"
            )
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
        val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
        val clientUploadId = headers["x-catlink-client-upload-id"]?.trim()?.takeIf {
            io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidClientUploadId(it)
        }
        val cancelFlag = if (clientUploadId != null) AtomicBoolean(false) else null
        if (clientUploadId != null && cancelFlag != null) {
            activeUploadCancels.put(clientUploadId, cancelFlag)?.set(true)
        }
        val startedMs = System.currentTimeMillis()
        val uploadedBytes = java.util.concurrent.atomic.AtomicLong(0L)
        val lastEmitMs = java.util.concurrent.atomic.AtomicLong(0L)
        fun emitProgress(uploaded: Long, phase: String, force: Boolean = false) {
            if (clientUploadId == null) return
            val now = System.currentTimeMillis()
            if (!force && now - lastEmitMs.get() < 120L) return
            lastEmitMs.set(now)
            val clamped = uploaded.coerceIn(0L, contentLength)
            val elapsedMs = (now - startedMs).coerceAtLeast(200L)
            val speed = if (phase == "uploading" || phase == "done") (clamped * 1000L) / elapsedMs else 0L
            try {
                uploadProgressEmitter(
                    io.github.jurybu.catlink.files.ChunkedTransferEngine.ProgressEvent(
                        clientUploadId = clientUploadId,
                        fileName = fileName,
                        uploadedBytes = clamped,
                        totalBytes = contentLength,
                        confirmedParts = if (phase == "done") 1 else 0,
                        totalParts = 1,
                        speedBps = speed,
                        transport = "5g",
                        phase = phase,
                    )
                )
            } catch (_: Throwable) {
            }
        }
        val isCancelledCheck: (() -> Boolean)? = if (cancelFlag != null) {
            { cancelFlag.get() || Thread.currentThread().isInterrupted }
        } else {
            null
        }
        val onWireDelta: ((Long) -> Unit)? = if (clientUploadId != null) {
            { delta ->
                if (delta > 0L) {
                    val cur = uploadedBytes.addAndGet(delta)
                    emitProgress(cur, "uploading", force = false)
                }
            }
        } else {
            null
        }

        try {
            if (clientUploadId != null) {
                emitProgress(0L, "uploading", force = true)
            }
            val rpcResp = rpc5g.uploadFileOver5g(
                input = input,
                contentLength = contentLength,
                fileName = fileName,
                mimeType = mimeType,
                scope = scope,
                tempDir = resolveTempDir(),
                pinnedMachineId = pinnedMachine,
                isCancelled = isCancelledCheck,
                onWireBytesSent = onWireDelta,
            )
            if (clientUploadId != null) {
                emitProgress(
                    if (rpcResp.status in 200..299) contentLength else uploadedBytes.get(),
                    if (rpcResp.status in 200..299) "done" else "error",
                    force = true,
                )
            }
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(rpcResp),
            )
        } catch (ce: io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException) {
            emitProgress(uploadedBytes.get(), "error", force = true)
            writeJsonError(output, 499, "Client Closed Request", "UPLOAD_CANCELLED", ce.message ?: "上传已取消")
        } catch (e: Exception) {
            emitProgress(uploadedBytes.get(), "error", force = true)
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G file upload failed (502) scope=$scope bytes=$contentLength: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_UPLOAD_FAILED", e.message ?: "5g_upload_error")
        } finally {
            if (clientUploadId != null && cancelFlag != null) {
                activeUploadCancels.remove(clientUploadId, cancelFlag)
            }
        }
    }

    private fun handle5gChunkPartUpload(
        rpc5g: Proxy5gTransport,
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        headers: Map<String, String>,
        output: OutputStream,
    ) {
        if (contentLength <= 0L) {
            writeJsonError(output, 400, "Bad Request", "PART_EMPTY", "上传分片不能为空")
            return
        }
        if (contentLength > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_PART_BYTES) {
            writeJsonError(output, 413, "Payload Too Large", "PART_TOO_LARGE", "单分片大小不能超过 16 MiB")
            return
        }
        val partSha256 = headers["x-part-sha256"]?.trim()?.takeIf { it.isNotEmpty() }
        val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
        try {
            val rpcResp = rpc5g.uploadChunkPartOver5g(
                uploadId = uploadId,
                partIndex = partIndex,
                input = input,
                contentLength = contentLength,
                partSha256 = partSha256,
                tempDir = resolveTempDir(),
                pinnedMachineId = pinnedMachine,
            )
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(rpcResp),
            )
        } catch (e: Exception) {
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "5G chunk part #$partIndex upload failed (502) uploadId=$uploadId bytes=$contentLength: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            writeJsonError(output, 502, "Bad Gateway", "CLOUD_5G_PART_UPLOAD_FAILED", e.message ?: "5g_part_upload_error")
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
        val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
        try {
            val rpcResp = rpc5g.dispatchRpc("PUT", pathOnly, queryMap, bodyJson, 15_000L, pinnedMachine)
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(rpcResp),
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

    private class ClientWriteTrackingOutputStream(
        private val delegate: OutputStream,
        private val clientWriteFailed: AtomicBoolean,
    ) : OutputStream() {
        override fun write(b: Int) {
            try {
                delegate.write(b)
            } catch (e: IOException) {
                clientWriteFailed.set(true)
                throw e
            }
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            try {
                delegate.write(b, off, len)
            } catch (e: IOException) {
                clientWriteFailed.set(true)
                throw e
            }
        }

        override fun flush() {
            try {
                delegate.flush()
            } catch (e: IOException) {
                clientWriteFailed.set(true)
                throw e
            }
        }
    }

    private fun serveLocalCachedFileResponse(
        socket: Socket,
        method: String,
        cachedFile: File,
        headers: Map<String, String>,
        output: OutputStream,
    ): Boolean {
        var headersSent = false
        val clientWriteFailed = AtomicBoolean(false)
        val trackedOutput = ClientWriteTrackingOutputStream(output, clientWriteFailed)
        try {
            val totalLength = cachedFile.length()
            if (!cachedFile.isFile || totalLength <= 0L) {
                return false
            }
            val contentType = io.github.jurybu.catlink.files.AttachmentFileHelpers.resolveMimeType(cachedFile.name)
            val baseHeaders = mutableListOf(
                "Content-Disposition" to buildContentDisposition(cachedFile.name, contentType),
                "X-Content-Type-Options" to "nosniff",
                "Accept-Ranges" to "bytes",
                "X-CatLink-Cache" to "hit",
            )
            val rangeSpec = parseSingleByteRange(headers["range"], totalLength)
            try {
                socket.soTimeout = 0
            } catch (_: Exception) {
            }
            when (rangeSpec) {
                is ByteRangeSpec.Invalid -> {
                    baseHeaders.add("Content-Range" to "bytes */$totalLength")
                    headersSent = true
                    writeResponseHeaders(
                        output = trackedOutput,
                        status = 416,
                        reason = reasonPhrase(416),
                        contentType = "text/plain; charset=utf-8",
                        contentLength = 0L,
                        extraHeaders = baseHeaders,
                    )
                    trackedOutput.flush()
                    return true
                }

                is ByteRangeSpec.Satisfiable -> {
                    val sliceLen = rangeSpec.end - rangeSpec.start + 1L
                    baseHeaders.add("Content-Range" to "bytes ${rangeSpec.start}-${rangeSpec.end}/$totalLength")
                    if (method == "HEAD") {
                        headersSent = true
                        writeResponseHeaders(
                            output = trackedOutput,
                            status = 206,
                            reason = reasonPhrase(206),
                            contentType = contentType,
                            contentLength = sliceLen,
                            extraHeaders = baseHeaders,
                        )
                        trackedOutput.flush()
                        return true
                    }
                    RandomAccessFile(cachedFile, "r").use { raf ->
                        raf.seek(rangeSpec.start)
                        headersSent = true
                        writeResponseHeaders(
                            output = trackedOutput,
                            status = 206,
                            reason = reasonPhrase(206),
                            contentType = contentType,
                            contentLength = sliceLen,
                            extraHeaders = baseHeaders,
                        )
                        copyBoundedFromRaf(raf, trackedOutput, sliceLen)
                    }
                    trackedOutput.flush()
                    return true
                }

                is ByteRangeSpec.None -> {
                    if (method == "HEAD") {
                        headersSent = true
                        writeResponseHeaders(
                            output = trackedOutput,
                            status = 200,
                            reason = reasonPhrase(200),
                            contentType = contentType,
                            contentLength = totalLength,
                            extraHeaders = baseHeaders,
                        )
                        trackedOutput.flush()
                        return true
                    }
                    FileInputStream(cachedFile).use { fis ->
                        headersSent = true
                        writeResponseHeaders(
                            output = trackedOutput,
                            status = 200,
                            reason = reasonPhrase(200),
                            contentType = contentType,
                            contentLength = totalLength,
                            extraHeaders = baseHeaders,
                        )
                        copyStream(fis, trackedOutput)
                    }
                    trackedOutput.flush()
                    return true
                }
            }
        } catch (e: IOException) {
            if (clientWriteFailed.get() && isExpectedClientDisconnect(e)) {
                return true
            }
            if (!headersSent) {
                return false
            }
            if (!isExpectedClientDisconnect(e)) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "Proxy",
                    "Local cached file stream interrupted (${cachedFile.name}): ${e.javaClass.simpleName}: ${e.message ?: "io"}"
                )
            }
            return true
        } catch (e: Exception) {
            if (!headersSent) {
                return false
            }
            CatLinkDiagLogger.log(
                "WARN",
                "Proxy",
                "Local cached file response error: ${e.javaClass.simpleName}: ${e.message ?: "err"}"
            )
            return true
        }
    }

    private fun handle5gFileDownload(
        socket: Socket,
        rpc5g: Proxy5gTransport,
        method: String,
        fileId: String,
        headers: Map<String, String>,
        queryMap: Map<String, String>,
        output: OutputStream,
    ) {
        var headersSent = false
        val clientWriteFailed = AtomicBoolean(false)
        val trackedOutput = ClientWriteTrackingOutputStream(output, clientWriteFailed)
        val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
        val downloadId = headers["x-catlink-download-id"]?.trim()?.takeIf { it.isNotEmpty() }
        val expectedBytesHint = headers["x-catlink-expected-bytes"]?.trim()?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
        val isThumbQuery = queryMap["variant"]?.trim().equals("thumb", ignoreCase = true)
        val isCancelRequested: () -> Boolean = {
            clientWriteFailed.get() ||
                NativeDownloadProgressBus.isCancelled(downloadId) ||
                socket.isClosed ||
                socket.isInputShutdown ||
                Thread.currentThread().isInterrupted
        }
        val writeStreamHeaders: (Int, String, String, Long, String?, String, String?) -> Unit =
            { status, contentType, fileName, contentLength, contentRange, variant, errorBodyJson ->
                headersSent = true
                if (errorBodyJson != null) {
                    val errBytes = errorBodyJson.toByteArray(Charsets.UTF_8)
                    writeResponseHeaders(
                        output = trackedOutput,
                        status = status,
                        reason = reasonPhrase(status),
                        contentType = "application/json; charset=utf-8",
                        contentLength = errBytes.size.toLong(),
                    )
                    if (method != "HEAD" && errBytes.isNotEmpty()) {
                        trackedOutput.write(errBytes)
                    }
                    trackedOutput.flush()
                } else {
                    val extra = mutableListOf(
                        "X-Content-Type-Options" to "nosniff",
                        "Accept-Ranges" to "bytes",
                    )
                    if (fileName.isNotBlank()) {
                        extra.add("Content-Disposition" to buildContentDisposition(fileName, contentType))
                    }
                    if (!contentRange.isNullOrBlank()) {
                        extra.add("Content-Range" to contentRange)
                    }
                    if (variant.isNotBlank()) {
                        extra.add("X-CatLink-Variant" to variant)
                    }
                    writeResponseHeaders(
                        output = trackedOutput,
                        status = status,
                        reason = reasonPhrase(status),
                        contentType = contentType,
                        contentLength = contentLength,
                        extraHeaders = extra,
                    )
                    trackedOutput.flush()
                }
            }
        try {
            try {
                socket.soTimeout = 0
            } catch (_: Exception) {
            }

            var activeTransport = rpc5g
            // Proactive ranged 4 MiB / 8 MiB streaming for files > 4 MiB (or explicit Range requests):
            // eliminates the 2% -> 100% stall jump AND prevents 45s single-bundle bridge upload_stalled.
            val preferProactiveChunked = !isThumbQuery &&
                (expectedBytesHint > PROACTIVE_CHUNKED_5G_DOWNLOAD_THRESHOLD_BYTES ||
                    !headers["range"].isNullOrBlank())
            if (preferProactiveChunked) {
                var legacyFallbackNeeded = false
                var chunkAttempt = 0
                while (true) {
                    chunkAttempt += 1
                    try {
                        val streamed = activeTransport.streamLargeFileChunkedOver5g(
                            method = method,
                            fileId = fileId,
                            rangeHeader = headers["range"],
                            query = queryMap,
                            tempDir = resolveTempDir(),
                            pinnedMachineId = pinnedMachine,
                            output = trackedOutput,
                            downloadId = downloadId,
                            expectedTotalBytesHint = expectedBytesHint,
                            isCancelled = isCancelRequested,
                            writeHeaders = writeStreamHeaders,
                        )
                        if (streamed) return
                        legacyFallbackNeeded = true
                        break
                    } catch (e: Exception) {
                        if (headersSent || clientWriteFailed.get() || isCancelRequested()) {
                            throw e
                        }
                        val msgLower = e.message?.lowercase(Locale.ROOT).orEmpty()
                        val isLegacyMetaMiss = e is IllegalStateException &&
                            (msgLower.contains("file_total_bytes") || msgLower.contains("unsupported ranged"))
                        if (isLegacyMetaMiss) {
                            CatLinkDiagLogger.log(
                                "INFO",
                                "Proxy",
                                "Proactive 5G ranged download unsupported by legacy gateway for $fileId; falling back to single-bundle"
                            )
                            legacyFallbackNeeded = true
                            break
                        }
                        if (chunkAttempt < 2 && !CatLinkNativeHelpers.isTimeoutExceptionChain(e)) {
                            val recovered = awaitRpc5gConnected(
                                maxWaitMs = 2_500L,
                                clientSocket = socket,
                                allowNullWhileWaiting = hasConfigured5gProvider(),
                            )
                            if (recovered != null) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Proxy",
                                    "Proactive 5G ranged download transient error before headers for $fileId (${e.javaClass.simpleName}), retrying once after reconnect"
                                )
                                activeTransport = recovered
                                continue
                            }
                        }
                        throw e
                    }
                }
                if (!legacyFallbackNeeded) return
            }

            var dlAttempt = 0
            while (true) {
                dlAttempt += 1
                try {
                    activeTransport.downloadFileOver5g(
                        fileId = fileId,
                        query = queryMap,
                        tempDir = resolveTempDir(),
                        pinnedMachineId = pinnedMachine,
                        allowChunked413Passthrough = true,
                        downloadId = downloadId,
                        isCancelled = isCancelRequested,
                        expectedBytesHint = expectedBytesHint,
                    ).use { dl ->
                        if (dl.status == 413 && !isThumbQuery && dl.errorBodyJson != null) {
                            val errCode = try {
                                JSONObject(dl.errorBodyJson).optString("error_code", "").trim()
                            } catch (_: Exception) {
                                ""
                            }
                            if (errCode == "FILE_TOO_LARGE_USE_RANGE") {
                                val streamed = activeTransport.streamLargeFileChunkedOver5g(
                                    method = method,
                                    fileId = fileId,
                                    rangeHeader = headers["range"],
                                    query = queryMap,
                                    tempDir = resolveTempDir(),
                                    pinnedMachineId = dl.handledByMachine ?: pinnedMachine,
                                    output = trackedOutput,
                                    downloadId = downloadId,
                                    expectedTotalBytesHint = expectedBytesHint,
                                    isCancelled = isCancelRequested,
                                    writeHeaders = writeStreamHeaders,
                                )
                                if (streamed) return
                            }
                        }
                        if (dl.errorBodyJson != null) {
                            val errBytes = dl.errorBodyJson.toByteArray(Charsets.UTF_8)
                            headersSent = true
                            writeResponseHeaders(
                                output = trackedOutput,
                                status = dl.status,
                                reason = reasonPhrase(dl.status),
                                contentType = "application/json; charset=utf-8",
                                contentLength = errBytes.size.toLong(),
                            )
                            if (method != "HEAD" && errBytes.isNotEmpty()) {
                                trackedOutput.write(errBytes)
                            }
                            trackedOutput.flush()
                            return
                        }

                        val inlineBytes = dl.inlineBytes
                        val tempFile = dl.tempFile
                        if (inlineBytes == null && (tempFile == null || !tempFile.isFile)) {
                            headersSent = true
                            writeJsonError(trackedOutput, 502, "Bad Gateway", "CLOUD_5G_DOWNLOAD_EMPTY", "下载文件为空")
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
                                    output = trackedOutput,
                                    status = 416,
                                    reason = reasonPhrase(416),
                                    contentType = "text/plain; charset=utf-8",
                                    contentLength = 0L,
                                    extraHeaders = baseHeaders,
                                )
                                trackedOutput.flush()
                                return
                            }

                            is ByteRangeSpec.Satisfiable -> {
                                val sliceLen = rangeSpec.end - rangeSpec.start + 1L
                                baseHeaders.add("Content-Range" to "bytes ${rangeSpec.start}-${rangeSpec.end}/$totalLength")
                                headersSent = true
                                writeResponseHeaders(
                                    output = trackedOutput,
                                    status = 206,
                                    reason = reasonPhrase(206),
                                    contentType = dl.contentType,
                                    contentLength = sliceLen,
                                    extraHeaders = baseHeaders,
                                )
                                if (method != "HEAD") {
                                    if (inlineBytes != null) {
                                        trackedOutput.write(inlineBytes, rangeSpec.start.toInt(), sliceLen.toInt())
                                    } else {
                                        RandomAccessFile(tempFile!!, "r").use { raf ->
                                            raf.seek(rangeSpec.start)
                                            copyBoundedFromRaf(raf, trackedOutput, sliceLen)
                                        }
                                    }
                                }
                                trackedOutput.flush()
                                return
                            }

                            is ByteRangeSpec.None -> {
                                headersSent = true
                                writeResponseHeaders(
                                    output = trackedOutput,
                                    status = dl.status,
                                    reason = reasonPhrase(dl.status),
                                    contentType = dl.contentType,
                                    contentLength = totalLength,
                                    extraHeaders = baseHeaders,
                                )
                                if (method != "HEAD") {
                                    if (inlineBytes != null) {
                                        if (inlineBytes.isNotEmpty()) {
                                            trackedOutput.write(inlineBytes)
                                        }
                                    } else {
                                        FileInputStream(tempFile!!).use { fis ->
                                            copyStream(fis, trackedOutput)
                                        }
                                    }
                                }
                                trackedOutput.flush()
                                return
                            }
                        }
                    }
                } catch (e: Exception) {
                    if (headersSent ||
                        clientWriteFailed.get() ||
                        isCancelRequested() ||
                        dlAttempt >= 2 ||
                        CatLinkNativeHelpers.isTimeoutExceptionChain(e)
                    ) {
                        throw e
                    }
                    // If the cloud 443 socket dropped mid-RPC before headers were written, wait briefly
                    // for failover reconnect and retry once cleanly instead of failing immediately.
                    val recovered = awaitRpc5gConnected(
                        maxWaitMs = 2_500L,
                        clientSocket = socket,
                        allowNullWhileWaiting = hasConfigured5gProvider(),
                    )
                    if (recovered != null) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "Proxy",
                            "5G download transient error before headers for $fileId (${e.javaClass.simpleName}), retrying once after reconnect"
                        )
                        activeTransport = recovered
                        continue
                    }
                    throw e
                }
            }
        } catch (e: Exception) {
            // Only treat EOF/reset as a silent client disconnect when writing to the local client
            // socket actually failed (never swallow upstream 5G socket EOF/reset before headersSent,
            // which previously caused OkHttp "unexpected end of stream on http://127.0.0.1:...").
            if (clientWriteFailed.get() && isExpectedClientDisconnect(e)) return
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
        } finally {
            NativeDownloadProgressBus.clearCancelled(downloadId)
        }
    }

    private fun handle5gJsonRpc(
        rpc5g: Proxy5gTransport,
        method: String,
        pathOnly: String,
        queryMap: Map<String, String>,
        headers: Map<String, String>,
        bodyBytes: ByteArray?,
        output: OutputStream,
    ) {
        if (bodyBytes != null && bodyBytes.size.toLong() > MAX_JSON_RPC_BODY_BYTES) {
            writeJsonError(output, 413, "Payload Too Large", "HTTP_BODY_TOO_LARGE", "5G JSON 请求体超过 2 MiB 限制")
            return
        }
        val pinnedMachine = headers["x-catlink-target-machine"]?.trim()?.takeIf { it.isNotEmpty() }
        try {
            val bodyStr = if (bodyBytes != null && bodyBytes.isNotEmpty()) {
                String(bodyBytes, Charsets.UTF_8)
            } else {
                null
            }
            val rpcResp = rpc5g.dispatchRpc(
                method = method,
                path = pathOnly,
                query = queryMap,
                bodyJson = bodyStr,
                timeoutMs = rpcTimeoutMsForPath(pathOnly),
                pinnedMachineId = pinnedMachine,
            )
            if (rpcResp.status >= 500) {
                CatLinkDiagLogger.log("WARN", "Proxy", "5G RPC $method $pathOnly returned HTTP ${rpcResp.status}")
            }
            writeSimpleResponse(
                output = output,
                status = rpcResp.status,
                reason = reasonPhrase(rpcResp.status),
                contentType = "application/json; charset=utf-8",
                body = rpcResp.bodyJson.toByteArray(Charsets.UTF_8),
                extraHeaders = buildHandledMachineHeaders(rpcResp),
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
            pathOnly.startsWith("/api/v1/files/uploads/") && pathOnly.endsWith("/complete") -> 120_000L
            pathOnly == "/api/v1/files/uploads/init" -> 25_000L
            pathOnly.endsWith("/adb/respond") -> 50_000L
            pathOnly.endsWith("/remote/session/prepare") ||
                pathOnly.endsWith("/remote/session/stop") -> 35_000L
            pathOnly.endsWith("/adb/revoke") ||
                pathOnly.endsWith("/adb/request") ||
                pathOnly.endsWith("/adb/upgrade-to-pair") ||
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
            resp.header("X-CatLink-Handled-Machine")?.let { add("X-CatLink-Handled-Machine" to it) }
            resp.header("X-CatLink-Handled-Peer")?.let { add("X-CatLink-Handled-Peer" to it) }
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
        sb.append("Access-Control-Allow-Headers: Authorization, Content-Type, X-Filename, X-File-Name, X-Mime-Type, X-CatLink-Scope, Range, If-None-Match, X-CatLink-Target-Machine, X-CatLink-Local-Secret, X-Part-Sha256, X-CatLink-Client-Upload-Id, X-CatLink-Expected-Bytes, X-CatLink-Bypass-Cache\r\n")
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Disposition, ETag, X-CatLink-Variant, X-CatLink-Handled-Machine, X-CatLink-Handled-Peer, X-CatLink-Cache\r\n")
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
        extraHeaders: Map<String, String>,
    ) {
        val headerList = if (extraHeaders.isEmpty()) {
            emptyList()
        } else {
            extraHeaders.entries.map { it.key to it.value }
        }
        writeSimpleResponse(
            output = output,
            status = status,
            reason = reason,
            contentType = contentType,
            body = body,
            extraHeaders = headerList,
        )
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
        202 -> "Accepted"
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
        499 -> "Client Closed Request"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        504 -> "Gateway Timeout"
        507 -> "Insufficient Storage"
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
        private val isCancelled: (() -> Boolean)? = null,
        private val onBytesSent: ((Long) -> Unit)? = null,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = length
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val buf = ByteArray(STREAM_BUF_BYTES)
            var written = 0L
            while (written < length) {
                if (isCancelled?.invoke() == true) {
                    throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                }
                val toRead = minOf(buf.size.toLong(), length - written).toInt()
                val n = input.read(buf, 0, toRead)
                if (n < 0) throw EOFException("Request stream ended early at $written/$length")
                if (n > 0) {
                    sink.write(buf, 0, n)
                    written += n.toLong()
                    onBytesSent?.invoke(n.toLong())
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
        private val isCancelled: (() -> Boolean)? = null,
        private val onBytesSent: ((Long) -> Unit)? = null,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = length
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val buf = ByteArray(STREAM_BUF_BYTES)
            FileInputStream(file).use { fis ->
                var remaining = length
                while (remaining > 0L) {
                    if (isCancelled?.invoke() == true) {
                        throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                    }
                    val toRead = minOf(buf.size.toLong(), remaining).toInt()
                    val n = fis.read(buf, 0, toRead)
                    if (n < 0) throw EOFException("Staged upload file ended early")
                    if (n > 0) {
                        sink.write(buf, 0, n)
                        remaining -= n.toLong()
                        onBytesSent?.invoke(n.toLong())
                    }
                }
            }
        }
    }

    companion object {
        private const val ALLOWED_WEBVIEW_ORIGIN = "https://appassets.androidplatform.net"
        private const val STREAM_BUF_BYTES = 65_536
        private val SAFE_SHARE_SEGMENT_RE = Regex("^[A-Za-z0-9_-]{4,64}$")

        private fun generateLocalBridgeSecret(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            val sb = StringBuilder(64)
            for (b in bytes) {
                sb.append(String.format(Locale.ROOT, "%02x", b))
            }
            return sb.toString()
        }
        private const val MAX_JSON_RPC_BODY_BYTES = 2L * 1024L * 1024L
        private const val MAX_LAN_STAGE_FAILOVER_BYTES = 16L * 1024L * 1024L
        private const val PROACTIVE_CHUNKED_5G_DOWNLOAD_THRESHOLD_BYTES = 4L * 1024L * 1024L
        private const val MAX_FILE_UPLOAD_BYTES = 64L * 1024L * 1024L
        private const val MAX_OUTBOX_STAGE_BYTES = 4L * 1024L * 1024L * 1024L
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
