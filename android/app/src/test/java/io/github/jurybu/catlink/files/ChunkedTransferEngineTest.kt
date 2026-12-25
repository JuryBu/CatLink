package io.github.jurybu.catlink.files

import io.github.jurybu.catlink.DownloadedFileResult
import io.github.jurybu.catlink.LocalHttpProxyBridge
import io.github.jurybu.catlink.Proxy5gTransport
import io.github.jurybu.catlink.RelayEndpoint
import io.github.jurybu.catlink.RpcHttpResponse
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale
import java.util.Random
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ChunkedTransferEngineTest {

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) sb.append(String.format(Locale.ROOT, "%02x", b))
        return sb.toString()
    }

    private fun createRandomFile(dir: File, name: String, sizeBytes: Int, seed: Long = 20261225L): Pair<File, ByteArray> {
        val data = ByteArray(sizeBytes)
        Random(seed).nextBytes(data)
        val f = File(dir, name)
        FileOutputStream(f).use { it.write(data) }
        return f to data
    }

    private class MockChunkedLanServer(
        private val preSeededParts: Set<Int> = emptySet(),
        private val failOncePartIndex: Int? = null,
        private val fail409OncePartIndex: Int? = null,
        private val return404OnInit: Boolean = false,
        private val failLanOnPartIndex: Int? = null,
        private val partDelayMs: Long = 0L,
    ) : AutoCloseable {
        val serverSocket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        val port: Int = serverSocket.localPort
        val partsReceived = ConcurrentHashMap<Int, ByteArray>()
        val deletedUploadIds = CopyOnWriteArrayList<String>()
        val initCalls = AtomicInteger(0)
        val partCalls = AtomicInteger(0)
        val completeCalls = AtomicInteger(0)
        private val failedOnce = AtomicBoolean(false)
        private val failed409Once = AtomicBoolean(false)
        private val running = AtomicBoolean(true)
        private val executor = Executors.newCachedThreadPool()
        private var totalBytesDeclared: Long = 0L
        private var partSizeDeclared: Long = 0L
        private var totalPartsDeclared: Int = 0
        private var fileNameDeclared: String = "video.mp4"

        init {
            executor.submit(Runnable {
                while (running.get()) {
                    val sock = try {
                        serverSocket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    executor.submit(Runnable {
                        sock.use { s ->
                            val input = BufferedInputStream(s.getInputStream(), 65_536)
                            val output = s.getOutputStream()
                            val head = readHeaderBlock(input) ?: return@use
                            val headLines = String(head, Charsets.ISO_8859_1).split("\r\n")
                            if (headLines.isEmpty()) return@use
                            val reqLine = headLines[0].split(" ")
                            val method = reqLine[0]
                            val path = reqLine[1].substringBefore('?')
                            val headers = LinkedHashMap<String, String>()
                            for (i in 1 until headLines.size) {
                                val idx = headLines[i].indexOf(':')
                                if (idx > 0) {
                                    headers[headLines[i].substring(0, idx).trim().lowercase(Locale.ROOT)] =
                                        headLines[i].substring(idx + 1).trim()
                                }
                            }
                            val cl = headers["content-length"]?.toIntOrNull() ?: 0
                            val body = ByteArray(cl)
                            var readOff = 0
                            while (readOff < cl) {
                                val n = input.read(body, readOff, cl - readOff)
                                if (n < 0) break
                                readOff += n
                            }

                            if (method == "POST" && path == "/api/v1/files/uploads/init") {
                                initCalls.incrementAndGet()
                                if (return404OnInit) {
                                    writeResp(output, 404, """{"ok":false,"error_code":"NOT_FOUND"}""")
                                    return@use
                                }
                                val reqJson = JSONObject(String(body, Charsets.UTF_8))
                                totalBytesDeclared = reqJson.getLong("total_bytes")
                                partSizeDeclared = reqJson.getLong("part_size")
                                totalPartsDeclared = reqJson.getInt("total_parts")
                                fileNameDeclared = reqJson.optString("filename", "video.mp4")
                                val receivedArr = JSONArray()
                                for (p in preSeededParts.sorted()) receivedArr.put(p)
                                val resp = JSONObject()
                                    .put("ok", true)
                                    .put(
                                        "data",
                                        JSONObject()
                                            .put("upload_id", "up_test_session_001")
                                            .put("part_size", partSizeDeclared)
                                            .put("total_parts", totalPartsDeclared)
                                            .put("received_parts", receivedArr)
                                            .put("handled_machine", "development")
                                    )
                                writeResp(output, 200, resp.toString())
                                return@use
                            }

                            val partMatch = Regex("^/api/v1/files/uploads/([^/]+)/parts/(\\d+)$").matchEntire(path)
                            if (method == "PUT" && partMatch != null) {
                                val partIdx = partMatch.groupValues[2].toInt()
                                partCalls.incrementAndGet()
                                if (partDelayMs > 0L) {
                                    try { Thread.sleep(partDelayMs) } catch (_: InterruptedException) {}
                                }
                                if (failLanOnPartIndex != null && partIdx == failLanOnPartIndex) {
                                    // Abruptly close socket to simulate LAN drop mid-transfer
                                    return@use
                                }
                                if (fail409OncePartIndex != null && partIdx == fail409OncePartIndex && failed409Once.compareAndSet(false, true)) {
                                    writeResp(output, 409, """{"ok":false,"error_code":"PART_IN_PROGRESS","error_message":"same part currently uploading"}""")
                                    return@use
                                }
                                if (failOncePartIndex != null && partIdx == failOncePartIndex && failedOnce.compareAndSet(false, true)) {
                                    writeResp(output, 503, """{"ok":false,"error_code":"TRANSIENT"}""")
                                    return@use
                                }
                                val declaredSha = headers["x-part-sha256"].orEmpty()
                                val actualSha = sha256Hex(body)
                                if (declaredSha.length == 64 && declaredSha != actualSha) {
                                    writeResp(output, 422, """{"ok":false,"error_code":"PART_SHA256_MISMATCH"}""")
                                    return@use
                                }
                                partsReceived[partIdx] = body
                                writeResp(
                                    output,
                                    200,
                                    """{"ok":true,"data":{"part_index":$partIdx,"received_count":${partsReceived.size},"total_parts":$totalPartsDeclared}}"""
                                )
                                return@use
                            }

                            if (method == "POST" && path == "/api/v1/files/uploads/up_test_session_001/complete") {
                                completeCalls.incrementAndGet()
                                val resp = JSONObject()
                                    .put("ok", true)
                                    .put(
                                        "data",
                                        JSONObject()
                                            .put("file_id", "f_chunked_ok_001")
                                            .put("name", fileNameDeclared)
                                            .put("bytes", totalBytesDeclared)
                                            .put("mime_type", "video/mp4")
                                            .put("scope", "uploads")
                                            .put("handled_machine", "development")
                                    )
                                writeResp(output, 200, resp.toString())
                                return@use
                            }

                            val delMatch = Regex("^/api/v1/files/uploads/([^/]+)$").matchEntire(path)
                            if (method == "DELETE" && delMatch != null) {
                                deletedUploadIds.add(delMatch.groupValues[1])
                                writeResp(output, 200, """{"ok":true}""")
                                return@use
                            }

                            writeResp(output, 404, """{"ok":false,"error_code":"NOT_FOUND"}""")
                        }
                    })
                }
            })
        }

        private fun readHeaderBlock(input: BufferedInputStream): ByteArray? {
            val out = ByteArrayOutputStream()
            var state = 0
            while (out.size() < 65_536) {
                val b = input.read()
                if (b < 0) return null
                out.write(b)
                state = when {
                    state == 0 && b == '\r'.code -> 1
                    state == 1 && b == '\n'.code -> 2
                    state == 2 && b == '\r'.code -> 3
                    state == 3 && b == '\n'.code -> 4
                    b == '\r'.code -> 1
                    else -> 0
                }
                if (state == 4) return out.toByteArray()
            }
            return null
        }

        private fun writeResp(output: java.io.OutputStream, status: Int, bodyJson: String) {
            val bytes = bodyJson.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status OK\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\n" +
                "X-CatLink-Handled-Machine: development\r\n" +
                "Connection: close\r\n\r\n"
            output.write(head.toByteArray(Charsets.ISO_8859_1))
            output.write(bytes)
            output.flush()
        }

        private fun sha256Hex(bytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) sb.append(String.format(Locale.ROOT, "%02x", b))
            return sb.toString()
        }

        override fun close() {
            running.set(false)
            try { serverSocket.close() } catch (_: Exception) {}
            executor.shutdownNow()
        }
    }

    @Test
    fun routeParsingAndBoundsCalculationAreExact() {
        val parsed = ChunkedTransferEngine.extractChunkPartRoute("PUT", "/api/v1/files/uploads/up_abc123/parts/12")
        assertNotNull(parsed)
        assertEquals("up_abc123", parsed!!.uploadId)
        assertEquals(12, parsed.partIndex)
        assertNull(ChunkedTransferEngine.extractChunkPartRoute("POST", "/api/v1/files/uploads/up_abc123/parts/12"))
        assertNull(ChunkedTransferEngine.extractChunkPartRoute("PUT", "/api/v1/files/uploads/../parts/1"))
        assertTrue(ChunkedTransferEngine.isValidUploadId("up_12345678"))
        assertFalse(ChunkedTransferEngine.isValidUploadId("short"))
        assertFalse(ChunkedTransferEngine.isValidUploadId("a".repeat(65)))
        assertTrue(ChunkedTransferEngine.isValidClientUploadId("cu_1:a.b-c"))
        assertFalse(ChunkedTransferEngine.isValidClientUploadId("bad/id"))
        assertFalse(ChunkedTransferEngine.isValidClientUploadId("a".repeat(129)))

        assertEquals(3, ChunkedTransferEngine.computePartCount(20L * 1024L * 1024L, 8L * 1024L * 1024L))
        val (off2, len2) = ChunkedTransferEngine.computePartBounds(20L * 1024L * 1024L, 8L * 1024L * 1024L, 2)
        assertEquals(16L * 1024L * 1024L, off2)
        assertEquals(4L * 1024L * 1024L, len2)
    }

    @Test
    fun lanParallelChunkedUploadReassemblesExactBytesWithRetryAndProgress() {
        val tmpDir = Files.createTempDirectory("catlink_chunk_lan_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(3, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).build()
        try {
            // 3.5 MiB with 1 MiB parts => 4 parallel parts, part #2 fails once with 503 and retries cleanly
            val totalSize = 3 * 1024 * 1024 + 512 * 1024
            val (file, rawBytes) = createRandomFile(tmpDir, "piano_take.mp4", totalSize)
            val events = CopyOnWriteArrayList<ChunkedTransferEngine.ProgressEvent>()

            MockChunkedLanServer(failOncePartIndex = 2).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                val res = ChunkedTransferEngine.uploadFileChunked(
                    file = file,
                    fileName = "piano_take.mp4",
                    mimeType = "video/mp4",
                    scope = "uploads",
                    clientUploadId = "cu_test_parallel_1",
                    fileSha256 = sha256Hex(rawBytes),
                    authHeader = "Bearer tok",
                    pinnedMachine = "development",
                    preferLan = true,
                    endpoint = ep,
                    lanMachineId = "development",
                    clientProvider = { okHttp },
                    rpc5gProvider = { null },
                    tempDir = tmpDir,
                    partSizeBytes = 1024L * 1024L,
                    concurrency = 3,
                    onProgress = { events.add(it) },
                )

                assertTrue(res.usedChunked)
                assertTrue(res.usedLan)
                assertEquals(200, res.response.status)
                assertEquals(1, srv.initCalls.get())
                assertEquals(1, srv.completeCalls.get())
                assertEquals(5, srv.partCalls.get()) // 4 parts + 1 retry for part #2

                val reassembled = ByteArrayOutputStream()
                for (i in 0 until 4) {
                    val chunk = srv.partsReceived[i]
                    assertNotNull("Missing part $i", chunk)
                    reassembled.write(chunk!!)
                }
                assertArrayEquals(rawBytes, reassembled.toByteArray())
                assertTrue(events.any { it.phase == "init" && it.transport == "lan" })
                assertTrue(events.any { it.phase == "done" && it.confirmedParts == 4 && it.uploadedBytes == totalSize.toLong() })
            }
        } finally {
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun chunkedUploadResumesSkippingPreReceivedParts() {
        val tmpDir = Files.createTempDirectory("catlink_chunk_resume_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(3, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).build()
        try {
            val totalSize = 3 * 1024 * 1024 + 256 * 1024
            val (file, _) = createRandomFile(tmpDir, "resume.mp4", totalSize)

            MockChunkedLanServer(preSeededParts = setOf(0, 2)).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                val res = ChunkedTransferEngine.uploadFileChunked(
                    file = file,
                    fileName = "resume.mp4",
                    mimeType = "video/mp4",
                    scope = "transfer",
                    clientUploadId = "cu_resume_1",
                    fileSha256 = null,
                    authHeader = "Bearer tok",
                    pinnedMachine = "development",
                    preferLan = true,
                    endpoint = ep,
                    lanMachineId = "development",
                    clientProvider = { okHttp },
                    rpc5gProvider = { null },
                    tempDir = tmpDir,
                    partSizeBytes = 1024L * 1024L,
                    concurrency = 3,
                )

                assertEquals(200, res.response.status)
                assertEquals(2, srv.partCalls.get()) // Only parts 1 and 3 uploaded!
                assertFalse(srv.partsReceived.containsKey(0))
                assertTrue(srv.partsReceived.containsKey(1))
                assertFalse(srv.partsReceived.containsKey(2))
                assertTrue(srv.partsReceived.containsKey(3))
            }
        } finally {
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun lanMidFlightDropSeamlesslyFailsOverTo5gPartImport() {
        val tmpDir = Files.createTempDirectory("catlink_chunk_failover_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(2, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()
        try {
            val totalSize = 2 * 1024 * 1024 + 128 * 1024
            val (file, rawBytes) = createRandomFile(tmpDir, "failover.mp4", totalSize)
            val partsOver5g = ConcurrentHashMap<Int, ByteArray>()
            val completedOver5g = AtomicBoolean(false)

            val fake5g = object : Proxy5gTransport {
                override fun isConnected(): Boolean = true
                override fun dispatchRpc(method: String, path: String, query: Map<String, String>, bodyJson: String?, timeoutMs: Long): RpcHttpResponse {
                    if (method == "POST" && path.endsWith("/complete")) {
                        completedOver5g.set(true)
                        return RpcHttpResponse(
                            200,
                            """{"ok":true,"data":{"file_id":"f_5g_failover","name":"failover.mp4","bytes":$totalSize,"handled_machine":"development"}}""",
                            handledByMachine = "development",
                        )
                    }
                    return RpcHttpResponse(404, """{"ok":false}""")
                }
                override fun uploadFileOver5g(input: InputStream, contentLength: Long, fileName: String, mimeType: String, scope: String, tempDir: File): RpcHttpResponse =
                    RpcHttpResponse(500, """{"ok":false}""")
                override fun downloadFileOver5g(fileId: String, query: Map<String, String>, tempDir: File): DownloadedFileResult =
                    DownloadedFileResult(404, "application/json", "", 0L, errorBodyJson = "{}")
                override fun uploadChunkPartOver5g(
                    uploadId: String,
                    partIndex: Int,
                    input: InputStream,
                    contentLength: Long,
                    partSha256: String?,
                    tempDir: File,
                    pinnedMachineId: String?,
                ): RpcHttpResponse {
                    val bytes = input.readBytes()
                    assertEquals(contentLength.toInt(), bytes.size)
                    assertEquals(partSha256, sha256Hex(bytes))
                    partsOver5g[partIndex] = bytes
                    return RpcHttpResponse(200, """{"ok":true,"data":{"part_index":$partIndex}}""", handledByMachine = "development")
                }
            }

            // Part #1 causes abrupt LAN socket drop; engine must seamlessly finish remaining parts + complete over 5G
            MockChunkedLanServer(failLanOnPartIndex = 1).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                val res = ChunkedTransferEngine.uploadFileChunked(
                    file = file,
                    fileName = "failover.mp4",
                    mimeType = "video/mp4",
                    scope = "uploads",
                    clientUploadId = "cu_failover_1",
                    fileSha256 = sha256Hex(rawBytes),
                    authHeader = "Bearer tok",
                    pinnedMachine = "development",
                    preferLan = true,
                    endpoint = ep,
                    lanMachineId = "development",
                    clientProvider = { okHttp },
                    rpc5gProvider = { fake5g },
                    tempDir = tmpDir,
                    partSizeBytes = 1024L * 1024L,
                    concurrency = 2,
                )

                assertEquals(200, res.response.status)
                assertFalse(res.usedLan)
                assertTrue(completedOver5g.get())
                assertTrue("Part #1 must have failed over to 5G", partsOver5g.containsKey(1))

                // Merge parts received via LAN + 5G and verify byte-exact equality
                val merged = ByteArrayOutputStream()
                for (i in 0 until 3) {
                    val b = partsOver5g[i] ?: srv.partsReceived[i]
                    assertNotNull("Part $i missing across LAN+5G", b)
                    merged.write(b!!)
                }
                assertArrayEquals(rawBytes, merged.toByteArray())
            }
        } finally {
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun legacyGatewayReturnsFallbackNeededForSmallAnd413ForLarge() {
        val tmpDir = Files.createTempDirectory("catlink_chunk_legacy_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(2, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val (smallFile, _) = createRandomFile(tmpDir, "small.bin", 2 * 1024 * 1024)
            MockChunkedLanServer(return404OnInit = true).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                val res = ChunkedTransferEngine.uploadFileChunked(
                    file = smallFile,
                    fileName = "small.bin",
                    mimeType = "application/octet-stream",
                    scope = "uploads",
                    clientUploadId = "cu_leg_1",
                    fileSha256 = null,
                    authHeader = "Bearer tok",
                    pinnedMachine = null,
                    preferLan = true,
                    endpoint = ep,
                    lanMachineId = "development",
                    clientProvider = { okHttp },
                    rpc5gProvider = { null },
                    tempDir = tmpDir,
                    partSizeBytes = 1024L * 1024L,
                )
                assertTrue(res.fallbackLegacyNeeded)
                assertFalse(res.usedChunked)
            }
        } finally {
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun proxyBridgeRoutes5gPutPartAndSharedInboxDirectUploadSecurely() {
        val tmpDir = Files.createTempDirectory("catlink_proxy_chunk_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(3, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).build()
        val partUploads = AtomicInteger(0)
        val receivedPartSha = CopyOnWriteArrayList<String>()

        val fake5g = object : Proxy5gTransport {
            override fun isConnected(): Boolean = true
            override fun dispatchRpc(method: String, path: String, query: Map<String, String>, bodyJson: String?, timeoutMs: Long): RpcHttpResponse =
                RpcHttpResponse(200, """{"ok":true}""", handledByMachine = "development")
            override fun uploadFileOver5g(input: InputStream, contentLength: Long, fileName: String, mimeType: String, scope: String, tempDir: File): RpcHttpResponse {
                val data = input.readBytes()
                return RpcHttpResponse(
                    200,
                    """{"ok":true,"data":{"file_id":"f_share_direct_1","name":"$fileName","bytes":${data.size},"handled_machine":"development"}}""",
                    handledByMachine = "development",
                )
            }
            override fun downloadFileOver5g(fileId: String, query: Map<String, String>, tempDir: File): DownloadedFileResult =
                DownloadedFileResult(404, "application/json", "", 0L, errorBodyJson = "{}")
            override fun uploadChunkPartOver5g(
                uploadId: String,
                partIndex: Int,
                input: InputStream,
                contentLength: Long,
                partSha256: String?,
                tempDir: File,
                pinnedMachineId: String?,
            ): RpcHttpResponse {
                val bytes = input.readBytes()
                assertEquals("up_5g_bridge_1", uploadId)
                assertEquals(3, partIndex)
                assertEquals(contentLength.toInt(), bytes.size)
                partUploads.incrementAndGet()
                receivedPartSha.add(partSha256.orEmpty())
                return RpcHttpResponse(200, """{"ok":true,"data":{"part_index":$partIndex}}""", handledByMachine = "development")
            }
        }

        val (stagedShareFile, stagedShareBytes) = createRandomFile(tmpDir, "f_1_demo.bin", 256 * 1024)
        val bridge = LocalHttpProxyBridge(
            endpointProvider = { RelayEndpoint(url = "", mode = "cloud_rpc") },
            tokenProvider = { "secret_token_test" },
            clientProvider = { okHttp },
            tempDirProvider = { tmpDir },
            rpcTransportProvider = { fake5g },
            hasConfigured5gProvider = { true },
            sharedInboxFileResolver = { bId, fId ->
                if (bId == "batch_demo" && fId == "f_1_demo") {
                    IncomingShareManager.ResolvedStagedShareFile(
                        file = stagedShareFile,
                        fileName = "VID_demo.mp4",
                        mimeType = "video/mp4",
                        sizeBytes = stagedShareFile.length(),
                    )
                } else null
            },
            uploadProgressEmitter = {},
        )
        val port = bridge.start()
        try {
            // 1. PUT /api/v1/files/uploads/:id/parts/:idx over 5G routes through uploadChunkPartOver5g
            val sliceBytes = ByteArray(128 * 1024) { (it % 251).toByte() }
            val expectedSha = sha256Hex(sliceBytes)
            val putReq = Request.Builder()
                .url("http://127.0.0.1:$port/api/v1/files/uploads/up_5g_bridge_1/parts/3")
                .header("Authorization", "Bearer secret_token_test")
                .header("X-Part-Sha256", expectedSha)
                .header("X-CatLink-Target-Machine", "development")
                .put(sliceBytes.toRequestBody(null))
                .build()
            okHttp.newCall(putReq).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("development", resp.header("X-CatLink-Handled-Machine"))
            }
            assertEquals(1, partUploads.get())
            assertEquals(listOf(expectedSha), receivedPartSha.toList())

            // 2. POST /_local/shared-inbox/upload/<batch>/<file> rejects missing local secret with 403
            val badShareReq = Request.Builder()
                .url("http://127.0.0.1:$port/_local/shared-inbox/upload/batch_demo/f_1_demo?scope=uploads")
                .header("Authorization", "Bearer secret_token_test")
                .post(ByteArray(0).toRequestBody(null))
                .build()
            okHttp.newCall(badShareReq).execute().use { resp ->
                assertEquals(403, resp.code)
            }

            // 3. Valid POST /_local/shared-inbox/upload/<batch>/<file> uploads zero-WebView-RAM directly
            val okShareReq = Request.Builder()
                .url("http://127.0.0.1:$port/_local/shared-inbox/upload/batch_demo/f_1_demo?scope=uploads")
                .header("Authorization", "Bearer secret_token_test")
                .header("Origin", "https://appassets.androidplatform.net")
                .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                .post(ByteArray(0).toRequestBody(null))
                .build()
            okHttp.newCall(okShareReq).execute().use { resp ->
                assertEquals(200, resp.code)
                val body = JSONObject(resp.body?.string().orEmpty())
                assertTrue(body.getBoolean("ok"))
                val data = body.getJSONObject("data")
                assertEquals("f_share_direct_1", data.getString("file_id"))
                assertEquals(stagedShareBytes.size, data.getInt("bytes"))
            }

            // 4. POST /_local/shared-inbox/upload rejects untrusted Origin and traversal segments
            val badOriginReq = Request.Builder()
                .url("http://127.0.0.1:$port/_local/shared-inbox/upload/batch_demo/f_1_demo?scope=uploads")
                .header("Authorization", "Bearer secret_token_test")
                .header("Origin", "https://evil.example")
                .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                .post(ByteArray(0).toRequestBody(null))
                .build()
            okHttp.newCall(badOriginReq).execute().use { resp ->
                assertEquals(403, resp.code)
            }

            val badSegReq = Request.Builder()
                .url("http://127.0.0.1:$port/_local/shared-inbox/upload/..%2Fetc/f_1_demo?scope=uploads")
                .header("Authorization", "Bearer secret_token_test")
                .header("Origin", "https://appassets.androidplatform.net")
                .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                .post(ByteArray(0).toRequestBody(null))
                .build()
            okHttp.newCall(badSegReq).execute().use { resp ->
                assertEquals(400, resp.code)
            }

            // 5. DELETE /_local/uploads/<clientUploadId> enforces local secret + accepts valid cancel id
            val cancelNoSecret = Request.Builder()
                .url("http://127.0.0.1:$port/_local/uploads/cu_cancel_test_1")
                .header("Authorization", "Bearer secret_token_test")
                .delete()
                .build()
            okHttp.newCall(cancelNoSecret).execute().use { resp ->
                assertEquals(403, resp.code)
            }
            val cancelOk = Request.Builder()
                .url("http://127.0.0.1:$port/_local/uploads/cu_cancel_test_1")
                .header("Authorization", "Bearer secret_token_test")
                .header("Origin", "https://appassets.androidplatform.net")
                .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                .delete()
                .build()
            okHttp.newCall(cancelOk).execute().use { resp ->
                assertEquals(200, resp.code)
            }
        } finally {
            bridge.stop()
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun chunkedUploadRetries409PartInProgressAndSupportsExplicitCancel() {
        val tmpDir = Files.createTempDirectory("catlink_chunk_409_cancel_test").toFile()
        val okHttp = OkHttpClient.Builder().connectTimeout(3, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).build()
        try {
            val totalSize = 3 * 1024 * 1024 + 128 * 1024
            val (file, rawBytes) = createRandomFile(tmpDir, "retry409.mp4", totalSize)

            // 1. 409 PART_IN_PROGRESS must retry with backoff and succeed cleanly
            MockChunkedLanServer(fail409OncePartIndex = 1).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                val res = ChunkedTransferEngine.uploadFileChunked(
                    file = file,
                    fileName = "retry409.mp4",
                    mimeType = "video/mp4",
                    scope = "uploads",
                    clientUploadId = "cu_409_retry_1",
                    fileSha256 = sha256Hex(rawBytes),
                    authHeader = "Bearer tok",
                    pinnedMachine = "development",
                    preferLan = true,
                    endpoint = ep,
                    lanMachineId = "development",
                    clientProvider = { okHttp },
                    rpc5gProvider = { null },
                    tempDir = tmpDir,
                    partSizeBytes = 1024L * 1024L,
                    concurrency = 2,
                )
                assertEquals(200, res.response.status)
                assertEquals(5, srv.partCalls.get()) // 4 parts + 1 retry after 409 PART_IN_PROGRESS
            }

            // 2. Explicit cancellation stops in-flight workers and triggers DELETE /uploads/:id
            val cancelFlag = AtomicBoolean(false)
            MockChunkedLanServer(partDelayMs = 80L).use { srv ->
                val ep = RelayEndpoint(url = "http://127.0.0.1:${srv.port}", mode = "lan")
                var caughtCancel = false
                try {
                    ChunkedTransferEngine.uploadFileChunked(
                        file = file,
                        fileName = "retry409.mp4",
                        mimeType = "video/mp4",
                        scope = "uploads",
                        clientUploadId = "cu_cancel_live_1",
                        fileSha256 = null,
                        authHeader = "Bearer tok",
                        pinnedMachine = "development",
                        preferLan = true,
                        endpoint = ep,
                        lanMachineId = "development",
                        clientProvider = { okHttp },
                        rpc5gProvider = { null },
                        tempDir = tmpDir,
                        partSizeBytes = 1024L * 1024L,
                        concurrency = 1,
                        isCancelled = { cancelFlag.get() },
                        onProgress = { ev ->
                            if (ev.confirmedParts >= 1) {
                                cancelFlag.set(true)
                            }
                        },
                    )
                } catch (_: ChunkedTransferEngine.CancelledException) {
                    caughtCancel = true
                }
                assertTrue("Expected CancelledException when cancelFlag flipped", caughtCancel)
                assertTrue("Server DELETE /uploads/:id should be issued on cancel", srv.deletedUploadIds.contains("up_test_session_001"))
            }
        } finally {
            okHttp.dispatcher.executorService.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }
}
