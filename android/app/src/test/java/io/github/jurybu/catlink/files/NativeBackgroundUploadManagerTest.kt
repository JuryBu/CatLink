package io.github.jurybu.catlink.files

import io.github.jurybu.catlink.BackgroundEventBuffer
import io.github.jurybu.catlink.BackgroundEventDisposition
import io.github.jurybu.catlink.LocalHttpProxyBridge
import io.github.jurybu.catlink.Proxy5gTransport
import io.github.jurybu.catlink.RelayEndpoint
import io.github.jurybu.catlink.RpcHttpResponse
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class NativeBackgroundUploadManagerTest {

    private fun tempDir(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    private fun waitForCondition(timeoutMs: Long = 5_000L, predicate: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return true
            Thread.sleep(20L)
        }
        return predicate()
    }

    @Test
    fun deliversAttachmentAndMessageAtomicallyThenDeletesVaultAndPersistsUntilAck() {
        val root = tempDir("catlink-bg-deliver-")
        val vaultDir = File(root, "outbox")
        val stateDir = File(root, "outbox_bg")
        val vault = NativeOutboxFileVault(vaultDir)
        val payloadBytes = "hello-background-video-payload".toByteArray(Charsets.UTF_8)
        val staged = vault.stageStream(
            input = ByteArrayInputStream(payloadBytes),
            expectedBytes = payloadBytes.size.toLong(),
            fileName = "clip.mp4",
            mimeType = "video/mp4",
        )

        val events = CopyOnWriteArrayList<String>()
        val snapshots = CopyOnWriteArrayList<NativeBackgroundUploadManager.NotificationSnapshot>()
        val terminals = CopyOnWriteArrayList<NativeBackgroundUploadManager.TerminalNotice>()
        val sentPaths = CopyOnWriteArrayList<String>()
        val sentBodies = CopyOnWriteArrayList<JSONObject>()

        val transport = object : NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: NativeOutboxFileVault,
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
                onProgress: (ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): NativeBackgroundUploadManager.UploadAttachmentResult {
                onProgress(
                    ChunkedTransferEngine.ProgressEvent(
                        clientUploadId = clientUploadId,
                        fileName = fileName,
                        uploadedBytes = dataFile.length() / 2L,
                        totalBytes = dataFile.length(),
                        confirmedParts = 1,
                        totalParts = 2,
                        speedBps = 2_000_000L,
                        transport = "5g",
                        phase = "uploading",
                        outboxItemId = outboxItemId,
                        entityId = entityId,
                        fileIndex = fileIndex,
                        fileCount = fileCount,
                    )
                )
                val body = JSONObject()
                    .put("ok", true)
                    .put(
                        "data",
                        JSONObject()
                            .put("file_id", "f_bg_001")
                            .put("name", fileName)
                            .put("mime_type", mimeType)
                            .put("bytes", dataFile.length())
                            .put("handled_by_machine", "development")
                    )
                    .toString()
                return NativeBackgroundUploadManager.UploadAttachmentResult(
                    response = RpcHttpResponse(200, body, handledByMachine = "development"),
                    usedLan = false,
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
                sentPaths.add("$method $path [$pinnedMachine]")
                if (bodyJson != null) sentBodies.add(JSONObject(bodyJson))
                val msg = JSONObject()
                    .put("msg_id", "m_bg_001")
                    .put("dedupe_key", "dk_bg_001")
                    .put("target_entity", "conv:development:antigravity:test")
                    .put("body", "hi from bg")
                val resp = JSONObject()
                    .put("ok", true)
                    .put("data", JSONObject().put("message", msg).put("handled_by_machine", "development"))
                    .toString()
                return RpcHttpResponse(200, resp, handledByMachine = "development")
            }
        }

        val mgr = NativeBackgroundUploadManager(
            stateDir = stateDir,
            vaultProvider = { vault },
            transportProvider = { transport },
            emitRealtimeEvent = { events.add(it) },
            onNotificationSnapshot = { snapshots.add(it) },
            onTaskTerminal = { terminals.add(it) },
        )

        try {
            val req = JSONObject()
                .put("task_id", "task_001")
                .put("dedupe_key", "dk_bg_001")
                .put("target_entity_id", "conv:development:antigravity:test")
                .put("target_kind", "conversation")
                .put("target_title", "测试对话")
                .put("scope", "uploads")
                .put("body", "hi from bg")
                .put("meta", JSONObject().put("client_created_at_ms", 1766641234567L))
                .put(
                    "attachments",
                    JSONArray().put(
                        JSONObject()
                            .put("id", "att_1")
                            .put("role", "video")
                            .put("name", "clip.mp4")
                            .put("mime_type", "video/mp4")
                            .put("size_bytes", staged.sizeBytes)
                            .put("vault_id", staged.vaultId)
                    )
                )

            val res = mgr.dispatchTask(req.toString(), "Bearer test-token")
            assertEquals(202, res.httpStatus)
            assertTrue(res.ok)

            assertTrue(waitForCondition { terminals.isNotEmpty() })
            assertEquals("delivered", terminals.first().status)
            assertEquals(0, terminals.first().remainingActiveCount)

            // Vault file must be deleted after confirmed delivery
            assertNull(vault.resolveDataFile(staged.vaultId))

            // Final message payload verified
            assertEquals(1, sentPaths.size)
            assertEquals("POST /api/v1/messages [development]", sentPaths[0])
            val sent = sentBodies[0]
            assertEquals("human_owner", sent.optString("origin_kind"))
            assertEquals("dk_bg_001", sent.optString("dedupe_key"))
            assertEquals("f_bg_001", sent.getJSONArray("file_ids").getString(0))
            assertEquals(1766641234567L, sent.optLong("client_created_at_ms"))

            // Idempotent re-dispatch of already delivered task must NOT send again
            val reRes = mgr.dispatchTask(req.toString(), "Bearer test-token")
            assertEquals(200, reRes.httpStatus)
            assertTrue(reRes.alreadyDelivered)
            assertEquals(1, sentPaths.size)

            // List tasks shows delivered record with message until acked
            val tasksRoot = JSONObject(mgr.listTasksJson())
            val tasksArr = tasksRoot.getJSONObject("data").getJSONArray("tasks")
            assertEquals(1, tasksArr.length())
            val tObj = tasksArr.getJSONObject(0)
            assertEquals("delivered", tObj.getString("status"))
            assertEquals("m_bg_001", tObj.getJSONObject("message").getString("msg_id"))

            // Events include both upload_progress (with outbox_item_id/entity_id) and outbox_bg_task_update
            assertTrue(events.any { it.contains("\"type\":\"upload_progress\"") && it.contains("\"outbox_item_id\":\"task_001\"") })
            assertTrue(events.any { it.contains("\"type\":\"outbox_bg_task_update\"") && it.contains("\"status\":\"delivered\"") })

            // Final notification snapshot returned to activeCount=0
            assertEquals(0, snapshots.last().activeCount)

            // Ack removes terminal task
            assertTrue(mgr.ackTask("task_001"))
            val afterAck = JSONObject(mgr.listTasksJson()).getJSONObject("data").getJSONArray("tasks")
            assertEquals(0, afterAck.length())
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun rejectsExternalSocialEntitiesWith400() {
        val root = tempDir("catlink-bg-social-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { null },
            emitRealtimeEvent = {},
        )
        try {
            for (eid in listOf("dm:u1:u2", "room:abc123", "u:alice", "u_bob")) {
                val req = JSONObject()
                    .put("task_id", "task_soc_${eid.hashCode()}")
                    .put("target_entity_id", eid)
                    .put("body", "nope")
                    .toString()
                val res = mgr.dispatchTask(req, null)
                assertEquals(400, res.httpStatus)
                assertEquals("SOCIAL_ENTITY_NOT_ALLOWED", res.errorCode)
            }
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun cancelsMidUploadDeletesVaultAndPreservesNoOrphan() {
        val root = tempDir("catlink-bg-cancel-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val staged = vault.stageStream(
            input = ByteArrayInputStream(ByteArray(1024) { 7 }),
            expectedBytes = 1024L,
            fileName = "big.mp4",
            mimeType = "video/mp4",
        )
        val startedLatch = CountDownLatch(1)
        val sawCancel = AtomicBoolean(false)
        val terminals = CopyOnWriteArrayList<NativeBackgroundUploadManager.TerminalNotice>()

        val transport = object : NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: NativeOutboxFileVault,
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
                onProgress: (ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): NativeBackgroundUploadManager.UploadAttachmentResult {
                startedLatch.countDown()
                val deadline = System.currentTimeMillis() + 3_000L
                while (System.currentTimeMillis() < deadline) {
                    if (cancelFlag.get()) {
                        sawCancel.set(true)
                        throw ChunkedTransferEngine.CancelledException()
                    }
                    Thread.sleep(15L)
                }
                return NativeBackgroundUploadManager.UploadAttachmentResult(errorStatus = 500)
            }

            override fun sendJsonRequest(
                method: String,
                path: String,
                bodyJson: String?,
                authHeader: String?,
                pinnedMachine: String?,
                timeoutMs: Long,
            ): RpcHttpResponse = RpcHttpResponse(200, """{"ok":true}""")
        }

        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { transport },
            emitRealtimeEvent = {},
            onTaskTerminal = { terminals.add(it) },
        )

        try {
            val req = JSONObject()
                .put("task_id", "task_cancel_1")
                .put("target_entity_id", "owner:transfer")
                .put("target_kind", "transfer")
                .put(
                    "attachments",
                    JSONArray().put(
                        JSONObject()
                            .put("id", "a1")
                            .put("role", "video")
                            .put("name", "big.mp4")
                            .put("mime_type", "video/mp4")
                            .put("size_bytes", staged.sizeBytes)
                            .put("vault_id", staged.vaultId)
                    )
                )
            assertEquals(202, mgr.dispatchTask(req.toString(), null).httpStatus)
            assertTrue(startedLatch.await(3, TimeUnit.SECONDS))
            // Running task cannot be acked
            assertFalse(mgr.ackTask("task_cancel_1"))
            assertTrue(mgr.protectedVaultIds().contains(staged.vaultId))

            assertTrue(mgr.cancelTask("task_cancel_1"))
            assertTrue(waitForCondition { terminals.isNotEmpty() })
            assertTrue(sawCancel.get())
            assertEquals("cancelled", terminals.first().status)
            assertNull(vault.resolveDataFile(staged.vaultId))
            assertFalse(mgr.protectedVaultIds().contains(staged.vaultId))
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun preservesVaultAndUploadedCheckpointsOnFailureAndResumesWithoutReuploading() {
        val root = tempDir("catlink-bg-resume-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val f1 = vault.stageStream(ByteArrayInputStream("part1".toByteArray()), 5L, "p1.jpg", "image/jpeg")
        val f2 = vault.stageStream(ByteArrayInputStream("part2".toByteArray()), 5L, "p2.jpg", "image/jpeg")

        val uploadedVaultCalls = CopyOnWriteArrayList<String>()
        val failSecondAttempt = AtomicBoolean(true)
        val terminals = CopyOnWriteArrayList<NativeBackgroundUploadManager.TerminalNotice>()

        val transport = object : NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: NativeOutboxFileVault,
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
                onProgress: (ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): NativeBackgroundUploadManager.UploadAttachmentResult {
                uploadedVaultCalls.add(vaultId)
                if (vaultId == f2.vaultId && failSecondAttempt.get()) {
                    return NativeBackgroundUploadManager.UploadAttachmentResult(
                        errorStatus = 502,
                        errorCode = "CLOUD_5G_UPLOAD_FAILED",
                        errorMessage = "临时断网",
                    )
                }
                val fid = if (vaultId == f1.vaultId) "f_one" else "f_two"
                return NativeBackgroundUploadManager.UploadAttachmentResult(
                    response = RpcHttpResponse(
                        200,
                        """{"ok":true,"data":{"file_id":"$fid","name":"$fileName","bytes":5,"handled_by_machine":"development"}}""",
                        handledByMachine = "development",
                    )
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
                return RpcHttpResponse(
                    200,
                    """{"ok":true,"data":{"message":{"msg_id":"m_resumed"}}}""",
                    handledByMachine = "development",
                )
            }
        }

        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { transport },
            emitRealtimeEvent = {},
            onTaskTerminal = { terminals.add(it) },
        )

        try {
            val req = JSONObject()
                .put("task_id", "task_resume_1")
                .put("dedupe_key", "dk_resume_1")
                .put("target_entity_id", "owner:transfer")
                .put("target_kind", "transfer")
                .put(
                    "attachments",
                    JSONArray()
                        .put(JSONObject().put("id", "a1").put("role", "image").put("name", "p1.jpg").put("mime_type", "image/jpeg").put("size_bytes", 5).put("vault_id", f1.vaultId))
                        .put(JSONObject().put("id", "a2").put("role", "image").put("name", "p2.jpg").put("mime_type", "image/jpeg").put("size_bytes", 5).put("vault_id", f2.vaultId))
                )
                .toString()

            assertEquals(202, mgr.dispatchTask(req, null).httpStatus)
            assertTrue(waitForCondition { terminals.size >= 1 })
            assertEquals("failed", terminals[0].status)
            // Both vault files MUST survive transient failure
            assertNotNull(vault.resolveDataFile(f1.vaultId))
            assertNotNull(vault.resolveDataFile(f2.vaultId))
            assertTrue(mgr.protectedVaultIds().containsAll(listOf(f1.vaultId, f2.vaultId)))

            // Retry: f1 must NOT be re-uploaded because checkpoint was persisted
            failSecondAttempt.set(false)
            assertEquals(202, mgr.dispatchTask(req, null).httpStatus)
            assertTrue(waitForCondition { terminals.size >= 2 })
            assertEquals("delivered", terminals[1].status)
            assertEquals(listOf(f1.vaultId, f2.vaultId, f2.vaultId), uploadedVaultCalls)
            assertNull(vault.resolveDataFile(f1.vaultId))
            assertNull(vault.resolveDataFile(f2.vaultId))
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun enforcesStrictPerEntityFifoOrder() {
        val root = tempDir("catlink-bg-fifo-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val executionOrder = Collections.synchronizedList(ArrayList<String>())
        val firstStarted = CountDownLatch(1)
        val allowFirstFinish = CountDownLatch(1)
        val deliveredCount = AtomicInteger(0)

        val transport = object : NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: NativeOutboxFileVault,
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
                onProgress: (ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): NativeBackgroundUploadManager.UploadAttachmentResult {
                return NativeBackgroundUploadManager.UploadAttachmentResult(errorStatus = 500)
            }

            override fun sendJsonRequest(
                method: String,
                path: String,
                bodyJson: String?,
                authHeader: String?,
                pinnedMachine: String?,
                timeoutMs: Long,
            ): RpcHttpResponse {
                val dk = JSONObject(bodyJson ?: "{}").optString("dedupe_key")
                executionOrder.add("start:$dk")
                if (dk == "dk_1") {
                    firstStarted.countDown()
                    allowFirstFinish.await(3, TimeUnit.SECONDS)
                }
                executionOrder.add("end:$dk")
                return RpcHttpResponse(200, """{"ok":true,"data":{"message":{"msg_id":"m_$dk"}}}""")
            }
        }

        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { transport },
            emitRealtimeEvent = {},
            onTaskTerminal = { if (it.status == "delivered") deliveredCount.incrementAndGet() },
        )

        try {
            val req1 = JSONObject()
                .put("task_id", "fifo_1")
                .put("dedupe_key", "dk_1")
                .put("target_entity_id", "owner:transfer")
                .put("body", "msg 1")
                .toString()
            val req2 = JSONObject()
                .put("task_id", "fifo_2")
                .put("dedupe_key", "dk_2")
                .put("target_entity_id", "owner:transfer")
                .put("body", "msg 2")
                .toString()

            assertEquals(202, mgr.dispatchTask(req1, null).httpStatus)
            assertTrue(firstStarted.await(3, TimeUnit.SECONDS))
            assertEquals(202, mgr.dispatchTask(req2, null).httpStatus)
            Thread.sleep(100L)
            // Task 2 must NOT start before Task 1 completes on the same entity
            assertEquals(listOf("start:dk_1"), executionOrder)

            allowFirstFinish.countDown()
            assertTrue(waitForCondition { deliveredCount.get() == 2 })
            assertEquals(listOf("start:dk_1", "end:dk_1", "start:dk_2", "end:dk_2"), executionOrder)
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun convertsStaleRunningTasksToProcessRestartedOnColdBoot() {
        val root = tempDir("catlink-bg-coldboot-")
        val stateDir = File(root, "outbox_bg").apply { mkdirs() }
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val staged = vault.stageStream(ByteArrayInputStream("data".toByteArray()), 4L, "keep.bin", "application/octet-stream")

        val staleState = JSONObject()
            .put("version", 1)
            .put("saved_at_ms", System.currentTimeMillis())
            .put(
                "tasks",
                JSONArray().put(
                    JSONObject()
                        .put("task_id", "crashed_task_1")
                        .put("dedupe_key", "dk_crash")
                        .put("target_entity_id", "owner:transfer")
                        .put("target_kind", "transfer")
                        .put("status", "running")
                        .put("updated_at_ms", System.currentTimeMillis())
                        .put(
                            "attachments",
                            JSONArray().put(
                                JSONObject()
                                    .put("id", "a1")
                                    .put("role", "file")
                                    .put("name", "keep.bin")
                                    .put("mime_type", "application/octet-stream")
                                    .put("size_bytes", 4L)
                                    .put("vault_id", staged.vaultId)
                            )
                        )
                )
            )
        File(stateDir, "bg_tasks_state.json").writeText(staleState.toString(), Charsets.UTF_8)

        val mgr = NativeBackgroundUploadManager(
            stateDir = stateDir,
            vaultProvider = { vault },
            transportProvider = { null },
            emitRealtimeEvent = {},
        )
        try {
            val tasks = JSONObject(mgr.listTasksJson()).getJSONObject("data").getJSONArray("tasks")
            assertEquals(1, tasks.length())
            val t = tasks.getJSONObject(0)
            assertEquals("failed", t.getString("status"))
            assertEquals("PROCESS_RESTARTED", t.getString("error_code"))
            // Vault file must remain intact and protected for resume
            assertNotNull(vault.resolveDataFile(staged.vaultId))
            assertTrue(mgr.protectedVaultIds().contains(staged.vaultId))
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun localHttpBridgeExposesFailClosedBackgroundOutboxRoutes() {
        val root = tempDir("catlink-bg-http-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val staged = vault.stageStream(ByteArrayInputStream("http-test".toByteArray()), 9L, "doc.txt", "text/plain")
        val delivered = CountDownLatch(1)

        val fake5g = object : Proxy5gTransport {
            override fun isConnected(): Boolean = true
            override fun dispatchRpc(method: String, path: String, query: Map<String, String>, bodyJson: String?, timeoutMs: Long): RpcHttpResponse {
                return RpcHttpResponse(200, """{"ok":true,"data":{"message":{"msg_id":"m_http_1"}}}""", handledByMachine = "development")
            }
            override fun uploadFileOver5g(
                input: InputStream,
                contentLength: Long,
                fileName: String,
                mimeType: String,
                scope: String,
                tempDir: File,
            ): RpcHttpResponse {
                input.readBytes()
                return RpcHttpResponse(
                    200,
                    """{"ok":true,"data":{"file_id":"f_http_1","name":"$fileName","bytes":$contentLength,"handled_by_machine":"development"}}""",
                    handledByMachine = "development",
                )
            }
            override fun downloadFileOver5g(fileId: String, query: Map<String, String>, tempDir: File) =
                throw UnsupportedOperationException()
        }

        lateinit var bridge: LocalHttpProxyBridge
        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { bridge.createBackgroundUploadTransport() },
            emitRealtimeEvent = {},
            onTaskTerminal = { if (it.status == "delivered") delivered.countDown() },
        )
        bridge = LocalHttpProxyBridge(
            endpointProvider = { RelayEndpoint(url = "tls://relay.example:443", mode = "cloud_rpc") },
            tokenProvider = { "secret-tok-123" },
            clientProvider = { OkHttpClient() },
            rpcTransportProvider = { fake5g },
            outboxVaultProvider = { vault },
            backgroundUploadManagerProvider = { mgr },
        )
        val port = bridge.start()
        val client = OkHttpClient()
        val jsonType = "application/json; charset=utf-8".toMediaType()
        try {
            val dispatchBody = JSONObject()
                .put("task_id", "http_task_1")
                .put("dedupe_key", "dk_http_1")
                .put("target_entity_id", "owner:transfer")
                .put("target_kind", "transfer")
                .put(
                    "attachments",
                    JSONArray().put(
                        JSONObject()
                            .put("id", "a1")
                            .put("role", "file")
                            .put("name", "doc.txt")
                            .put("mime_type", "text/plain")
                            .put("size_bytes", 9L)
                            .put("vault_id", staged.vaultId)
                    )
                )
                .toString()

            // 1. Missing X-CatLink-Local-Secret -> 403
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/dispatch")
                    .header("Authorization", "Bearer secret-tok-123")
                    .post(dispatchBody.toRequestBody(jsonType))
                    .build()
            ).execute().use { resp ->
                assertEquals(403, resp.code)
            }

            // 2. Wrong Bearer token -> 401
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/dispatch")
                    .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                    .header("Authorization", "Bearer wrong-token")
                    .post(dispatchBody.toRequestBody(jsonType))
                    .build()
            ).execute().use { resp ->
                assertEquals(401, resp.code)
            }

            // 3. Valid dispatch -> 202 Accepted
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/dispatch")
                    .header("Origin", "https://appassets.androidplatform.net")
                    .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                    .header("Authorization", "Bearer secret-tok-123")
                    .post(dispatchBody.toRequestBody(jsonType))
                    .build()
            ).execute().use { resp ->
                assertEquals(202, resp.code)
            }

            assertTrue(delivered.await(5, TimeUnit.SECONDS))

            // 4. GET /_local/outbox/tasks -> lists delivered task
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/tasks")
                    .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                    .header("Authorization", "Bearer secret-tok-123")
                    .get()
                    .build()
            ).execute().use { resp ->
                assertEquals(200, resp.code)
                val tasks = JSONObject(resp.body!!.string()).getJSONObject("data").getJSONArray("tasks")
                assertEquals(1, tasks.length())
                assertEquals("delivered", tasks.getJSONObject(0).getString("status"))
            }

            // 5. POST /_local/outbox/tasks/http_task_1/ack -> removes terminal task
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/tasks/http_task_1/ack")
                    .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                    .header("Authorization", "Bearer secret-tok-123")
                    .post("".toRequestBody(null))
                    .build()
            ).execute().use { resp ->
                assertEquals(200, resp.code)
                assertTrue(JSONObject(resp.body!!.string()).getBoolean("acked"))
            }
        } finally {
            bridge.stop()
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun backgroundEventBufferReplaysAndDeduplicatesOutboxBgTaskUpdate() {
        val buf = BackgroundEventBuffer()
        val ev1 = """{"type":"outbox_bg_task_update","data":{"task_id":"t1","status":"running"}}"""
        val ev2 = """{"type":"outbox_bg_task_update","data":{"task_id":"t1","status":"delivered"}}"""
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(ev1))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(ev2))
        val drained = buf.drain()
        assertEquals(1, drained.events.size)
        assertTrue(drained.events[0].contains("\"delivered\""))
        assertTrue(drained.needsDirectoryRefresh)
    }

    @Test
    fun chunked5gProgressAdvancesSmoothlyViaWireCallbackNotLocalEncryptPrefetch() {
        val root = tempDir("catlink-5g-smooth-")
        val srcFile = File(root, "big.bin")
        val sizeBytes = 17L * 1024L * 1024L
        srcFile.writeBytes(ByteArray(sizeBytes.toInt()) { (it and 0xff).toByte() })

        val observedBytes = CopyOnWriteArrayList<Long>()
        val fake5g = object : Proxy5gTransport {
            override fun isConnected(): Boolean = true
            override fun dispatchRpc(
                method: String,
                path: String,
                query: Map<String, String>,
                bodyJson: String?,
                timeoutMs: Long,
            ): RpcHttpResponse {
                return when {
                    path == "/api/v1/files/uploads/init" -> RpcHttpResponse(
                        200,
                        """{"ok":true,"data":{"upload_id":"up_smooth_12345","part_size":8388608,"total_parts":3,"received_parts":[],"handled_machine":"development"}}""",
                        handledByMachine = "development",
                    )
                    path.endsWith("/complete") -> RpcHttpResponse(
                        200,
                        """{"ok":true,"data":{"file_id":"f_smooth_1","name":"big.bin","bytes":$sizeBytes,"handled_machine":"development"}}""",
                        handledByMachine = "development",
                    )
                    else -> RpcHttpResponse(404, """{"ok":false}""")
                }
            }

            override fun uploadFileOver5g(
                input: InputStream,
                contentLength: Long,
                fileName: String,
                mimeType: String,
                scope: String,
                tempDir: File,
            ): RpcHttpResponse = RpcHttpResponse(500, "{}")

            override fun downloadFileOver5g(fileId: String, query: Map<String, String>, tempDir: File) =
                throw UnsupportedOperationException()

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
            ): RpcHttpResponse {
                // Consume local plaintext stream first (simulating CBIN encryption) -> must NOT jump progress!
                val buf = ByteArray(65536)
                while (input.read(buf) >= 0) {
                }
                // Now simulate 4 wire frames being transmitted over 5G (span > 120ms throttle window deterministically)
                val step = (contentLength * 85L / 100L) / 4L
                repeat(4) {
                    Thread.sleep(45L)
                    onWireBytesSent?.invoke(step)
                }
                return RpcHttpResponse(200, """{"ok":true,"data":{"part_index":$partIndex}}""", handledByMachine = "development")
            }
        }

        try {
            val res = ChunkedTransferEngine.uploadFileChunked(
                file = srcFile,
                fileName = "big.bin",
                mimeType = "application/octet-stream",
                scope = "uploads",
                clientUploadId = "cu_smooth_test",
                fileSha256 = null,
                authHeader = null,
                pinnedMachine = "development",
                preferLan = false,
                endpoint = null,
                lanMachineId = null,
                clientProvider = { OkHttpClient() },
                rpc5gProvider = { fake5g },
                tempDir = root,
                concurrency = 1,
                onProgress = { ev ->
                    if (ev.phase == "uploading") observedBytes.add(ev.uploadedBytes)
                },
                outboxItemId = "ob_1",
                entityId = "owner:transfer",
                fileIndex = 1,
                fileCount = 1,
            )
            assertEquals(200, res.response.status)
            // Must have intermediate wire progress strictly between 0 and part 1 size (not jumping straight to 8 MiB!)
            assertTrue(
                "Expected intermediate wire progress below 8 MiB, got $observedBytes",
                observedBytes.any { it in 1L until (8L * 1024L * 1024L) },
            )
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun ownerInboxRoutesToPOwnerAndFileIndexIsOneBased() {
        val root = tempDir("catlink-bg-inbox-")
        val vault = NativeOutboxFileVault(File(root, "outbox"))
        val staged = vault.stageStream(ByteArrayInputStream("hi".toByteArray()), 2L, "note.txt", "text/plain")
        val seenIndices = CopyOnWriteArrayList<Int>()
        val sentBodies = CopyOnWriteArrayList<JSONObject>()
        val delivered = CountDownLatch(1)

        val transport = object : NativeBackgroundUploadManager.Transport {
            override fun uploadVaultFile(
                vault: NativeOutboxFileVault,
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
                onProgress: (ChunkedTransferEngine.ProgressEvent) -> Unit,
            ): NativeBackgroundUploadManager.UploadAttachmentResult {
                seenIndices.add(fileIndex)
                return NativeBackgroundUploadManager.UploadAttachmentResult(
                    response = RpcHttpResponse(
                        200,
                        """{"ok":true,"data":{"file_id":"f_inbox_1","name":"$fileName","bytes":2,"handled_by_machine":"development"}}""",
                        handledByMachine = "development",
                    )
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
                if (bodyJson != null) sentBodies.add(JSONObject(bodyJson))
                return RpcHttpResponse(200, """{"ok":true,"data":{"message":{"msg_id":"m_inbox_1"}}}""")
            }
        }

        val mgr = NativeBackgroundUploadManager(
            stateDir = File(root, "outbox_bg"),
            vaultProvider = { vault },
            transportProvider = { transport },
            emitRealtimeEvent = {},
            onTaskTerminal = { if (it.status == "delivered") delivered.countDown() },
        )
        try {
            val req = JSONObject()
                .put("task_id", "task_inbox_1")
                .put("dedupe_key", "dk_inbox_1")
                .put("target_entity_id", "owner:inbox")
                .put("target_kind", "inbox")
                .put("body", "memo")
                .put(
                    "attachments",
                    JSONArray().put(
                        JSONObject()
                            .put("id", "a1")
                            .put("role", "file")
                            .put("name", "note.txt")
                            .put("mime_type", "text/plain")
                            .put("size_bytes", 2L)
                            .put("vault_id", staged.vaultId)
                    )
                )
                .toString()
            assertEquals(202, mgr.dispatchTask(req, "Bearer tok").httpStatus)
            assertTrue(delivered.await(5, TimeUnit.SECONDS))
            assertEquals(listOf(1), seenIndices)
            assertEquals("P_owner", sentBodies.first().optString("target_entity"))
        } finally {
            mgr.shutdown()
            root.deleteRecursively()
        }
    }

    @Test
    fun fiveGDownloadUpstreamEofReturnsClean502JsonAndProactiveChunkingActivatesAbove4MiB() {
        val root = tempDir("catlink-5g-dl-")
        val streamedCalled = AtomicBoolean(false)
        val fake5g = object : Proxy5gTransport {
            override fun isConnected(): Boolean = true
            override fun dispatchRpc(method: String, path: String, query: Map<String, String>, bodyJson: String?, timeoutMs: Long): RpcHttpResponse =
                RpcHttpResponse(200, """{"ok":true}""")
            override fun uploadFileOver5g(
                input: InputStream,
                contentLength: Long,
                fileName: String,
                mimeType: String,
                scope: String,
                tempDir: File,
            ): RpcHttpResponse = RpcHttpResponse(200, """{"ok":true}""")
            override fun downloadFileOver5g(fileId: String, query: Map<String, String>, tempDir: File): io.github.jurybu.catlink.DownloadedFileResult {
                throw java.io.EOFException("Simulated upstream 5G socket EOF")
            }
            override fun streamLargeFileChunkedOver5g(
                method: String,
                fileId: String,
                rangeHeader: String?,
                query: Map<String, String>,
                tempDir: File,
                pinnedMachineId: String?,
                output: java.io.OutputStream,
                downloadId: String?,
                expectedTotalBytesHint: Long,
                isCancelled: (() -> Boolean)?,
                writeHeaders: (Int, String, String, Long, String?, String, String?) -> Unit,
            ): Boolean {
                streamedCalled.set(true)
                val payload = "chunked-ok".toByteArray(Charsets.UTF_8)
                writeHeaders(200, "video/mp4", "demo.mp4", payload.size.toLong(), null, "", null)
                output.write(payload)
                output.flush()
                return true
            }
        }

        val bridge = LocalHttpProxyBridge(
            endpointProvider = { RelayEndpoint(url = "tls://relay.example:443", mode = "cloud_rpc") },
            tokenProvider = { "tok-dl-123" },
            clientProvider = { OkHttpClient() },
            rpcTransportProvider = { fake5g },
        )
        val port = bridge.start()
        val client = OkHttpClient()
        try {
            // 1. Upstream EOF before headers must return HTTP 502 JSON, NOT silently drop the local socket
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/api/v1/files/f_eof_case")
                    .header("Authorization", "Bearer tok-dl-123")
                    .get()
                    .build()
            ).execute().use { resp ->
                assertEquals(502, resp.code)
                val json = JSONObject(resp.body!!.string())
                assertEquals("CLOUD_5G_DOWNLOAD_FAILED", json.optString("error_code"))
            }

            // 2. X-CatLink-Expected-Bytes > 4 MiB activates proactive 5G ranged chunked streaming immediately
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/api/v1/files/f_video_6mb")
                    .header("Authorization", "Bearer tok-dl-123")
                    .header("X-CatLink-Expected-Bytes", (6L * 1024L * 1024L).toString())
                    .get()
                    .build()
            ).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("chunked-ok", resp.body!!.string())
                assertTrue(streamedCalled.get())
            }

            // 3. BackgroundEventBuffer silently drops attachment_progress and deduplicates attachment_cached
            val buf = BackgroundEventBuffer()
            assertEquals(
                BackgroundEventDisposition.MARK_REFRESH_ONLY,
                buf.record("""{"type":"attachment_progress","data":{"url":"u1","percent":42}}"""),
            )
            assertFalse(buf.drain().needsDirectoryRefresh)
            assertEquals(
                BackgroundEventDisposition.BUFFER_REPLAY,
                buf.record("""{"type":"attachment_cached","data":{"url":"u1","status":"ok"}}"""),
            )
            assertEquals(
                BackgroundEventDisposition.BUFFER_REPLAY,
                buf.record("""{"type":"attachment_cached","data":{"url":"u1","status":"ok","bytes":123}}"""),
            )
            assertEquals(1, buf.drain().events.size)

            // 4. DELETE /_local/outbox/tasks/<id> without Bearer token must return 401 when token configured
            client.newCall(
                Request.Builder()
                    .url("http://127.0.0.1:$port/_local/outbox/tasks/t1")
                    .header("X-CatLink-Local-Secret", bridge.localBridgeSecret)
                    .delete()
                    .build()
            ).execute().use { resp ->
                assertEquals(401, resp.code)
            }
        } finally {
            bridge.stop()
            root.deleteRecursively()
        }
    }
}
