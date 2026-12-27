package io.github.jurybu.catlink

import okhttp3.OkHttpClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.ConnectException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class LocalHttpProxyBridgeTest {

    private class FakeProxy5gTransport(
        initialConnected: Boolean = true,
        private val onDispatchRpc: (String, String, Map<String, String>, String?, Long) -> RpcHttpResponse = { _, _, _, _, _ ->
            RpcHttpResponse(200, """{"ok":true,"via":"5g"}""")
        },
        private val onDownloadFile: (String, Map<String, String>, File) -> DownloadedFileResult = { fileId, _, _ ->
            DownloadedFileResult(
                status = 200,
                contentType = "application/octet-stream",
                fileName = "$fileId.bin",
                contentLength = 0L,
                inlineBytes = ByteArray(0),
            )
        },
    ) : Proxy5gTransport {
        val connected = AtomicBoolean(initialConnected)
        val dispatchRpcCalls = AtomicInteger(0)
        val uploadCalls = AtomicInteger(0)
        val downloadCalls = AtomicInteger(0)

        override fun isConnected(): Boolean = connected.get()

        override fun dispatchRpc(
            method: String,
            path: String,
            query: Map<String, String>,
            bodyJson: String?,
            timeoutMs: Long,
        ): RpcHttpResponse {
            dispatchRpcCalls.incrementAndGet()
            return onDispatchRpc(method, path, query, bodyJson, timeoutMs)
        }

        override fun uploadFileOver5g(
            input: InputStream,
            contentLength: Long,
            fileName: String,
            mimeType: String,
            scope: String,
            tempDir: File,
        ): RpcHttpResponse {
            uploadCalls.incrementAndGet()
            return RpcHttpResponse(200, """{"ok":true,"via":"5g_upload"}""")
        }

        override fun downloadFileOver5g(
            fileId: String,
            query: Map<String, String>,
            tempDir: File,
        ): DownloadedFileResult {
            downloadCalls.incrementAndGet()
            return onDownloadFile(fileId, query, tempDir)
        }
    }

    private fun buildTestOkHttpClient(): OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()

    private fun shutdownOkHttpClient(client: OkHttpClient) {
        try {
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        } catch (_: Exception) {
        }
    }

    private fun readHttpRequestAndBody(rawInput: InputStream): Pair<String, ByteArray> {
        val input = BufferedInputStream(rawInput, 8192)
        val headerOut = ByteArrayOutputStream()
        var state = 0
        while (headerOut.size() < 65_536) {
            val b = input.read()
            if (b < 0) break
            headerOut.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (state == 4) break
        }
        val headerText = String(headerOut.toByteArray(), Charsets.ISO_8859_1)
        val contentLength = headerText
            .split("\r\n")
            .firstOrNull { it.lowercase(Locale.ROOT).startsWith("content-length:") }
            ?.substringAfter(':')
            ?.trim()
            ?.toIntOrNull()
            ?: 0
        val body = ByteArray(contentLength)
        var offset = 0
        while (offset < contentLength) {
            val n = input.read(body, offset, contentLength - offset)
            if (n <= 0) break
            offset += n
        }
        return headerText to if (offset == contentLength) body else body.copyOf(offset)
    }

    private fun wrapCause(depthFromRoot: Int, leaf: Throwable): Throwable {
        var cur: Throwable = leaf
        for (i in 1 until depthFromRoot) {
            cur = IOException("wrapper-$i", cur)
        }
        return cur
    }

    @Test
    fun clientDisconnectDuringUpstreamPostResponseDoesNotReplayTo5gOrCrashWorker() {
        val uncaught = AtomicReference<Throwable?>(null)
        val upstreamPostCount = AtomicInteger(0)
        val upstreamReceivedLatch = CountDownLatch(1)
        val clientClosedLatch = CountDownLatch(1)
        val upstreamFirstDoneLatch = CountDownLatch(1)
        val firstWorkerDoneLatch = CountDownLatch(1)
        val secondWorkerDoneLatch = CountDownLatch(1)
        val activeWorkerLatch = AtomicReference(firstWorkerDoneLatch)

        val largeBodyBytes = 512 * 1024
        val chunk32KiB = ByteArray(32 * 1024) { 0x41.toByte() }

        val upstreamServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val upstreamPort = upstreamServer.localPort
        val upstreamThread = Thread(Runnable {
            // 1. Handle the non-idempotent POST /api/v1/messages request and coordinate RST via latches
            try {
                upstreamServer.accept().use { upstreamSock ->
                    upstreamSock.soTimeout = 5000
                    val (reqHead, _) = readHttpRequestAndBody(upstreamSock.getInputStream())
                    if (reqHead.startsWith("POST /api/v1/messages")) {
                        upstreamPostCount.incrementAndGet()
                    }
                    upstreamReceivedLatch.countDown()
                    clientClosedLatch.await(5, TimeUnit.SECONDS)

                    val out = upstreamSock.getOutputStream()
                    val respHead = (
                        "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/octet-stream\r\n" +
                            "Content-Length: $largeBodyBytes\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                    try {
                        out.write(respHead)
                        out.flush()
                        var written = 0
                        while (written < largeBodyBytes) {
                            val toWrite = minOf(chunk32KiB.size, largeBodyBytes - written)
                            out.write(chunk32KiB, 0, toWrite)
                            out.flush()
                            written += toWrite
                        }
                    } catch (_: IOException) {
                        // Expected once proxy aborts reading because local client already RST-closed
                    }
                }
            } catch (_: Exception) {
            } finally {
                upstreamFirstDoneLatch.countDown()
            }

            // 2. Serve a normal follow-up request to prove the bridge stays healthy
            try {
                upstreamServer.accept().use { upstreamSock ->
                    upstreamSock.soTimeout = 5000
                    readHttpRequestAndBody(upstreamSock.getInputStream())
                    val body = """{"ok":true,"healthy":true}""".toByteArray(Charsets.UTF_8)
                    val respHead = (
                        "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json; charset=utf-8\r\n" +
                            "Content-Length: ${body.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                    val out = upstreamSock.getOutputStream()
                    out.write(respHead)
                    out.write(body)
                    out.flush()
                }
            } catch (_: Exception) {
            }
        }, "test-upstream-lan-stub").apply {
            isDaemon = true
            start()
        }

        val fake5g = FakeProxy5gTransport(initialConnected = true)
        val okHttpClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { RelayEndpoint(url = "http://127.0.0.1:$upstreamPort", mode = "http") },
            tokenProvider = { "demo-tok" },
            clientProvider = { okHttpClient },
            rpcTransportProvider = { fake5g },
        )
        bridge.onWorkerUncaughtForTest = { e -> uncaught.compareAndSet(null, e) }
        bridge.onWorkerFinishedForTest = { activeWorkerLatch.get().countDown() }

        try {
            val port = bridge.start()
            assertTrue("proxy must bind an ephemeral loopback port", port > 0)

            val postBody = """{"content":"non-idempotent-probe"}""".toByteArray(Charsets.UTF_8)
            val postReq = (
                "POST /api/v1/messages HTTP/1.1\r\n" +
                    "Host: 127.0.0.1\r\n" +
                    "Authorization: Bearer demo-tok\r\n" +
                    "Content-Type: application/json\r\n" +
                    "Content-Length: ${postBody.size}\r\n\r\n"
                ).toByteArray(Charsets.ISO_8859_1)

            // Client sends POST, waits until LAN upstream definitely received it, then sends RST
            Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(postReq)
                out.write(postBody)
                out.flush()

                assertTrue(
                    "upstream must receive POST /api/v1/messages before client RST",
                    upstreamReceivedLatch.await(5, TimeUnit.SECONDS),
                )
                sock.setSoLinger(true, 0)
                sock.close()
            }
            // Socket is now RST-closed; release upstream to stream 512 KiB back into the broken pipe
            clientClosedLatch.countDown()

            assertTrue(
                "proxy worker must finish handling broken-pipe response within timeout",
                firstWorkerDoneLatch.await(5, TimeUnit.SECONDS),
            )
            assertTrue(
                "upstream stub must finish first response within timeout",
                upstreamFirstDoneLatch.await(5, TimeUnit.SECONDS),
            )

            assertEquals("LAN upstream must receive exact 1 POST", 1, upstreamPostCount.get())
            assertEquals(
                "client Broken pipe after LAN response must NEVER replay POST to 5G",
                0,
                fake5g.dispatchRpcCalls.get(),
            )
            assertEquals("5G upload must never be invoked", 0, fake5g.uploadCalls.get())
            assertEquals("5G download must never be invoked", 0, fake5g.downloadCalls.get())
            assertNull("worker thread must never escape with uncaught exception", uncaught.get())

            // Follow-up normal request must still succeed cleanly through the same bridge
            activeWorkerLatch.set(secondWorkerDoneLatch)
            val followUpResp = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/profile/sync HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue(
                "second worker must finish cleanly",
                secondWorkerDoneLatch.await(5, TimeUnit.SECONDS),
            )
            assertTrue("expected HTTP 200 follow-up response, got: $followUpResp", followUpResp.contains("200 OK"))
            assertTrue("expected healthy JSON payload, got: $followUpResp", followUpResp.contains("\"healthy\":true"))
            assertEquals("follow-up LAN success must not invoke 5G", 0, fake5g.dispatchRpcCalls.get())
            assertNull("worker thread must stay free of uncaught exceptions", uncaught.get())
        } finally {
            clientClosedLatch.countDown()
            bridge.stop()
            try {
                upstreamServer.close()
            } catch (_: Exception) {
            }
            upstreamThread.join(3000)
            shutdownOkHttpClient(okHttpClient)
        }
    }

    @Test
    fun lanConnectFailureBeforeUpstreamResponseStillFailsOverTo5g() {
        val uncaught = AtomicReference<Throwable?>(null)
        val workerDoneLatch = CountDownLatch(1)

        // Bind and immediately close an ephemeral port so LAN dial fails with ConnectException
        val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }

        val fake5g = FakeProxy5gTransport(
            initialConnected = true,
            onDispatchRpc = { method, path, _, _, _ ->
                RpcHttpResponse(200, """{"ok":true,"via":"5g_failover","method":"$method","path":"$path"}""")
            },
        )
        val okHttpClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { RelayEndpoint(url = "http://127.0.0.1:$closedPort", mode = "http") },
            tokenProvider = { "demo-tok" },
            clientProvider = { okHttpClient },
            rpcTransportProvider = { fake5g },
        )
        bridge.onWorkerUncaughtForTest = { e -> uncaught.compareAndSet(null, e) }
        bridge.onWorkerFinishedForTest = { workerDoneLatch.countDown() }

        try {
            val port = bridge.start()
            val body = """{"content":"failover-probe"}""".toByteArray(Charsets.UTF_8)
            val respText = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "POST /api/v1/messages HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Content-Length: ${body.size}\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.write(body)
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("worker must finish within timeout", workerDoneLatch.await(5, TimeUnit.SECONDS))
            assertTrue("expected 200 OK from 5G failover, got: $respText", respText.contains("200 OK"))
            assertTrue("expected 5G failover payload, got: $respText", respText.contains("\"via\":\"5g_failover\""))
            assertEquals("true LAN connect failure must failover once to 5G", 1, fake5g.dispatchRpcCalls.get())
            assertNull("worker must not throw uncaught exception", uncaught.get())
        } finally {
            bridge.stop()
            shutdownOkHttpClient(okHttpClient)
        }
    }

    @Test
    fun clientDisconnectDuring5gFileDownloadReturnsSilentlyWithout502Log() {
        val uncaught = AtomicReference<Throwable?>(null)
        val downloadReadyLatch = CountDownLatch(1)
        val clientClosedLatch = CountDownLatch(1)
        val firstWorkerDoneLatch = CountDownLatch(1)
        val secondWorkerDoneLatch = CountDownLatch(1)
        val activeWorkerLatch = AtomicReference(firstWorkerDoneLatch)
        val fileId = "f_rst_silent_dl_01"
        val downloadSeq = AtomicInteger(0)

        val fake5g = FakeProxy5gTransport(
            initialConnected = true,
            onDownloadFile = { id, _, _ ->
                if (downloadSeq.incrementAndGet() == 1) {
                    downloadReadyLatch.countDown()
                    clientClosedLatch.await(5, TimeUnit.SECONDS)
                    val bigPayload = ByteArray(512 * 1024) { 0x5A.toByte() }
                    DownloadedFileResult(
                        status = 200,
                        contentType = "application/octet-stream",
                        fileName = "$id.bin",
                        contentLength = bigPayload.size.toLong(),
                        inlineBytes = bigPayload,
                    )
                } else {
                    val okPayload = "healthy-download".toByteArray(Charsets.UTF_8)
                    DownloadedFileResult(
                        status = 200,
                        contentType = "text/plain; charset=utf-8",
                        fileName = "$id.txt",
                        contentLength = okPayload.size.toLong(),
                        inlineBytes = okPayload,
                    )
                }
            },
        )

        val bridge = LocalHttpProxyBridge(
            endpointProvider = { null },
            tokenProvider = { "demo-tok" },
            clientProvider = { buildTestOkHttpClient() },
            rpcTransportProvider = { fake5g },
        )
        bridge.onWorkerUncaughtForTest = { e -> uncaught.compareAndSet(null, e) }
        bridge.onWorkerFinishedForTest = { activeWorkerLatch.get().countDown() }

        try {
            val port = bridge.start()

            Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/files/$fileId HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                assertTrue(
                    "5G download stub must be reached before client RST",
                    downloadReadyLatch.await(5, TimeUnit.SECONDS),
                )
                sock.setSoLinger(true, 0)
                sock.close()
            }
            clientClosedLatch.countDown()

            assertTrue(
                "5G download worker must finish cleanly on client RST",
                firstWorkerDoneLatch.await(5, TimeUnit.SECONDS),
            )
            assertEquals("5G download should execute once for first request", 1, fake5g.downloadCalls.get())
            assertNull("worker must not throw uncaught exception", uncaught.get())

            val reportJson = CatLinkDiagLogger.buildReportJson(
                reason = "unit_test",
                versionName = "0.5.0",
                versionCode = 21,
                sdkInt = 35,
                model = "jvm",
                deviceId = "test_dev",
            )
            val logs = JSONObject(reportJson).optString("logs", "")
            assertFalse(
                "client disconnect during 5G download must not log a 502 error, got: $logs",
                logs.contains("5G file download failed (502) GET /api/v1/files/$fileId"),
            )

            // Subsequent download on the same bridge must succeed normally
            activeWorkerLatch.set(secondWorkerDoneLatch)
            val secondResp = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/files/$fileId HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("second worker must finish cleanly", secondWorkerDoneLatch.await(5, TimeUnit.SECONDS))
            assertTrue("expected 200 OK follow-up download, got: $secondResp", secondResp.contains("200 OK"))
            assertTrue("expected download payload, got: $secondResp", secondResp.contains("healthy-download"))
            assertNull("worker must stay free of uncaught exceptions", uncaught.get())
        } finally {
            clientClosedLatch.countDown()
            bridge.stop()
        }
    }

    @Test
    fun clientDisconnectDuringWriteDoesNotCrashWorkerAndSubsequentRequestsSucceed() {
        val uncaught = AtomicReference<Throwable?>(null)
        val firstWorkerDoneLatch = CountDownLatch(1)
        val secondWorkerDoneLatch = CountDownLatch(1)
        val activeWorkerLatch = AtomicReference(firstWorkerDoneLatch)

        val bridge = LocalHttpProxyBridge(
            endpointProvider = { null },
            tokenProvider = { "demo-tok" },
            clientProvider = { buildTestOkHttpClient() },
            rpcFallbackProvider = { null },
        )
        bridge.onWorkerUncaughtForTest = { e -> uncaught.compareAndSet(null, e) }
        bridge.onWorkerFinishedForTest = { activeWorkerLatch.get().countDown() }

        try {
            val port = bridge.start()
            assertTrue("proxy must bind an ephemeral loopback port", port > 0)

            // 1. Send a request and immediately RST-close socket to trigger Broken pipe / Connection reset
            Socket("127.0.0.1", port).use { sock ->
                sock.setSoLinger(true, 0)
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/profile/sync HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.close()
            }
            assertTrue(
                "first worker must terminate cleanly after client RST",
                firstWorkerDoneLatch.await(5, TimeUnit.SECONDS),
            )

            // 2. Follow-up request must still receive a clean HTTP 503 JSON response with zero uncaught crash
            activeWorkerLatch.set(secondWorkerDoneLatch)
            val respText = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 3000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/profile/sync HTTP/1.1\r\n" +
                            "Host: 127.0.0.1\r\n" +
                            "Authorization: Bearer demo-tok\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue(
                "second worker must finish cleanly",
                secondWorkerDoneLatch.await(5, TimeUnit.SECONDS),
            )
            assertTrue("expected HTTP 503 response, got: $respText", respText.contains("503 Service Unavailable"))
            assertNull("worker thread must never throw uncaught IOException", uncaught.get())
        } finally {
            bridge.stop()
        }
    }

    @Test
    fun expectedClientDisconnectDetectsCauseChainKeywordsCycleAndDepthLimit() {
        val expectedKeywords = listOf(
            "Broken pipe",
            "Connection reset by peer",
            "Socket closed",
            "Unexpected EOF while streaming",
            "Connection aborted",
            "sendto failed: ECONNABORTED",
            "write failed: EPIPE",
            "recvfrom failed: ECONNRESET",
            "Software caused connection abort",
        )
        for (kw in expectedKeywords) {
            assertTrue(
                "direct message '$kw' must be recognized as expected client disconnect",
                LocalHttpProxyBridge.isExpectedClientDisconnect(IOException(kw)),
            )
            assertTrue(
                "nested cause '$kw' must be recognized as expected client disconnect",
                LocalHttpProxyBridge.isExpectedClientDisconnect(RuntimeException("outer", IOException(kw))),
            )
        }

        // EOFException without message (direct and nested)
        assertTrue(LocalHttpProxyBridge.isExpectedClientDisconnect(EOFException()))
        assertTrue(LocalHttpProxyBridge.isExpectedClientDisconnect(IOException("wrapped", EOFException())))

        // Depth boundary: 8th level (index 7) detected; 9th level stops safely and returns false
        assertTrue(LocalHttpProxyBridge.isExpectedClientDisconnect(wrapCause(8, IOException("Broken pipe"))))
        assertFalse(LocalHttpProxyBridge.isExpectedClientDisconnect(wrapCause(9, IOException("Broken pipe"))))

        // Cycle protection: self-referential and 2-node cause cycles must terminate and return false
        val selfCycle = object : IOException("self-cycle-outer") {
            override val cause: Throwable?
                get() = this
        }
        assertFalse(LocalHttpProxyBridge.isExpectedClientDisconnect(selfCycle))

        val nodeARef = AtomicReference<Throwable?>(null)
        val nodeB = object : IOException("cycle-b") {
            override val cause: Throwable?
                get() = nodeARef.get()
        }
        val nodeA = object : IOException("cycle-a") {
            override val cause: Throwable?
                get() = nodeB
        }
        nodeARef.set(nodeA)
        assertFalse(LocalHttpProxyBridge.isExpectedClientDisconnect(nodeA))

        // Real upstream transport failures must NOT be misclassified as client disconnect
        assertFalse(LocalHttpProxyBridge.isExpectedClientDisconnect(ConnectException("Connection refused")))
        assertFalse(LocalHttpProxyBridge.isExpectedClientDisconnect(SocketTimeoutException("connect timed out")))
    }

    @Test
    fun cloudRpcRouteWaitsBrieflyForMidHandshakeInsteadOfImmediate503() {
        val fake5g = FakeProxy5gTransport(initialConnected = false)
        val cloudEndpoint = RelayEndpoint(
            url = "tcp://198.51.100.10:443",
            label = "cloud-node",
            mode = "cloud_rpc",
        )
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { cloudEndpoint },
            tokenProvider = { "test-tok" },
            clientProvider = { buildTestOkHttpClient() },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        val activator = Thread {
            Thread.sleep(160L)
            fake5g.connected.set(true)
        }.apply { start() }
        try {
            val respText = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/status HTTP/1.1\r\n" +
                            "Host: 127.0.0.1:$port\r\n" +
                            "Authorization: Bearer test-tok\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("expected HTTP 200 after brief handshake wait, got: $respText", respText.contains("200 OK"))
            assertEquals(1, fake5g.dispatchRpcCalls.get())
        } finally {
            activator.join(2000L)
            bridge.stop()
        }
    }

    @Test
    fun lanFailureReEvaluatesLive5gConnectedMidFlightAndFailoversCleanly() {
        val fake5g = FakeProxy5gTransport(initialConnected = false)
        // Reserve and immediately close a local port so LAN connect fails fast with Connection refused
        val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val lanEndpoint = RelayEndpoint(
            url = "http://127.0.0.1:$closedPort",
            label = "home-lan",
            mode = "lan_http",
        )
        val okClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { lanEndpoint },
            tokenProvider = { "test-tok" },
            clientProvider = { okClient },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        val activator = Thread {
            Thread.sleep(120L)
            fake5g.connected.set(true)
        }.apply { start() }
        try {
            val respText = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/directory HTTP/1.1\r\n" +
                            "Host: 127.0.0.1:$port\r\n" +
                            "Authorization: Bearer test-tok\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("expected HTTP 200 via mid-flight 5G failover, got: $respText", respText.contains("200 OK"))
            assertEquals(1, fake5g.dispatchRpcCalls.get())
        } finally {
            activator.join(2000L)
            bridge.stop()
            shutdownOkHttpClient(okClient)
        }
    }

    @Test
    fun nonIdempotentPostAfterUpstreamWriteDoesNotReplayTo5g() {
        val fake5g = FakeProxy5gTransport(initialConnected = true)
        val receivedPostLatch = CountDownLatch(1)
        val droppingUpstream = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val upstreamThread = Thread {
            try {
                droppingUpstream.accept().use { s ->
                    val buf = ByteArray(1024)
                    val n = s.getInputStream().read(buf)
                    if (n > 0) receivedPostLatch.countDown()
                    // Abruptly close socket after receiving POST body without writing HTTP response headers
                }
            } catch (_: Exception) {
            }
        }.apply {
            isDaemon = true
            start()
        }
        val lanEndpoint = RelayEndpoint(
            url = "http://127.0.0.1:${droppingUpstream.localPort}",
            label = "home-lan",
            mode = "lan_http",
        )
        val okClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { lanEndpoint },
            tokenProvider = { "test-tok" },
            clientProvider = { okClient },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        try {
            val payload = """{"text":"do-not-duplicate"}"""
            val payloadBytes = payload.toByteArray(Charsets.UTF_8)
            val respText = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "POST /api/v1/messages HTTP/1.1\r\n" +
                            "Host: 127.0.0.1:$port\r\n" +
                            "Authorization: Bearer test-tok\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Content-Length: ${payloadBytes.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.write(payloadBytes)
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("upstream must have received the POST bytes", receivedPostLatch.await(3, TimeUnit.SECONDS))
            assertTrue("expected HTTP 502 instead of silent drop or duplicate replay, got: $respText", respText.contains("502 Bad Gateway"))
            assertEquals("non-idempotent POST must NOT replay to 5G after bytes reached LAN upstream", 0, fake5g.dispatchRpcCalls.get())
        } finally {
            bridge.stop()
            try { droppingUpstream.close() } catch (_: Exception) {}
            upstreamThread.join(2000L)
            shutdownOkHttpClient(okClient)
        }
    }

    @Test
    fun staleKeepAlivePooledConnectionRetriesPostCleanlyOnFreshSocket() {
        val fake5g = FakeProxy5gTransport(initialConnected = false)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptCount = AtomicInteger(0)
        val serverThread = Thread {
            try {
                // Socket 1: answer initial GET with Connection: keep-alive, then silently close (simulating Node 5s idle FIN)
                server.accept().use { s1 ->
                    acceptCount.incrementAndGet()
                    s1.soTimeout = 3000
                    val reader = s1.getInputStream()
                    val buf = ByteArray(2048)
                    reader.read(buf)
                    val resp1 = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: keep-alive\r\n\r\n{\"ok\":true}"
                    s1.getOutputStream().write(resp1.toByteArray(Charsets.ISO_8859_1))
                    s1.getOutputStream().flush()
                    Thread.sleep(60L)
                    // Close s1 while OkHttp still holds it idle in ConnectionPool
                }
                // Socket 2: accept the automatic fresh-socket retry for the POST and return 200 OK
                server.accept().use { s2 ->
                    acceptCount.incrementAndGet()
                    s2.soTimeout = 3000
                    val buf = ByteArray(4096)
                    s2.getInputStream().read(buf)
                    val resp2 = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{\"sent\":\"fresh\"}"
                    s2.getOutputStream().write(resp2.toByteArray(Charsets.ISO_8859_1))
                    s2.getOutputStream().flush()
                }
            } catch (_: Exception) {
            }
        }.apply {
            isDaemon = true
            start()
        }
        val lanEndpoint = RelayEndpoint(
            url = "http://127.0.0.1:${server.localPort}",
            label = "home-lan",
            mode = "lan_http",
        )
        val okClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { lanEndpoint },
            tokenProvider = { "test-tok" },
            clientProvider = { okClient },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        try {
            // 1. Prime OkHttp's Keep-Alive pool with a GET
            val getResp = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "GET /api/v1/status HTTP/1.1\r\n" +
                            "Host: 127.0.0.1:$port\r\n" +
                            "Authorization: Bearer test-tok\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("initial GET must succeed, got: $getResp", getResp.contains("200 OK"))

            // Wait for server thread to close Socket 1 (leaving it half-closed in OkHttp's pool)
            Thread.sleep(140L)

            // 2. Fire POST /api/v1/messages: must detect stale pooled socket EOF and seamlessly succeed on Socket 2
            val payload = """{"text":"hello after idle"}"""
            val payloadBytes = payload.toByteArray(Charsets.UTF_8)
            val postResp = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(
                    (
                        "POST /api/v1/messages HTTP/1.1\r\n" +
                            "Host: 127.0.0.1:$port\r\n" +
                            "Authorization: Bearer test-tok\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Content-Length: ${payloadBytes.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        ).toByteArray(Charsets.ISO_8859_1)
                )
                out.write(payloadBytes)
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            assertTrue("POST must recover transparently on fresh socket, got: $postResp", postResp.contains("200 OK") && postResp.contains("\"fresh\""))
            assertEquals("server must have seen both the stale socket and the fresh retry socket", 2, acceptCount.get())
            assertEquals("must not fall back to 5G when fresh LAN retry succeeded", 0, fake5g.dispatchRpcCalls.get())
        } finally {
            bridge.stop()
            try { server.close() } catch (_: Exception) {}
            serverThread.join(2000L)
            shutdownOkHttpClient(okClient)
        }
    }

    @Test
    fun rejectsForgedWebViewOriginWithoutValidBearerTokenOnLogicalArrayRoutes() {
        val fake5g = FakeProxy5gTransport(initialConnected = true)
        val okClient = buildTestOkHttpClient()
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { null },
            tokenProvider = { "strong-local-secret-token" },
            clientProvider = { okClient },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        try {
            val sensitivePaths = listOf(
                "/api/v1/array/status",
                "/api/v1/admin/domain/overview",
            )
            for (path in sensitivePaths) {
                // 1. Missing Authorization header with forged WebView Origin MUST fail 401
                val missingAuthResp = Socket("127.0.0.1", port).use { sock ->
                    sock.soTimeout = 5000
                    val out = sock.getOutputStream()
                    out.write(
                        (
                            "GET $path HTTP/1.1\r\n" +
                                "Host: 127.0.0.1:$port\r\n" +
                                "Origin: https://appassets.androidplatform.net\r\n" +
                                "Connection: close\r\n\r\n"
                            ).toByteArray(Charsets.ISO_8859_1)
                    )
                    out.flush()
                    sock.getInputStream().readBytes().toString(Charsets.UTF_8)
                }
                assertTrue("missing Bearer token must return 401 on $path, got: $missingAuthResp", missingAuthResp.startsWith("HTTP/1.1 401"))

                // 2. Wrong Bearer token with forged WebView Origin MUST fail 401
                val wrongAuthResp = Socket("127.0.0.1", port).use { sock ->
                    sock.soTimeout = 5000
                    val out = sock.getOutputStream()
                    out.write(
                        (
                            "GET $path HTTP/1.1\r\n" +
                                "Host: 127.0.0.1:$port\r\n" +
                                "Origin: https://appassets.androidplatform.net\r\n" +
                                "Authorization: Bearer wrong-token\r\n" +
                                "Connection: close\r\n\r\n"
                            ).toByteArray(Charsets.ISO_8859_1)
                    )
                    out.flush()
                    sock.getInputStream().readBytes().toString(Charsets.UTF_8)
                }
                assertTrue("wrong Bearer token must return 401 on $path, got: $wrongAuthResp", wrongAuthResp.startsWith("HTTP/1.1 401"))
            }
            assertEquals("unauthenticated requests must never reach 5G transport", 0, fake5g.dispatchRpcCalls.get())
        } finally {
            bridge.stop()
            shutdownOkHttpClient(okClient)
        }
    }

    @Test
    fun servesPersistentCachedFilesOfflineWithRangeAndAuthGuards() {
        val fake5g = FakeProxy5gTransport(
            initialConnected = false,
            onDownloadFile = { fileId, _, _ ->
                DownloadedFileResult(
                    status = 200,
                    contentType = "audio/mpeg",
                    fileName = "$fileId.mp3",
                    contentLength = 12L,
                    inlineBytes = "UPSTREAM_5G!".toByteArray(Charsets.UTF_8),
                )
            },
        )
        val okClient = buildTestOkHttpClient()
        val tempDir = File(System.getProperty("java.io.tmpdir") ?: ".", "catlink_proxy_cache_test_${System.nanoTime()}").apply {
            mkdirs()
        }
        val cachedAudio = File(tempDir, "demo_track.mp3").apply {
            writeBytes("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".toByteArray(Charsets.US_ASCII))
        }
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { null },
            tokenProvider = { "cached-secret-token" },
            clientProvider = { okClient },
            rpcTransportProvider = { fake5g },
            hasConfigured5gProvider = { false },
            persistentCachedFileResolver = { canonicalPath ->
                if (canonicalPath == "/api/v1/files/f_cached_audio_01") cachedAudio else null
            },
        )
        val port = bridge.start()
        try {
            fun rawHttp(requestText: String): String = Socket("127.0.0.1", port).use { sock ->
                sock.soTimeout = 5000
                val out = sock.getOutputStream()
                out.write(requestText.toByteArray(Charsets.ISO_8859_1))
                out.flush()
                sock.getInputStream().readBytes().toString(Charsets.UTF_8)
            }

            // 1. Unauthenticated caller must still get 401 BEFORE local cache lookup
            val unauth = rawHttp(
                "GET /api/v1/files/f_cached_audio_01 HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("unauthenticated request must return 401, got: $unauth", unauth.startsWith("HTTP/1.1 401"))

            // 2. Full GET while completely offline (no LAN, no 5G) serves 200 from disk cache in 0ms
            val fullResp = rawHttp(
                "GET /api/v1/files/f_cached_audio_01?token=cached-secret-token&source_machine=development HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("expected 200 OK from local cache, got: $fullResp", fullResp.startsWith("HTTP/1.1 200 OK"))
            assertTrue("expected X-CatLink-Cache: hit, got: $fullResp", fullResp.contains("X-CatLink-Cache: hit"))
            assertTrue("expected audio/mpeg content-type, got: $fullResp", fullResp.contains("Content-Type: audio/mpeg"))
            assertTrue("expected full cached body, got: $fullResp", fullResp.endsWith("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"))

            // 3. HTTP Range scrubbing (used by Chromium <audio>) serves exact 206 Partial Content slice
            val rangeResp = rawHttp(
                "GET /api/v1/files/f_cached_audio_01?token=cached-secret-token HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Range: bytes=10-15\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("expected 206 Partial Content, got: $rangeResp", rangeResp.startsWith("HTTP/1.1 206 Partial Content"))
            assertTrue("expected Content-Range bytes 10-15/36, got: $rangeResp", rangeResp.contains("Content-Range: bytes 10-15/36"))
            assertTrue("expected exact slice ABCDEF, got: $rangeResp", rangeResp.endsWith("ABCDEF"))

            // 4. Out-of-bounds Range returns 416 Range Not Satisfiable
            val badRange = rawHttp(
                "GET /api/v1/files/f_cached_audio_01?token=cached-secret-token HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Range: bytes=500-600\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("expected 416 Range Not Satisfiable, got: $badRange", badRange.startsWith("HTTP/1.1 416"))

            // 5. HEAD returns headers with zero body bytes
            val headResp = rawHttp(
                "HEAD /api/v1/files/f_cached_audio_01?token=cached-secret-token HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("expected 200 OK on HEAD, got: $headResp", headResp.startsWith("HTTP/1.1 200 OK"))
            assertTrue("HEAD must end immediately after headers", headResp.endsWith("\r\n\r\n"))

            // 6. ?variant=thumb must NEVER hit original file cache
            val thumbResp = rawHttp(
                "GET /api/v1/files/f_cached_audio_01?token=cached-secret-token&variant=thumb HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("thumb request must bypass original file cache (503 when offline), got: $thumbResp", thumbResp.startsWith("HTTP/1.1 503"))

            // 7. X-CatLink-Bypass-Cache: 1 skips local disk cache and hits upstream 5G when connected
            fake5g.connected.set(true)
            val bypassResp = rawHttp(
                "GET /api/v1/files/f_cached_audio_01?token=cached-secret-token HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "X-CatLink-Bypass-Cache: 1\r\n" +
                    "Connection: close\r\n\r\n"
            )
            assertTrue("bypass header must hit 5G upstream, got: $bypassResp", bypassResp.endsWith("UPSTREAM_5G!"))
            assertEquals("upstream 5G download should have been called exactly once", 1, fake5g.downloadCalls.get())
        } finally {
            bridge.stop()
            shutdownOkHttpClient(okClient)
            tempDir.deleteRecursively()
        }
    }
}

