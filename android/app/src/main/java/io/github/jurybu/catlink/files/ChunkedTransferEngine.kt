package io.github.jurybu.catlink.files

import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.Proxy5gTransport
import io.github.jurybu.catlink.RelayEndpoint
import io.github.jurybu.catlink.RpcHttpResponse
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure JVM-testable sliding-window parallel chunked file transfer engine for CatLink.
 *
 * Design invariants:
 * - Zero cloud relay changes: each chunk stays <= 16 MiB (default 8 MiB) so existing 64 MiB
 *   cloud bundle limits are never exceeded; the home bridge deletes each cloud part immediately
 *   via 0x25 after decrypting to disk, keeping cloud peak footprint <= concurrency * part_size (~24 MiB).
 * - Zero whole-file RAM buffering: every worker reads its exact `[offset, offset + partLen)` slice
 *   via `RandomAccessFile` with a bounded 64 KiB streaming buffer.
 * - Supports both face-to-face LAN direct parallel streaming (`PUT /api/v1/files/uploads/:id/parts/:idx`)
 *   and remote 5G parallel cloud-relayed part import (`POST /api/v1/files/uploads/:id/import-part`),
 *   with seamless per-part retry, LAN->5G mid-flight failover, and `client_upload_id` resume.
 */
object ChunkedTransferEngine {

    const val CHUNKED_THRESHOLD_BYTES = 16L * 1024L * 1024L
    const val DEFAULT_PART_BYTES = 8L * 1024L * 1024L
    const val MIN_PART_BYTES = 1L * 1024L * 1024L
    const val MAX_PART_BYTES = 16L * 1024L * 1024L
    const val MAX_SINGLE_FILE_BYTES = 4L * 1024L * 1024L * 1024L
    const val DEFAULT_CONCURRENCY = 3
    const val MAX_PART_RETRIES = 4
    const val STREAM_BUF_BYTES = 65_536

    private val UPLOAD_PART_PATH_RE = Regex("^/api/v1/files/uploads/([A-Za-z0-9_-]{8,64})/parts/([0-9]{1,6})$")
    private val SAFE_UPLOAD_ID_RE = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val SAFE_CLIENT_UPLOAD_ID_RE = Regex("^[A-Za-z0-9._:-]{1,128}$")

    data class UploadPartRoute(
        val uploadId: String,
        val partIndex: Int,
    )

    data class ProgressEvent(
        val clientUploadId: String,
        val fileName: String,
        val uploadedBytes: Long,
        val totalBytes: Long,
        val confirmedParts: Int,
        val totalParts: Int,
        val speedBps: Long,
        val transport: String,
        val phase: String,
        val outboxItemId: String? = null,
        val entityId: String? = null,
        val fileIndex: Int = 0,
        val fileCount: Int = 0,
    ) {
        fun toDataJson(): JSONObject {
            val data = JSONObject()
                .put("client_upload_id", clientUploadId)
                .put("file_name", fileName)
                .put("uploaded_bytes", uploadedBytes.coerceAtLeast(0L))
                .put("total_bytes", totalBytes.coerceAtLeast(0L))
                .put("confirmed_parts", confirmedParts.coerceAtLeast(0))
                .put("total_parts", totalParts.coerceAtLeast(0))
                .put("speed_bps", speedBps.coerceAtLeast(0L))
                .put("transport", transport)
                .put("phase", phase)
            if (!outboxItemId.isNullOrBlank()) {
                data.put("outbox_item_id", outboxItemId)
            }
            if (!entityId.isNullOrBlank()) {
                data.put("entity_id", entityId)
            }
            if (fileCount > 0) {
                data.put("file_index", fileIndex.coerceAtLeast(1))
                data.put("file_count", fileCount)
            }
            return data
        }

        fun toRealtimeEventJson(): String {
            return JSONObject()
                .put("type", "upload_progress")
                .put("data", toDataJson())
                .toString()
        }
    }

    data class ChunkedUploadResult(
        val response: RpcHttpResponse,
        val usedLan: Boolean,
        val usedChunked: Boolean,
        val fallbackLegacyNeeded: Boolean = false,
    )

    class CancelledException(message: String = "上传已取消") : IOException(message)

    fun extractChunkPartRoute(method: String, pathOnly: String): UploadPartRoute? {
        if (!method.equals("PUT", ignoreCase = true)) return null
        val match = UPLOAD_PART_PATH_RE.matchEntire(pathOnly) ?: return null
        val uploadId = match.groupValues[1]
        val partIndex = match.groupValues[2].toIntOrNull() ?: return null
        if (partIndex < 0) return null
        return UploadPartRoute(uploadId = uploadId, partIndex = partIndex)
    }

    fun isValidUploadId(uploadId: String?): Boolean {
        val clean = uploadId?.trim().orEmpty()
        return clean.isNotEmpty() && SAFE_UPLOAD_ID_RE.matches(clean)
    }

    fun isValidClientUploadId(clientUploadId: String?): Boolean {
        val clean = clientUploadId?.trim().orEmpty()
        return clean.isNotEmpty() && SAFE_CLIENT_UPLOAD_ID_RE.matches(clean)
    }

    fun computePartCount(totalBytes: Long, partSize: Long): Int {
        if (totalBytes <= 0L) return 0
        val safePart = partSize.coerceIn(1L, MAX_PART_BYTES)
        return ((totalBytes + safePart - 1L) / safePart).toInt()
    }

    fun computePartBounds(totalBytes: Long, partSize: Long, partIndex: Int): Pair<Long, Long> {
        val offset = partIndex.toLong() * partSize
        val len = minOf(partSize, (totalBytes - offset).coerceAtLeast(0L))
        return offset to len
    }

    fun buildDeterministicClientUploadId(
        seed: String,
        fileName: String,
        totalBytes: Long,
        scope: String,
        targetMachine: String?,
    ): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val raw = "$seed|$fileName|$totalBytes|$scope|${targetMachine.orEmpty()}"
        val hex = toHexLower(digest.digest(raw.toByteArray(Charsets.UTF_8)))
        return "cu_${hex.substring(0, 28)}"
    }

    fun computeFileSliceSha256(file: File, offset: Long, length: Long): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(STREAM_BUF_BYTES)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            var remaining = length
            while (remaining > 0L) {
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val n = raf.read(buf, 0, toRead)
                if (n < 0) throw EOFException("分片读取提前结束 ($offset/$length)")
                if (n > 0) {
                    digest.update(buf, 0, n)
                    remaining -= n.toLong()
                }
            }
        }
        return toHexLower(digest.digest())
    }

    /**
     * Streams an existing local [file] to the home gateway using parallel sliding-window chunks.
     * Prefers LAN direct HTTP streaming when available and seamlessly falls back to 5G CBIN
     * part import per-part if LAN fails or is unavailable.
     */
    fun uploadFileChunked(
        file: File,
        fileName: String,
        mimeType: String,
        scope: String,
        clientUploadId: String?,
        fileSha256: String?,
        authHeader: String?,
        pinnedMachine: String?,
        preferLan: Boolean,
        endpoint: RelayEndpoint?,
        lanMachineId: String?,
        clientProvider: (RelayEndpoint) -> OkHttpClient,
        rpc5gProvider: () -> Proxy5gTransport?,
        tempDir: File,
        partSizeBytes: Long = DEFAULT_PART_BYTES,
        concurrency: Int = DEFAULT_CONCURRENCY,
        isCancelled: () -> Boolean = { false },
        onProgress: ((ProgressEvent) -> Unit)? = null,
        outboxItemId: String? = null,
        entityId: String? = null,
        fileIndex: Int = 0,
        fileCount: Int = 0,
    ): ChunkedUploadResult {
        val totalBytes = file.length()
        if (totalBytes <= 0L) {
            return ChunkedUploadResult(
                response = RpcHttpResponse(400, """{"ok":false,"error_code":"FILE_EMPTY","error_message":"上传文件不能为空"}"""),
                usedLan = false,
                usedChunked = false,
            )
        }
        if (totalBytes > MAX_SINGLE_FILE_BYTES) {
            return ChunkedUploadResult(
                response = RpcHttpResponse(413, """{"ok":false,"error_code":"FILE_TOO_LARGE","error_message":"单文件大小超过 4 GiB 传输上限"}"""),
                usedLan = false,
                usedChunked = false,
            )
        }

        val effectivePartSize = partSizeBytes.coerceIn(MIN_PART_BYTES, MAX_PART_BYTES).coerceAtMost(totalBytes)
        val totalParts = computePartCount(totalBytes, effectivePartSize)
        val normalizedScope = if (scope.equals("transfer", ignoreCase = true)) "transfer" else "uploads"
        val effectiveClientUploadId = clientUploadId?.trim()?.takeIf { it.isNotEmpty() }
            ?: buildDeterministicClientUploadId(
                seed = fileSha256 ?: "${file.name}:${file.lastModified()}",
                fileName = fileName,
                totalBytes = totalBytes,
                scope = normalizedScope,
                targetMachine = pinnedMachine,
            )

        val canUseLanInitially = preferLan &&
            endpoint != null &&
            endpoint.url.isNotBlank() &&
            endpoint.mode != "cloud_rpc" &&
            (pinnedMachine == null || lanMachineId == null || pinnedMachine == lanMachineId)

        val activeTransport = AtomicReference(if (canUseLanInitially) "lan" else "5g")
        val startedAtMs = System.currentTimeMillis()
        val lastProgressEmitMs = AtomicLong(0L)
        val resumeBaseBytes = AtomicLong(0L)
        val progressEmitLock = Any()
        var highWaterUploadedBytes = 0L
        var highWaterConfirmedParts = 0
        val speedLock = Any()
        val speedSamples = ArrayDeque<Pair<Long, Long>>()
        var smoothedSpeedBps = 0L

        fun computeRollingSpeedBps(nowMs: Long, currentUploaded: Long): Long {
            synchronized(speedLock) {
                val base = resumeBaseBytes.get()
                val transferred = (currentUploaded - base).coerceAtLeast(0L)
                speedSamples.addLast(nowMs to transferred)
                val cutoff = nowMs - 2_500L
                while (speedSamples.size > 2 && speedSamples.first().first < cutoff) {
                    speedSamples.removeFirst()
                }
                while (speedSamples.size > 40) {
                    speedSamples.removeFirst()
                }
                val oldest = speedSamples.firstOrNull()
                val instant = if (oldest != null && nowMs - oldest.first >= 250L) {
                    val deltaBytes = (transferred - oldest.second).coerceAtLeast(0L)
                    (deltaBytes * 1000L) / (nowMs - oldest.first)
                } else {
                    val elapsed = (nowMs - startedAtMs).coerceAtLeast(250L)
                    (transferred * 1000L) / elapsed
                }
                smoothedSpeedBps = if (smoothedSpeedBps <= 0L) {
                    instant
                } else {
                    (instant * 65L + smoothedSpeedBps * 35L) / 100L
                }
                return smoothedSpeedBps.coerceAtLeast(0L)
            }
        }

        fun emitProgress(uploadedBytes: Long, confirmedParts: Int, phase: String, force: Boolean = false) {
            val cb = onProgress ?: return
            val now = System.currentTimeMillis()
            val monotonicBytes: Long
            val monotonicParts: Int
            synchronized(progressEmitLock) {
                if (!force && now - lastProgressEmitMs.get() < 120L) return
                lastProgressEmitMs.set(now)
                val clampedBytes = uploadedBytes.coerceIn(0L, totalBytes)
                val clampedParts = confirmedParts.coerceIn(0, totalParts)
                // Keep displayed upload progress monotonic across concurrent workers & part retries
                if (phase == "uploading" || phase == "completing" || phase == "done") {
                    if (clampedBytes > highWaterUploadedBytes) highWaterUploadedBytes = clampedBytes
                    if (clampedParts > highWaterConfirmedParts) highWaterConfirmedParts = clampedParts
                    monotonicBytes = if (phase == "done") totalBytes else highWaterUploadedBytes
                    monotonicParts = if (phase == "done") totalParts else highWaterConfirmedParts
                } else {
                    monotonicBytes = maxOf(highWaterUploadedBytes, clampedBytes)
                    monotonicParts = maxOf(highWaterConfirmedParts, clampedParts)
                }
            }
            val speedBps = if (phase == "uploading" || phase == "done") {
                computeRollingSpeedBps(now, monotonicBytes)
            } else {
                0L
            }
            try {
                cb.invoke(
                    ProgressEvent(
                        clientUploadId = effectiveClientUploadId,
                        fileName = fileName,
                        uploadedBytes = monotonicBytes,
                        totalBytes = totalBytes,
                        confirmedParts = monotonicParts,
                        totalParts = totalParts,
                        speedBps = speedBps,
                        transport = activeTransport.get(),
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

        if (isCancelled()) throw CancelledException()
        emitProgress(0L, 0, "init", force = true)

        // 1. POST /api/v1/files/uploads/init (idempotent resume by client_upload_id)
        val initBodyObj = JSONObject()
            .put("client_upload_id", effectiveClientUploadId)
            .put("filename", fileName.ifBlank { "upload.bin" })
            .put("name", fileName.ifBlank { "upload.bin" })
            .put("mime_type", mimeType.ifBlank { "application/octet-stream" })
            .put("total_bytes", totalBytes)
            .put("part_size", effectivePartSize)
            .put("total_parts", totalParts)
            .put("scope", normalizedScope)
        if (!fileSha256.isNullOrBlank() && fileSha256.length == 64) {
            initBodyObj.put("file_sha256", fileSha256.lowercase(Locale.ROOT))
        }
        val initBodyJson = initBodyObj.toString()

        var useLan = canUseLanInitially
        var initResp: RpcHttpResponse? = null

        if (useLan && endpoint != null) {
            try {
                initResp = executeLanJsonRequest(
                    client = clientProvider(endpoint),
                    method = "POST",
                    url = "${endpoint.url.trimEnd('/')}/api/v1/files/uploads/init",
                    authHeader = authHeader,
                    pinnedMachine = pinnedMachine,
                    bodyJson = initBodyJson,
                    lanMachineId = lanMachineId,
                )
            } catch (lanErr: Exception) {
                val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                if (rpc5g != null) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "ChunkedTx",
                        "LAN uploads/init failed (${lanErr.javaClass.simpleName}), switching to 5G for $fileName"
                    )
                    useLan = false
                    activeTransport.set("5g")
                } else {
                    throw lanErr
                }
            }
        }

        if (initResp == null) {
            val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                ?: return ChunkedUploadResult(
                    response = RpcHttpResponse(503, """{"ok":false,"error_code":"CLOUD_5G_CONNECTING","error_message":"云阵列 5G 加密通道尚未就绪，请稍候"}"""),
                    usedLan = false,
                    usedChunked = true,
                )
            initResp = rpc5g.dispatchRpc(
                method = "POST",
                path = "/api/v1/files/uploads/init",
                query = emptyMap(),
                bodyJson = initBodyJson,
                timeoutMs = 25_000L,
                pinnedMachineId = pinnedMachine,
            )
            useLan = false
            activeTransport.set("5g")
        }

        // Legacy gateway without chunked_transfer_v1 returns 404/405 on /uploads/init
        if (initResp.status == 404 || initResp.status == 405) {
            if (totalBytes <= 64L * 1024L * 1024L) {
                return ChunkedUploadResult(
                    response = initResp,
                    usedLan = useLan,
                    usedChunked = false,
                    fallbackLegacyNeeded = true,
                )
            }
            return ChunkedUploadResult(
                response = RpcHttpResponse(
                    413,
                    """{"ok":false,"error_code":"CHUNKED_UPLOAD_UNSUPPORTED","error_message":"电脑端猫猫连线底座尚未升级，请更新电脑端底座后即可不限大小分片传大文件"}""",
                ),
                usedLan = useLan,
                usedChunked = true,
            )
        }

        if (initResp.status !in 200..299) {
            emitProgress(0L, 0, "error", force = true)
            return ChunkedUploadResult(response = initResp, usedLan = useLan, usedChunked = true)
        }

        val initRoot = try {
            JSONObject(initResp.bodyJson)
        } catch (_: Exception) {
            emitProgress(0L, 0, "error", force = true)
            return ChunkedUploadResult(
                response = RpcHttpResponse(502, """{"ok":false,"error_code":"CHUNKED_INIT_MALFORMED","error_message":"分片上传初始化响应格式异常"}"""),
                usedLan = useLan,
                usedChunked = true,
            )
        }
        val initData = initRoot.optJSONObject("data") ?: initRoot
        val uploadId = optCleanString(initData, "upload_id")
        if (!isValidUploadId(uploadId)) {
            emitProgress(0L, 0, "error", force = true)
            return ChunkedUploadResult(
                response = RpcHttpResponse(502, """{"ok":false,"error_code":"CHUNKED_INIT_INVALID_ID","error_message":"分片上传会话缺少有效 upload_id"}"""),
                usedLan = useLan,
                usedChunked = true,
            )
        }

        val serverPartSize = initData.optLong("part_size", effectivePartSize)
            .coerceIn(1L, MAX_PART_BYTES)
        val serverTotalParts = initData.optInt("total_parts", computePartCount(totalBytes, serverPartSize))
            .coerceAtLeast(1)
        val lockedMachine = optCleanString(initData, "handled_machine")
            .ifBlank { optCleanString(initData, "handled_by_machine") }
            .ifBlank { initResp.handledByMachine.orEmpty() }
            .ifBlank { pinnedMachine.orEmpty() }
            .ifBlank { if (useLan) lanMachineId.orEmpty() else "" }
            .takeIf { it.isNotEmpty() }

        val receivedSet = HashSet<Int>()
        val receivedArr = initData.optJSONArray("received_parts")
        if (receivedArr != null) {
            for (i in 0 until receivedArr.length()) {
                val idx = receivedArr.optInt(i, -1)
                if (idx in 0 until serverTotalParts) {
                    receivedSet.add(idx)
                }
            }
        }

        var alreadyBytes = 0L
        for (idx in receivedSet) {
            alreadyBytes += computePartBounds(totalBytes, serverPartSize, idx).second
        }
        resumeBaseBytes.set(alreadyBytes)
        val uploadedBytesCounter = AtomicLong(alreadyBytes)
        val confirmedPartsCounter = AtomicInteger(receivedSet.size)
        val pendingQueue = ConcurrentLinkedQueue<Int>()
        for (idx in 0 until serverTotalParts) {
            if (!receivedSet.contains(idx)) {
                pendingQueue.add(idx)
            }
        }

        emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "uploading", force = true)

        val lanAllowedFlag = AtomicBoolean(
            useLan &&
                endpoint != null &&
                (lockedMachine == null || lanMachineId == null || lockedMachine == lanMachineId)
        )
        val workerCount = concurrency.coerceIn(1, 4).coerceAtMost(pendingQueue.size.coerceAtLeast(1))
        val firstFatalError = AtomicReference<Throwable?>(null)
        val firstHttpError = AtomicReference<RpcHttpResponse?>(null)
        val aborted = AtomicBoolean(false)

        fun shouldStop(): Boolean =
            aborted.get() || firstFatalError.get() != null || firstHttpError.get() != null || isCancelled()

        fun abortServerSessionBestEffort() {
            try {
                if (lanAllowedFlag.get() && endpoint != null) {
                    executeLanJsonRequest(
                        client = clientProvider(endpoint),
                        method = "DELETE",
                        url = "${endpoint.url.trimEnd('/')}/api/v1/files/uploads/$uploadId",
                        authHeader = authHeader,
                        pinnedMachine = lockedMachine,
                        bodyJson = null,
                        lanMachineId = lanMachineId,
                    )
                    return
                }
            } catch (_: Throwable) {
            }
            try {
                rpc5gProvider()?.takeIf { it.isConnected() }?.dispatchRpc(
                    method = "DELETE",
                    path = "/api/v1/files/uploads/$uploadId",
                    query = emptyMap(),
                    bodyJson = null,
                    timeoutMs = 10_000L,
                    pinnedMachineId = lockedMachine,
                )
            } catch (_: Throwable) {
            }
        }

        // 2. Sliding-window parallel part upload workers
        if (pendingQueue.isNotEmpty()) {
            val pool = Executors.newFixedThreadPool(workerCount) { r ->
                Thread(r, "catlink-chunk-worker-${UUID.randomUUID().toString().take(6)}").apply {
                    isDaemon = true
                }
            }
            try {
                val futures = (0 until workerCount).map {
                    pool.submit(Runnable {
                        while (!shouldStop()) {
                            val partIdx = pendingQueue.poll() ?: break
                            val (partOffset, partLen) = computePartBounds(totalBytes, serverPartSize, partIdx)
                            if (partLen <= 0L) continue
                            val partSha256 = try {
                                computeFileSliceSha256(file, partOffset, partLen)
                            } catch (t: Throwable) {
                                firstFatalError.compareAndSet(null, t)
                                break
                            }

                            var partDone = false
                            var lastPartErr: Throwable? = null
                            var lastPartResp: RpcHttpResponse? = null

                            for (attempt in 1..MAX_PART_RETRIES) {
                                if (shouldStop()) break
                                val attemptBytes = AtomicLong(0L)
                                val onSliceDelta: (Long) -> Unit = { delta ->
                                    if (delta > 0L) {
                                        attemptBytes.addAndGet(delta)
                                        val cur = uploadedBytesCounter.addAndGet(delta)
                                        emitProgress(cur, confirmedPartsCounter.get(), "uploading", force = false)
                                    }
                                }

                                try {
                                    var resp: RpcHttpResponse? = null
                                    if (lanAllowedFlag.get() && endpoint != null) {
                                        try {
                                            resp = executeLanPutPart(
                                                client = clientProvider(endpoint),
                                                url = "${endpoint.url.trimEnd('/')}/api/v1/files/uploads/$uploadId/parts/$partIdx",
                                                file = file,
                                                offset = partOffset,
                                                length = partLen,
                                                partSha256 = partSha256,
                                                authHeader = authHeader,
                                                pinnedMachine = lockedMachine,
                                                lanMachineId = lanMachineId,
                                                isCancelled = { shouldStop() },
                                                onBytesSent = onSliceDelta,
                                            )
                                        } catch (lanErr: Exception) {
                                            if (shouldStop()) throw CancelledException()
                                            val rolledBack = attemptBytes.getAndSet(0L)
                                            if (rolledBack > 0L) {
                                                uploadedBytesCounter.addAndGet(-rolledBack)
                                            }
                                            val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                                            if (rpc5g != null) {
                                                CatLinkDiagLogger.log(
                                                    "WARN",
                                                    "ChunkedTx",
                                                    "LAN part #$partIdx failed (${lanErr.javaClass.simpleName}), failing over to 5G"
                                                )
                                                lanAllowedFlag.set(false)
                                                activeTransport.set("5g")
                                                resp = FileSliceInputStream(file, partOffset, partLen, null).use { sliceIn ->
                                                    rpc5g.uploadChunkPartOver5g(
                                                        uploadId = uploadId,
                                                        partIndex = partIdx,
                                                        input = sliceIn,
                                                        contentLength = partLen,
                                                        partSha256 = partSha256,
                                                        tempDir = tempDir,
                                                        pinnedMachineId = lockedMachine,
                                                        isCancelled = { shouldStop() },
                                                        onWireBytesSent = onSliceDelta,
                                                    )
                                                }
                                            } else {
                                                throw lanErr
                                            }
                                        }
                                    } else {
                                        activeTransport.set("5g")
                                        val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                                            ?: throw IOException("云阵列 5G 通道正在重连")
                                        resp = FileSliceInputStream(file, partOffset, partLen, null).use { sliceIn ->
                                            rpc5g.uploadChunkPartOver5g(
                                                uploadId = uploadId,
                                                partIndex = partIdx,
                                                input = sliceIn,
                                                contentLength = partLen,
                                                partSha256 = partSha256,
                                                tempDir = tempDir,
                                                pinnedMachineId = lockedMachine,
                                                isCancelled = { shouldStop() },
                                                onWireBytesSent = onSliceDelta,
                                            )
                                        }
                                    }

                                    lastPartResp = resp
                                    if (resp.status in 200..299) {
                                        val missingDelta = partLen - attemptBytes.get()
                                        if (missingDelta > 0L) {
                                            uploadedBytesCounter.addAndGet(missingDelta)
                                        }
                                        val doneCount = confirmedPartsCounter.incrementAndGet()
                                        emitProgress(uploadedBytesCounter.get(), doneCount, "uploading", force = true)
                                        partDone = true
                                        break
                                    }
                                    val rolledBack = attemptBytes.getAndSet(0L)
                                    if (rolledBack > 0L) {
                                        uploadedBytesCounter.addAndGet(-rolledBack)
                                    }
                                    if (isDeterministicPartFailureStatus(resp.status, resp.bodyJson)) {
                                        firstHttpError.compareAndSet(null, resp)
                                        break
                                    }
                                } catch (t: Throwable) {
                                    if (t is OutOfMemoryError) throw t
                                    val rolledBack = attemptBytes.getAndSet(0L)
                                    if (rolledBack > 0L) {
                                        uploadedBytesCounter.addAndGet(-rolledBack)
                                    }
                                    lastPartErr = t
                                    if (t is CancelledException || shouldStop()) {
                                        aborted.set(true)
                                        break
                                    }
                                }

                                if (attempt < MAX_PART_RETRIES && !shouldStop()) {
                                    val delayMs = 600L * (1L shl (attempt - 1))
                                    try {
                                        Thread.sleep(delayMs)
                                    } catch (_: InterruptedException) {
                                        Thread.currentThread().interrupt()
                                        aborted.set(true)
                                        break
                                    }
                                }
                            }

                            if (!partDone && !shouldStop()) {
                                if (lastPartResp != null && lastPartResp.status !in 200..299) {
                                    firstHttpError.compareAndSet(null, lastPartResp)
                                } else {
                                    firstFatalError.compareAndSet(
                                        null,
                                        lastPartErr ?: IOException("分片 #$partIdx 上传失败")
                                    )
                                }
                                break
                            }
                        }
                    })
                }
                for (f in futures) {
                    try {
                        f.get()
                    } catch (t: Throwable) {
                        if (t is OutOfMemoryError) throw t
                        firstFatalError.compareAndSet(null, t.cause ?: t)
                    }
                }
            } finally {
                pool.shutdownNow()
                try {
                    pool.awaitTermination(3, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }

        if (isCancelled() || aborted.get()) {
            abortServerSessionBestEffort()
            emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "error", force = true)
            throw CancelledException()
        }
        firstHttpError.get()?.let { errResp ->
            emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "error", force = true)
            return ChunkedUploadResult(response = errResp, usedLan = lanAllowedFlag.get(), usedChunked = true)
        }
        firstFatalError.get()?.let { fatal ->
            emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "error", force = true)
            if (fatal is Exception) throw fatal
            throw IOException(fatal.message ?: "分片上传失败", fatal)
        }

        // 3. POST /api/v1/files/uploads/:upload_id/complete (verify full file & commit atomically)
        emitProgress(totalBytes, serverTotalParts, "completing", force = true)
        val completeBody = JSONObject().apply {
            if (!fileSha256.isNullOrBlank() && fileSha256.length == 64) {
                put("file_sha256", fileSha256.lowercase(Locale.ROOT))
            }
        }.toString()

        var completeResp: RpcHttpResponse? = null
        for (completeAttempt in 1..3) {
            if (isCancelled()) {
                abortServerSessionBestEffort()
                emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "error", force = true)
                throw CancelledException()
            }
            completeResp = null
            if (lanAllowedFlag.get() && endpoint != null) {
                try {
                    completeResp = executeLanJsonRequest(
                        client = clientProvider(endpoint),
                        method = "POST",
                        url = "${endpoint.url.trimEnd('/')}/api/v1/files/uploads/$uploadId/complete",
                        authHeader = authHeader,
                        pinnedMachine = lockedMachine,
                        bodyJson = completeBody,
                        lanMachineId = lanMachineId,
                    )
                } catch (lanErr: Exception) {
                    val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                    if (rpc5g != null) {
                        lanAllowedFlag.set(false)
                        activeTransport.set("5g")
                    } else {
                        throw lanErr
                    }
                }
            }
            if (completeResp == null) {
                val rpc5g = rpc5gProvider()?.takeIf { it.isConnected() }
                    ?: return ChunkedUploadResult(
                        response = RpcHttpResponse(503, """{"ok":false,"error_code":"CLOUD_5G_CONNECTING","error_message":"合并分片时 5G 通道断开，请重试续传"}"""),
                        usedLan = false,
                        usedChunked = true,
                    )
                completeResp = rpc5g.dispatchRpc(
                    method = "POST",
                    path = "/api/v1/files/uploads/$uploadId/complete",
                    query = emptyMap(),
                    bodyJson = completeBody,
                    timeoutMs = 120_000L,
                    pinnedMachineId = lockedMachine,
                )
            }
            if (completeResp.status == 409 && isRetryableConflictBody(completeResp.bodyJson) && completeAttempt < 3) {
                try {
                    Thread.sleep(700L * completeAttempt)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw CancelledException()
                }
                continue
            }
            break
        }
        val finalCompleteResp = completeResp!!

        if (finalCompleteResp.status in 200..299) {
            emitProgress(totalBytes, serverTotalParts, "done", force = true)
        } else {
            emitProgress(uploadedBytesCounter.get(), confirmedPartsCounter.get(), "error", force = true)
        }
        return ChunkedUploadResult(
            response = finalCompleteResp,
            usedLan = lanAllowedFlag.get(),
            usedChunked = true,
        )
    }

    internal fun isRetryableConflictBody(bodyJson: String?): Boolean {
        if (bodyJson.isNullOrBlank()) return false
        val code = try {
            optCleanString(JSONObject(bodyJson), "error_code")
        } catch (_: Exception) {
            ""
        }
        return code == "PART_IN_PROGRESS" || code == "UPLOAD_COMPLETING"
    }

    internal fun isDeterministicPartFailureStatus(status: Int, bodyJson: String? = null): Boolean {
        if (status == 409) {
            return !isRetryableConflictBody(bodyJson)
        }
        return status == 400 ||
            status == 401 ||
            status == 403 ||
            status == 404 ||
            status == 413 ||
            status == 422 ||
            status == 507
    }

    private fun executeLanJsonRequest(
        client: OkHttpClient,
        method: String,
        url: String,
        authHeader: String?,
        pinnedMachine: String?,
        bodyJson: String?,
        lanMachineId: String?,
    ): RpcHttpResponse {
        val jsonMedia = "application/json; charset=utf-8".toMediaTypeOrNull()
        var attempt = 0
        while (true) {
            attempt += 1
            val reqBuilder = Request.Builder().url(url)
            if (!authHeader.isNullOrBlank()) reqBuilder.header("Authorization", authHeader)
            if (!pinnedMachine.isNullOrBlank()) reqBuilder.header("X-CatLink-Target-Machine", pinnedMachine)
            when (method.uppercase(Locale.ROOT)) {
                "POST" -> reqBuilder.post((bodyJson ?: "{}").toRequestBody(jsonMedia))
                "DELETE" -> reqBuilder.delete(bodyJson?.toRequestBody(jsonMedia))
                else -> reqBuilder.get()
            }
            try {
                client.newCall(reqBuilder.build()).execute().use { resp ->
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
                if (attempt == 1) {
                    try {
                        client.connectionPool.evictAll()
                    } catch (_: Exception) {
                    }
                    continue
                }
                throw ioEx
            }
        }
    }

    private fun executeLanPutPart(
        client: OkHttpClient,
        url: String,
        file: File,
        offset: Long,
        length: Long,
        partSha256: String,
        authHeader: String?,
        pinnedMachine: String?,
        lanMachineId: String?,
        isCancelled: () -> Boolean,
        onBytesSent: (Long) -> Unit,
    ): RpcHttpResponse {
        val reqBuilder = Request.Builder()
            .url(url)
            .header("X-Part-Sha256", partSha256)
            .put(
                FileSliceRequestBody(
                    file = file,
                    offset = offset,
                    length = length,
                    mediaType = "application/octet-stream".toMediaTypeOrNull(),
                    isCancelled = isCancelled,
                    onBytesSent = onBytesSent,
                )
            )
        if (!authHeader.isNullOrBlank()) reqBuilder.header("Authorization", authHeader)
        if (!pinnedMachine.isNullOrBlank()) reqBuilder.header("X-CatLink-Target-Machine", pinnedMachine)
        client.newCall(reqBuilder.build()).execute().use { resp ->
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
    }

    internal class FileSliceInputStream(
        private val file: File,
        private val startOffset: Long,
        private val totalLength: Long,
        private val onBytesRead: ((Long) -> Unit)? = null,
    ) : InputStream() {
        private val raf = RandomAccessFile(file, "r").apply { seek(startOffset) }
        private var remaining = totalLength

        override fun read(): Int {
            if (remaining <= 0L) return -1
            val b = raf.read()
            if (b >= 0) {
                remaining -= 1L
                onBytesRead?.invoke(1L)
            }
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            if (remaining <= 0L) return -1
            val toRead = minOf(len.toLong(), remaining).toInt()
            val n = raf.read(b, off, toRead)
            if (n > 0) {
                remaining -= n.toLong()
                onBytesRead?.invoke(n.toLong())
            }
            return n
        }

        override fun close() {
            raf.close()
        }
    }

    private class FileSliceRequestBody(
        private val file: File,
        private val offset: Long,
        private val length: Long,
        private val mediaType: MediaType?,
        private val isCancelled: () -> Boolean,
        private val onBytesSent: (Long) -> Unit,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = length
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val buf = ByteArray(STREAM_BUF_BYTES)
            RandomAccessFile(file, "r").use { raf ->
                raf.seek(offset)
                var remaining = length
                while (remaining > 0L) {
                    if (isCancelled()) throw CancelledException()
                    val toRead = minOf(buf.size.toLong(), remaining).toInt()
                    val n = raf.read(buf, 0, toRead)
                    if (n < 0) throw EOFException("分片文件读取提前中断 ($offset/$length)")
                    if (n > 0) {
                        sink.write(buf, 0, n)
                        remaining -= n.toLong()
                        onBytesSent(n.toLong())
                    }
                }
            }
        }
    }

    private fun optCleanString(obj: JSONObject, key: String): String {
        if (!obj.has(key) || obj.isNull(key)) return ""
        return obj.optString(key, "").trim()
    }

    private fun toHexLower(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b))
        }
        return sb.toString()
    }
}
