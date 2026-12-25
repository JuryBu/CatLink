package io.github.jurybu.catlink.files

import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.RelayBridgeRouter
import io.github.jurybu.catlink.RpcHttpResponse
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure JVM-testable background upload & message delivery manager for CatLink Android.
 *
 * Design invariants:
 * - Zero `WakeLock`: executes on bounded daemon worker threads owned by the existing foreground
 *   [io.github.jurybu.catlink.RelayPushService] so large file uploads continue smoothly even when
 *   the WebView is paused in the background or the screen is off.
 * - Strict per-`target_entity_id` FIFO ordering with a global concurrency cap of 2 tasks across
 *   distinct conversations, ensuring messages in the same chat never reorder.
 * - Sticky machine pinning: all attachments and the final message/post dispatch for a task are
 *   pinned to the exact same `handled_by_machine`.
 * - Strictly isolated from external social entities (`dm:*`, `room:*`, `u:*`, `u_*`): rejected with 400.
 * - Atomic state persistence (`bg_tasks_state.json` via `.tmp` + `fd.sync()` + `renameTo`):
 *   terminal states (`delivered`/`failed`/`cancelled`) survive WebView kills and reconcile cleanly
 *   on foreground resume without duplicate message sends. On cold boot after a process kill, any
 *   leftover `running` entry is converted to `failed` (`PROCESS_RESTARTED`) while preserving its
 *   `vault_id` files and already-uploaded file checkpoints for one-tap resume.
 */
class NativeBackgroundUploadManager(
    private val stateDir: File,
    private val vaultProvider: () -> NativeOutboxFileVault?,
    private val transportProvider: () -> Transport?,
    private val emitRealtimeEvent: (String) -> Unit,
    private val onNotificationSnapshot: (NotificationSnapshot) -> Unit = {},
    private val onTaskTerminal: (TerminalNotice) -> Unit = {},
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
    private val maxConcurrentTasks: Int = DEFAULT_MAX_CONCURRENT_TASKS,
) {

    data class UploadAttachmentResult(
        val response: RpcHttpResponse? = null,
        val usedLan: Boolean = false,
        val errorStatus: Int? = null,
        val errorCode: String? = null,
        val errorMessage: String? = null,
    )

    interface Transport {
        fun uploadVaultFile(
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
        ): UploadAttachmentResult

        fun sendJsonRequest(
            method: String,
            path: String,
            bodyJson: String?,
            authHeader: String?,
            pinnedMachine: String?,
            timeoutMs: Long,
        ): RpcHttpResponse
    }

    data class NotificationSnapshot(
        val activeCount: Int,
        val primaryTaskId: String = "",
        val primaryEntityId: String = "",
        val primaryTargetTitle: String = "",
        val primaryFileName: String = "",
        val uploadedBytes: Long = 0L,
        val totalBytes: Long = 0L,
        val percent: Int = 0,
        val speedBps: Long = 0L,
        val confirmedParts: Int = 0,
        val totalParts: Int = 0,
        val transport: String = "5g",
        val phase: String = "uploading",
        val fileIndex: Int = 0,
        val fileCount: Int = 0,
    )

    data class TerminalNotice(
        val taskId: String,
        val targetEntityId: String,
        val targetTitle: String,
        val primaryFileName: String,
        val fileCount: Int,
        val status: String,
        val errorMessage: String?,
        val remainingActiveCount: Int,
    )

    data class DispatchResult(
        val httpStatus: Int,
        val ok: Boolean,
        val taskId: String = "",
        val status: String = "",
        val alreadyDelivered: Boolean = false,
        val errorCode: String? = null,
        val errorMessage: String? = null,
    )

    private data class AttachmentSpec(
        val id: String,
        val role: String,
        val name: String,
        val mimeType: String,
        val sizeBytes: Long,
        val vaultId: String,
        val uploadedFileId: String? = null,
        val uploadedByMachine: String? = null,
        val uploadedBytes: Long = 0L,
        val voiceMetaJson: String? = null,
    )

    private data class UploadedFileRecord(
        val id: String,
        val fileId: String,
        val name: String,
        val bytes: Long,
        val mimeType: String,
        val handledByMachine: String?,
    )

    private data class TaskRecord(
        val taskId: String,
        val dedupeKey: String,
        val targetEntityId: String,
        val targetKind: String,
        val targetMachineId: String?,
        val targetTitle: String,
        val scope: String,
        val body: String,
        val inReplyTo: String?,
        val recipientsJson: String?,
        val mentionsJson: String?,
        val contextRefsJson: String?,
        val bundleRefJson: String?,
        val deliveryMode: String?,
        val metaJson: String?,
        val authHeader: String?,
        val attachments: MutableList<AttachmentSpec>,
        var status: String,
        var handledByMachine: String? = null,
        val uploadedFiles: MutableList<UploadedFileRecord> = ArrayList(),
        var messageJson: String? = null,
        var postJson: String? = null,
        var errorStatus: Int? = null,
        var errorCode: String? = null,
        var errorMessage: String? = null,
        var progressJson: String? = null,
        var uploadedBytesAggregate: Long = 0L,
        var totalBytesAggregate: Long = 0L,
        var currentFileName: String = "",
        var currentSpeedBps: Long = 0L,
        var currentConfirmedParts: Int = 0,
        var currentTotalParts: Int = 0,
        var currentTransport: String = "5g",
        var currentPhase: String = "init",
        var currentFileIndex: Int = 1,
        var updatedAtMs: Long = 0L,
        val cancelFlag: AtomicBoolean = AtomicBoolean(false),
    )

    private val stateLock = Any()
    private val tasksById = LinkedHashMap<String, TaskRecord>()
    private val activeCancels = HashMap<String, AtomicBoolean>()
    private val entityQueues = LinkedHashMap<String, ArrayDeque<String>>()
    private val runningEntities = HashSet<String>()
    private val isShutdown = AtomicBoolean(false)
    private val workerSeq = AtomicInteger(0)

    private val executor = Executors.newFixedThreadPool(maxConcurrentTasks.coerceIn(1, 4)) { r ->
        Thread(r, "catlink-bg-upload-${workerSeq.incrementAndGet()}").apply {
            isDaemon = true
        }
    }

    init {
        loadPersistedStateOnBoot()
    }

    /**
     * Returns all `vault_id`s currently referenced by non-cancelled/non-delivered tasks so orphan
     * vault sweeps never delete files that are actively uploading or waiting to resume.
     */
    fun protectedVaultIds(): Set<String> = synchronized(stateLock) {
        val out = LinkedHashSet<String>()
        for (task in tasksById.values) {
            if (task.status == STATUS_RUNNING || task.status == STATUS_FAILED) {
                for (att in task.attachments) {
                    if (att.vaultId.isNotBlank()) out.add(att.vaultId)
                }
            }
        }
        out
    }

    /**
     * Returns `vault_id`s currently being read by in-flight `running` tasks.
     */
    fun activeRunningVaultIds(): Set<String> = synchronized(stateLock) {
        val out = LinkedHashSet<String>()
        for (task in tasksById.values) {
            if (task.status == STATUS_RUNNING) {
                for (att in task.attachments) {
                    if (att.vaultId.isNotBlank()) out.add(att.vaultId)
                }
            }
        }
        out
    }

    fun hasActiveTasks(): Boolean = synchronized(stateLock) {
        tasksById.values.any { it.status == STATUS_RUNNING }
    }

    fun activeTaskCount(): Int = synchronized(stateLock) {
        tasksById.values.count { it.status == STATUS_RUNNING }
    }

    fun dispatchTask(rawBodyJson: String, authHeader: String?): DispatchResult {
        if (isShutdown.get()) {
            return DispatchResult(
                httpStatus = 503,
                ok = false,
                errorCode = "SERVICE_SHUTTING_DOWN",
                errorMessage = "后台上传服务正在关闭",
            )
        }
        val req = try {
            JSONObject(rawBodyJson)
        } catch (_: Exception) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "INVALID_JSON",
                errorMessage = "后台上传任务请求体不是合法 JSON",
            )
        }

        val taskId = optCleanString(req, "task_id")
        if (!SAFE_TASK_ID_RE.matches(taskId)) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "INVALID_TASK_ID",
                errorMessage = "非法的后台上传任务标识",
            )
        }
        val dedupeKey = optCleanString(req, "dedupe_key").ifBlank { taskId }
        val targetEntityId = optCleanString(req, "target_entity_id")
        if (targetEntityId.isEmpty()) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "MISSING_TARGET_ENTITY",
                errorMessage = "缺少目标会话标识",
            )
        }
        if (isSocialEntityId(targetEntityId)) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "SOCIAL_ENTITY_NOT_ALLOWED",
                errorMessage = "外部好友会话走端到端加密通道，不使用非好友后台上传队列",
            )
        }

        // Fast-path idempotency BEFORE validating vault files: an already-delivered task has
        // intentionally deleted its local vault files, and an already-running task must stay
        // idempotent even if the caller replays dispatchTask() while files are in flight.
        var fastDeliveredEvent: String? = null
        var fastAlreadyRunning = false
        var priorFailedUploadsById: Map<String, UploadedFileRecord> = emptyMap()
        synchronized(stateLock) {
            val existing = tasksById[taskId]
            if (existing != null) {
                when (existing.status) {
                    STATUS_RUNNING -> fastAlreadyRunning = true
                    STATUS_DELIVERED -> fastDeliveredEvent = buildTaskUpdateEventJsonLocked(existing)
                    STATUS_FAILED -> {
                        if (existing.uploadedFiles.isNotEmpty()) {
                            priorFailedUploadsById = existing.uploadedFiles.associateBy { it.id }
                        }
                    }
                }
            }
        }
        if (fastAlreadyRunning) {
            return DispatchResult(
                httpStatus = 202,
                ok = true,
                taskId = taskId,
                status = STATUS_RUNNING,
            )
        }
        if (fastDeliveredEvent != null) {
            safeEmitRealtime(fastDeliveredEvent!!)
            return DispatchResult(
                httpStatus = 200,
                ok = true,
                taskId = taskId,
                status = STATUS_DELIVERED,
                alreadyDelivered = true,
            )
        }

        val rawTargetKind = optCleanString(req, "target_kind").lowercase(Locale.ROOT)
        val targetKind = when {
            rawTargetKind in ALLOWED_TARGET_KINDS -> rawTargetKind
            targetEntityId == "owner:transfer" -> "transfer"
            targetEntityId == "owner:inbox" -> "inbox"
            targetEntityId.startsWith("board:") -> "board"
            else -> "conversation"
        }

        val rawTargetMachine = optCleanString(req, "target_machine_id").takeIf { it.isNotEmpty() }
            ?: extractEntityMachineId(targetEntityId)
        if (rawTargetMachine != null && !RelayBridgeRouter.isValidMachineId(rawTargetMachine)) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "INVALID_TARGET_MACHINE",
                errorMessage = "非法的目标机器标识",
            )
        }

        val targetTitle = optCleanString(req, "target_title").ifBlank {
            when (targetKind) {
                "transfer" -> "文件传输助手"
                "inbox" -> "猫猫收件箱"
                else -> targetEntityId
            }
        }
        val rawScope = optCleanString(req, "scope").lowercase(Locale.ROOT)
        val scope = if (targetKind == "transfer" || targetEntityId == "owner:transfer" || rawScope == "transfer") {
            "transfer"
        } else {
            "uploads"
        }

        val bodyText = if (req.has("body") && !req.isNull("body")) req.optString("body", "") else ""
        val inReplyTo = optCleanString(req, "in_reply_to").takeIf { it.isNotEmpty() }
        val recipientsJson = req.optJSONArray("recipients")?.takeIf { it.length() > 0 }?.toString()
        val mentionsJson = req.optJSONArray("mentions")?.takeIf { it.length() > 0 }?.toString()
        val contextRefsJson = sanitizeContextRefsArray(req.optJSONArray("context_refs"))?.takeIf { it.length() > 0 }?.toString()
        val bundleRefJson = req.optJSONObject("bundle_ref")?.toString()
        val deliveryMode = optCleanString(req, "delivery_mode").takeIf { it.isNotEmpty() }
        val metaJson = sanitizeMetaObject(req.optJSONObject("meta"))?.toString()

        val vault = vaultProvider()
            ?: return DispatchResult(
                httpStatus = 503,
                ok = false,
                errorCode = "OUTBOX_VAULT_UNAVAILABLE",
                errorMessage = "本地待发附件保险箱尚未初始化",
            )

        val attachmentsArr = req.optJSONArray("attachments")
        if (attachmentsArr != null && attachmentsArr.length() > MAX_ATTACHMENTS_PER_TASK) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "TOO_MANY_ATTACHMENTS",
                errorMessage = "单条消息附件数量不能超过 $MAX_ATTACHMENTS_PER_TASK 个",
            )
        }

        val parsedAttachments = ArrayList<AttachmentSpec>()
        if (attachmentsArr != null) {
            for (i in 0 until attachmentsArr.length()) {
                val item = attachmentsArr.optJSONObject(i) ?: continue
                val attId = optCleanString(item, "id").ifBlank { "att_$i" }
                val role = optCleanString(item, "role").ifBlank { "file" }
                val name = optCleanString(item, "name").ifBlank { "attachment_$i.bin" }
                val mimeType = optCleanString(item, "mime_type").ifBlank { "application/octet-stream" }
                val sizeBytes = item.optLong("size_bytes", 0L).coerceAtLeast(0L)
                val vaultId = optCleanString(item, "vault_id")
                val uploadedFileId = optCleanString(item, "uploaded_file_id").takeIf { it.isNotEmpty() }
                val uploadedByMachine = optCleanString(item, "uploaded_by_machine")
                    .takeIf { it.isNotEmpty() && RelayBridgeRouter.isValidMachineId(it) }
                val voiceMetaJson = item.optJSONObject("voice_meta")?.toString()

                val priorUploaded = if (uploadedFileId == null) priorFailedUploadsById[attId] else null
                val effectiveUploadedFileId = uploadedFileId ?: priorUploaded?.fileId?.takeIf { it.isNotBlank() }
                val effectiveUploadedByMachine = uploadedByMachine ?: priorUploaded?.handledByMachine
                val effectiveSizeBytes = if (sizeBytes > 0L) sizeBytes else (priorUploaded?.bytes ?: 0L)

                if (effectiveUploadedFileId == null) {
                    if (!NativeOutboxFileVault.isValidVaultId(vaultId)) {
                        return DispatchResult(
                            httpStatus = 400,
                            ok = false,
                            errorCode = "INVALID_VAULT_ID",
                            errorMessage = "附件「$name」缺少有效的本地保险箱标识",
                        )
                    }
                    val diskFile = vault.resolveDataFile(vaultId)
                    if (diskFile == null || !diskFile.isFile || diskFile.length() <= 0L) {
                        return DispatchResult(
                            httpStatus = 404,
                            ok = false,
                            errorCode = "VAULT_FILE_NOT_FOUND",
                            errorMessage = "附件「$name」本地暂存文件不存在，请重新选择",
                        )
                    }
                    parsedAttachments.add(
                        AttachmentSpec(
                            id = attId,
                            role = role,
                            name = name,
                            mimeType = mimeType,
                            sizeBytes = diskFile.length(),
                            vaultId = vaultId,
                            uploadedFileId = null,
                            uploadedByMachine = null,
                            uploadedBytes = 0L,
                            voiceMetaJson = voiceMetaJson,
                        )
                    )
                } else {
                    parsedAttachments.add(
                        AttachmentSpec(
                            id = attId,
                            role = role,
                            name = name,
                            mimeType = mimeType,
                            sizeBytes = effectiveSizeBytes,
                            vaultId = vaultId,
                            uploadedFileId = effectiveUploadedFileId,
                            uploadedByMachine = effectiveUploadedByMachine,
                            uploadedBytes = effectiveSizeBytes,
                            voiceMetaJson = voiceMetaJson,
                        )
                    )
                }
            }
        }

        if (parsedAttachments.isEmpty() && bodyText.trim().isEmpty()) {
            return DispatchResult(
                httpStatus = 400,
                ok = false,
                errorCode = "EMPTY_MESSAGE",
                errorMessage = "消息正文与附件不能同时为空",
            )
        }

        val nowMs = nowMsProvider()
        var existingEventToEmit: String? = null
        var snapshotToPost: NotificationSnapshot? = null
        var newTaskEventToEmit: String? = null

        synchronized(stateLock) {
            val existing = tasksById[taskId]
            if (existing != null) {
                if (existing.status == STATUS_RUNNING) {
                    return DispatchResult(
                        httpStatus = 202,
                        ok = true,
                        taskId = taskId,
                        status = STATUS_RUNNING,
                    )
                }
                if (existing.status == STATUS_DELIVERED) {
                    existingEventToEmit = buildTaskUpdateEventJsonLocked(existing)
                    // Emit outside lock below
                }
            }
            if (existingEventToEmit == null) {
                // Preserve already-uploaded checkpoints from a prior failed run of the same task_id
                // if the caller didn't already carry them in the request payload.
                if (existing != null && existing.status == STATUS_FAILED && existing.uploadedFiles.isNotEmpty()) {
                    val prevById = existing.uploadedFiles.associateBy { it.id }
                    for (idx in parsedAttachments.indices) {
                        val att = parsedAttachments[idx]
                        if (att.uploadedFileId == null) {
                            val prev = prevById[att.id]
                            if (prev != null && prev.fileId.isNotBlank()) {
                                parsedAttachments[idx] = att.copy(
                                    uploadedFileId = prev.fileId,
                                    uploadedByMachine = prev.handledByMachine,
                                    uploadedBytes = if (att.sizeBytes > 0L) att.sizeBytes else prev.bytes,
                                )
                            }
                        }
                    }
                }

                val totalBytes = parsedAttachments.sumOf { it.sizeBytes.coerceAtLeast(0L) }
                val preUploadedBytes = parsedAttachments
                    .filter { it.uploadedFileId != null }
                    .sumOf { it.sizeBytes.coerceAtLeast(0L) }
                val firstFileName = parsedAttachments.firstOrNull()?.name ?: targetTitle

                val record = TaskRecord(
                    taskId = taskId,
                    dedupeKey = dedupeKey,
                    targetEntityId = targetEntityId,
                    targetKind = targetKind,
                    targetMachineId = rawTargetMachine,
                    targetTitle = targetTitle,
                    scope = scope,
                    body = bodyText,
                    inReplyTo = inReplyTo,
                    recipientsJson = recipientsJson,
                    mentionsJson = mentionsJson,
                    contextRefsJson = contextRefsJson,
                    bundleRefJson = bundleRefJson,
                    deliveryMode = deliveryMode,
                    metaJson = metaJson,
                    authHeader = authHeader?.trim()?.takeIf { it.isNotEmpty() },
                    attachments = parsedAttachments,
                    status = STATUS_RUNNING,
                    handledByMachine = parsedAttachments.firstNotNullOfOrNull { it.uploadedByMachine } ?: rawTargetMachine,
                    uploadedBytesAggregate = preUploadedBytes,
                    totalBytesAggregate = totalBytes,
                    currentFileName = firstFileName,
                    currentPhase = "init",
                    updatedAtMs = nowMs,
                )
                for (att in parsedAttachments) {
                    if (att.uploadedFileId != null) {
                        record.uploadedFiles.add(
                            UploadedFileRecord(
                                id = att.id,
                                fileId = att.uploadedFileId,
                                name = att.name,
                                bytes = att.sizeBytes,
                                mimeType = att.mimeType,
                                handledByMachine = att.uploadedByMachine,
                            )
                        )
                    }
                }

                tasksById[taskId] = record
                activeCancels[taskId] = record.cancelFlag
                val q = entityQueues.getOrPut(targetEntityId) { ArrayDeque() }
                if (!q.contains(taskId)) {
                    q.addLast(taskId)
                }
                pruneAndPersistLocked()
                newTaskEventToEmit = buildTaskUpdateEventJsonLocked(record)
                snapshotToPost = buildNotificationSnapshotLocked()
                pumpScheduleLocked()
            }
        }

        if (existingEventToEmit != null) {
            safeEmitRealtime(existingEventToEmit!!)
            return DispatchResult(
                httpStatus = 200,
                ok = true,
                taskId = taskId,
                status = STATUS_DELIVERED,
                alreadyDelivered = true,
            )
        }

        newTaskEventToEmit?.let { safeEmitRealtime(it) }
        snapshotToPost?.let { safeNotifySnapshot(it) }

        CatLinkDiagLogger.log(
            "INFO",
            "BgUpload",
            "Dispatched task=$taskId entity=$targetEntityId files=${parsedAttachments.size} totalBytes=${parsedAttachments.sumOf { it.sizeBytes }}"
        )
        return DispatchResult(
            httpStatus = 202,
            ok = true,
            taskId = taskId,
            status = STATUS_RUNNING,
        )
    }

    fun listTasksJson(): String {
        val arr = JSONArray()
        synchronized(stateLock) {
            for (task in tasksById.values) {
                arr.put(taskToPublicJsonLocked(task))
            }
        }
        return JSONObject()
            .put("ok", true)
            .put("data", JSONObject().put("tasks", arr))
            .toString()
    }

    fun cancelTask(taskId: String): Boolean {
        val cleanId = taskId.trim()
        if (cleanId.isEmpty()) return false
        var eventToEmit: String? = null
        var snapshotToPost: NotificationSnapshot? = null
        var terminalNotice: TerminalNotice? = null
        val vaultsToDelete = ArrayList<String>()
        var cancelled = false

        synchronized(stateLock) {
            val task = tasksById[cleanId] ?: return false
            if (task.status != STATUS_RUNNING) {
                return false
            }
            cancelled = true
            activeCancels[cleanId]?.set(true)

            // If still queued (not yet picked by a worker), finalize cancellation immediately.
            val q = entityQueues[task.targetEntityId]
            val removedFromQueue = q != null && q.remove(cleanId)
            if (q != null && q.isEmpty()) {
                entityQueues.remove(task.targetEntityId)
            }
            if (removedFromQueue) {
                activeCancels.remove(cleanId)
                task.status = STATUS_CANCELLED
                task.currentPhase = "cancelled"
                task.errorCode = "UPLOAD_CANCELLED"
                task.errorMessage = "上传已取消"
                task.updatedAtMs = nowMsProvider()
                collectDeletableVaultIdsLocked(task, vaultsToDelete)
                pruneAndPersistLocked()
                eventToEmit = buildTaskUpdateEventJsonLocked(task)
                snapshotToPost = buildNotificationSnapshotLocked()
                terminalNotice = buildTerminalNoticeLocked(task)
            }
        }

        deleteVaultFilesQuietly(vaultsToDelete)
        eventToEmit?.let { safeEmitRealtime(it) }
        snapshotToPost?.let { safeNotifySnapshot(it) }
        terminalNotice?.let { safeNotifyTerminal(it) }
        return cancelled
    }

    fun cancelAllActive(): Int {
        val ids = synchronized(stateLock) {
            tasksById.values.filter { it.status == STATUS_RUNNING }.map { it.taskId }
        }
        var count = 0
        for (id in ids) {
            if (cancelTask(id)) count++
        }
        return count
    }

    fun ackTask(taskId: String): Boolean {
        val cleanId = taskId.trim()
        if (cleanId.isEmpty()) return false
        synchronized(stateLock) {
            val task = tasksById[cleanId] ?: return false
            if (task.status == STATUS_RUNNING) {
                return false
            }
            tasksById.remove(cleanId)
            pruneAndPersistLocked()
            return true
        }
    }

    fun shutdown() {
        if (!isShutdown.compareAndSet(false, true)) return
        val ids = synchronized(stateLock) {
            activeCancels.values.forEach { it.set(true) }
            entityQueues.clear()
            tasksById.values.filter { it.status == STATUS_RUNNING }.map { it.taskId }
        }
        if (ids.isNotEmpty()) {
            CatLinkDiagLogger.log("INFO", "BgUpload", "Shutting down with ${ids.size} active background upload(s)")
        }
        executor.shutdownNow()
        try {
            executor.awaitTermination(2, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        safeNotifySnapshot(NotificationSnapshot(activeCount = 0))
    }

    // ---- Internal Scheduling & Execution ----

    private fun pumpScheduleLocked() {
        if (isShutdown.get()) return
        val cap = maxConcurrentTasks.coerceIn(1, 4)
        while (runningEntities.size < cap) {
            var chosenEntity: String? = null
            var chosenTaskId: String? = null
            val iter = entityQueues.entries.iterator()
            while (iter.hasNext()) {
                val (eid, q) = iter.next()
                if (q.isEmpty()) {
                    iter.remove()
                    continue
                }
                if (runningEntities.contains(eid)) continue
                chosenEntity = eid
                chosenTaskId = q.removeFirst()
                if (q.isEmpty()) {
                    iter.remove()
                }
                break
            }
            if (chosenEntity == null || chosenTaskId == null) break
            val runRecord = tasksById[chosenTaskId]
            if (runRecord == null || runRecord.status != STATUS_RUNNING) continue
            runningEntities.add(chosenEntity)
            val entityIdCopy = chosenEntity
            val taskIdCopy = chosenTaskId
            val recordCancelFlag = runRecord.cancelFlag
            try {
                executor.submit(Runnable {
                    try {
                        executeTask(runRecord)
                    } finally {
                        val nextSnapshot: NotificationSnapshot?
                        synchronized(stateLock) {
                            runningEntities.remove(entityIdCopy)
                            if (activeCancels[taskIdCopy] === recordCancelFlag) {
                                activeCancels.remove(taskIdCopy)
                            }
                            pumpScheduleLocked()
                            nextSnapshot = buildNotificationSnapshotLocked()
                        }
                        nextSnapshot?.let { safeNotifySnapshot(it) }
                    }
                })
            } catch (submitErr: Throwable) {
                runningEntities.remove(entityIdCopy)
                if (activeCancels[taskIdCopy] === recordCancelFlag) {
                    activeCancels.remove(taskIdCopy)
                }
                if (tasksById[taskIdCopy] === runRecord && runRecord.status == STATUS_RUNNING) {
                    runRecord.status = STATUS_FAILED
                    runRecord.currentPhase = "error"
                    runRecord.errorStatus = 503
                    runRecord.errorCode = "BG_EXECUTOR_REJECTED"
                    runRecord.errorMessage = submitErr.message?.takeIf { it.isNotBlank() } ?: "后台上传队列繁忙，请稍后重试"
                    runRecord.updatedAtMs = nowMsProvider()
                    pruneAndPersistLocked()
                }
                break
            }
        }
    }

    private fun executeTask(runRecord: TaskRecord) {
        val taskId = runRecord.taskId
        val cancelFlag = runRecord.cancelFlag
        val snapshotCopy: TaskRecord
        synchronized(stateLock) {
            val task = tasksById[taskId]
            if (task !== runRecord || task.status != STATUS_RUNNING) return
            activeCancels[taskId] = cancelFlag
            snapshotCopy = task
        }

        if (cancelFlag.get() || isShutdown.get()) {
            finalizeCancelled(taskId, runRecord)
            return
        }

        val vault = vaultProvider()
        val transport = transportProvider()
        if (vault == null || transport == null) {
            finalizeFailed(
                taskId = taskId,
                errorStatus = 503,
                errorCode = "BG_TRANSPORT_UNAVAILABLE",
                errorMessage = "后台传输服务暂未就绪，请稍后重试",
                clearUploadedCheckpoints = false,
                expectedRecord = runRecord,
            )
            return
        }

        val fixedTargetMachine = extractEntityMachineId(snapshotCopy.targetEntityId)
            ?: if (snapshotCopy.targetKind == "conversation" || snapshotCopy.targetKind == "board") {
                snapshotCopy.targetMachineId
            } else {
                null
            }

        var uploadedFileNotFoundRetries = 0
        while (uploadedFileNotFoundRetries <= 1) {
            if (cancelFlag.get() || isShutdown.get()) {
                finalizeCancelled(taskId, runRecord)
                return
            }

            // Determine sticky batch machine
            var batchMachine: String? = fixedTargetMachine
            val existingAttachments = synchronized(stateLock) {
                val cur = tasksById[taskId]
                if (cur !== runRecord) return
                cur.attachments.toList()
            }
            val priorMachines = existingAttachments.mapNotNull { it.uploadedByMachine?.trim()?.takeIf { m -> m.isNotEmpty() } }.toSet()
            if (priorMachines.size > 1 || (priorMachines.size == 1 && fixedTargetMachine != null && priorMachines.first() != fixedTargetMachine)) {
                resetUploadedCheckpoints(taskId)
            } else if (priorMachines.size == 1) {
                batchMachine = priorMachines.first()
            }

            val totalAttachments = existingAttachments.size
            val totalAllBytes = existingAttachments.sumOf { it.sizeBytes.coerceAtLeast(0L) }

            // Stage 1: Sequentially upload pending attachments (chunked engine itself parallelizes 3 parts per file)
            for (idx in existingAttachments.indices) {
                if (cancelFlag.get() || isShutdown.get()) {
                    finalizeCancelled(taskId, runRecord)
                    return
                }
                val att = synchronized(stateLock) {
                    val cur = tasksById[taskId]
                    if (cur !== runRecord) null else cur.attachments.getOrNull(idx)
                } ?: continue
                if (!att.uploadedFileId.isNullOrBlank()) {
                    continue
                }

                val dataFile = vault.resolveDataFile(att.vaultId)
                val meta = vault.getMeta(att.vaultId)
                if (dataFile == null || !dataFile.isFile || dataFile.length() <= 0L) {
                    finalizeFailed(
                        taskId = taskId,
                        errorStatus = 404,
                        errorCode = "VAULT_FILE_NOT_FOUND",
                        errorMessage = "本地暂存文件「${att.name}」已失效，请重新发送",
                        clearUploadedCheckpoints = false,
                        expectedRecord = runRecord,
                    )
                    return
                }

                val priorCompletedBytes = synchronized(stateLock) {
                    val t = tasksById[taskId]
                    if (t !== runRecord) 0L
                    else t.attachments.filterIndexed { i, a -> i != idx && !a.uploadedFileId.isNullOrBlank() }
                        .sumOf { it.sizeBytes.coerceAtLeast(0L) }
                }

                val clientUploadId = "vault_${att.vaultId}"
                val includeThumb = att.role != "voice" && isImageMime(att.mimeType)

                val uploadOutcome = try {
                    transport.uploadVaultFile(
                        vault = vault,
                        vaultId = att.vaultId,
                        dataFile = dataFile,
                        fileName = att.name,
                        mimeType = att.mimeType,
                        fileSha256 = meta?.sha256?.takeIf { it.length == 64 },
                        scope = snapshotCopy.scope,
                        pinnedMachine = batchMachine,
                        clientUploadId = clientUploadId,
                        authHeader = snapshotCopy.authHeader,
                        includeThumb = includeThumb,
                        outboxItemId = taskId,
                        entityId = snapshotCopy.targetEntityId,
                        fileIndex = idx + 1,
                        fileCount = totalAttachments,
                        cancelFlag = cancelFlag,
                        onProgress = { ev ->
                            handleUploadProgress(
                                taskId = taskId,
                                priorCompletedBytes = priorCompletedBytes,
                                totalAllBytes = totalAllBytes,
                                event = ev,
                            )
                        },
                    )
                } catch (_: ChunkedTransferEngine.CancelledException) {
                    finalizeCancelled(taskId, runRecord)
                    return
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    if (cancelFlag.get() || isShutdown.get()) {
                        finalizeCancelled(taskId, runRecord)
                        return
                    }
                    finalizeFailed(
                        taskId = taskId,
                        errorStatus = 502,
                        errorCode = "BG_UPLOAD_EXCEPTION",
                        errorMessage = t.message?.takeIf { it.isNotBlank() } ?: "后台上传中断，网络恢复后可断点续传",
                        clearUploadedCheckpoints = false,
                        expectedRecord = runRecord,
                    )
                    return
                }

                if (cancelFlag.get() || isShutdown.get() || uploadOutcome.errorStatus == 499 || uploadOutcome.errorCode == "UPLOAD_CANCELLED") {
                    finalizeCancelled(taskId, runRecord)
                    return
                }

                if (uploadOutcome.errorStatus != null) {
                    val clearCheckpoints = uploadOutcome.errorCode == "TARGET_MACHINE_OFFLINE" ||
                        uploadOutcome.errorCode == "NO_ONLINE_BRIDGE"
                    finalizeFailed(
                        taskId = taskId,
                        errorStatus = uploadOutcome.errorStatus,
                        errorCode = uploadOutcome.errorCode ?: "UPLOAD_FAILED",
                        errorMessage = uploadOutcome.errorMessage ?: "附件上传失败",
                        clearUploadedCheckpoints = clearCheckpoints,
                        expectedRecord = runRecord,
                    )
                    return
                }

                val resp = uploadOutcome.response
                if (resp == null || resp.status !in 200..299) {
                    val errStatus = resp?.status ?: 502
                    val errCode = extractErrorCode(resp?.bodyJson) ?: "UPLOAD_HTTP_$errStatus"
                    val errMsg = extractErrorMessage(resp?.bodyJson) ?: "附件上传失败 (HTTP $errStatus)"
                    val clearCheckpoints = errCode == "TARGET_MACHINE_OFFLINE" || errCode == "NO_ONLINE_BRIDGE"
                    finalizeFailed(
                        taskId = taskId,
                        errorStatus = errStatus,
                        errorCode = errCode,
                        errorMessage = errMsg,
                        clearUploadedCheckpoints = clearCheckpoints,
                        expectedRecord = runRecord,
                    )
                    return
                }

                val uploadedFileId = extractUploadDataField(resp.bodyJson, "file_id")
                if (uploadedFileId.isNullOrBlank()) {
                    finalizeFailed(
                        taskId = taskId,
                        errorStatus = 502,
                        errorCode = "UPLOAD_MISSING_FILE_ID",
                        errorMessage = "服务端上传回包缺少 file_id",
                        clearUploadedCheckpoints = false,
                        expectedRecord = runRecord,
                    )
                    return
                }

                val handledMachine = resp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }
                    ?: extractUploadDataField(resp.bodyJson, "handled_by_machine")
                    ?: extractUploadDataField(resp.bodyJson, "handled_machine")
                    ?: batchMachine
                if (!handledMachine.isNullOrBlank()) {
                    batchMachine = handledMachine
                }

                val uploadedBytes = extractUploadDataLong(resp.bodyJson, "bytes") ?: dataFile.length()
                val uploadedMime = extractUploadDataField(resp.bodyJson, "mime_type") ?: att.mimeType
                val uploadedName = extractUploadDataField(resp.bodyJson, "name") ?: att.name

                recordAttachmentUploaded(
                    taskId = taskId,
                    attIndex = idx,
                    attId = att.id,
                    fileId = uploadedFileId,
                    name = uploadedName,
                    bytes = uploadedBytes,
                    mimeType = uploadedMime,
                    handledByMachine = handledMachine,
                )
            }

            if (cancelFlag.get() || isShutdown.get()) {
                finalizeCancelled(taskId, runRecord)
                return
            }

            // Stage 2: Dispatch final message or board post directly in native background thread
            updateDispatchingPhase(taskId, totalAllBytes, totalAttachments)

            val taskForSend = synchronized(stateLock) {
                val cur = tasksById[taskId]
                if (cur === runRecord && cur.status == STATUS_RUNNING) cur else null
            } ?: return
            val sendResp = try {
                if (taskForSend.targetKind == "board") {
                    dispatchBoardPost(taskForSend, transport, batchMachine, cancelFlag)
                } else {
                    dispatchStandardMessage(taskForSend, transport, batchMachine)
                }
            } catch (_: ChunkedTransferEngine.CancelledException) {
                finalizeCancelled(taskId, runRecord)
                return
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                if (cancelFlag.get() || isShutdown.get()) {
                    finalizeCancelled(taskId, runRecord)
                    return
                }
                finalizeFailed(
                    taskId = taskId,
                    errorStatus = 502,
                    errorCode = "MESSAGE_DISPATCH_FAILED",
                    errorMessage = t.message?.takeIf { it.isNotBlank() } ?: "附件已传完，发送消息时网络波动，点重试秒发",
                    clearUploadedCheckpoints = false,
                    expectedRecord = runRecord,
                )
                return
            }

            val respStatus = sendResp.status
            val errCode = extractErrorCode(sendResp.bodyJson)
            val errMsg = extractErrorMessage(sendResp.bodyJson)

            if (respStatus in 200..299 || isDuplicateAlreadyDelivered(respStatus, errCode, errMsg)) {
                val handledMachine = sendResp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }
                    ?: batchMachine
                val (msgJson, postJson) = extractDeliveredPayload(sendResp.bodyJson, taskForSend.targetKind == "board")
                finalizeDelivered(
                    taskId = taskId,
                    handledByMachine = handledMachine,
                    messageJson = msgJson,
                    postJson = postJson,
                    expectedRecord = runRecord,
                )
                return
            }

            if (cancelFlag.get() || isShutdown.get()) {
                finalizeCancelled(taskId, runRecord)
                return
            }

            if ((respStatus == 400 || respStatus == 404) &&
                (errCode == "UPLOADED_FILE_NOT_FOUND" || errCode == "FILE_NOT_FOUND")
            ) {
                resetUploadedCheckpoints(taskId)
                if (uploadedFileNotFoundRetries < 1) {
                    uploadedFileNotFoundRetries += 1
                    continue
                }
            }

            val clearOnOffline = errCode == "TARGET_MACHINE_OFFLINE" || errCode == "NO_ONLINE_BRIDGE"
            finalizeFailed(
                taskId = taskId,
                errorStatus = respStatus,
                errorCode = errCode ?: "SEND_HTTP_$respStatus",
                errorMessage = errMsg ?: "发送消息失败 (HTTP $respStatus)",
                clearUploadedCheckpoints = clearOnOffline,
                expectedRecord = runRecord,
            )
            return
        }
    }

    private fun dispatchStandardMessage(
        task: TaskRecord,
        transport: Transport,
        batchMachine: String?,
    ): RpcHttpResponse {
        val wireTargetEntity = if (task.targetEntityId == "owner:inbox") "P_owner" else task.targetEntityId
        val payload = JSONObject()
            .put("target_entity", wireTargetEntity)
            .put("body", task.body)
            .put("dedupe_key", task.dedupeKey)
            .put("origin_kind", "human_owner")

        if (!task.inReplyTo.isNullOrBlank()) {
            payload.put("in_reply_to", task.inReplyTo)
        }
        if (!task.recipientsJson.isNullOrBlank()) {
            try {
                payload.put("recipients", JSONArray(task.recipientsJson))
            } catch (_: Exception) {
            }
        }
        if (!task.contextRefsJson.isNullOrBlank()) {
            try {
                payload.put("context_refs", JSONArray(task.contextRefsJson))
            } catch (_: Exception) {
            }
        }
        if (!task.bundleRefJson.isNullOrBlank()) {
            try {
                payload.put("bundle_ref", JSONObject(task.bundleRefJson))
            } catch (_: Exception) {
            }
        }
        if (!task.deliveryMode.isNullOrBlank()) {
            payload.put("delivery_mode", task.deliveryMode)
        }

        val fileIds = JSONArray()
        for (att in task.attachments) {
            val fid = att.uploadedFileId?.trim()
            if (!fid.isNullOrEmpty()) {
                fileIds.put(fid)
            }
        }
        if (fileIds.length() > 0) {
            payload.put("file_ids", fileIds)
        }

        val effectiveMeta = buildEffectiveMeta(task)
        if (effectiveMeta != null && effectiveMeta.length() > 0) {
            payload.put("meta", effectiveMeta)
            val clientTs = effectiveMeta.optLong("client_created_at_ms", 0L)
            if (clientTs >= 1_577_836_800_000L) {
                payload.put("client_created_at_ms", clientTs)
            }
        }

        return transport.sendJsonRequest(
            method = "POST",
            path = "/api/v1/messages",
            bodyJson = payload.toString(),
            authHeader = task.authHeader,
            pinnedMachine = batchMachine ?: task.targetMachineId,
            timeoutMs = 25_000L,
        )
    }

    private fun dispatchBoardPost(
        task: TaskRecord,
        transport: Transport,
        batchMachine: String?,
        cancelFlag: AtomicBoolean,
    ): RpcHttpResponse {
        val coords = parseBoardCoords(task.targetEntityId, task.targetMachineId)
            ?: return RpcHttpResponse(
                status = 400,
                bodyJson = """{"ok":false,"error_code":"INVALID_BOARD_TARGET","error_message":"交流板目标地址无效"}""",
            )
        val (machineId, boardId) = coords
        val encodedMachine = urlEncodeSegment(machineId)
        val encodedBoard = urlEncodeSegment(boardId)

        var mentionsArr: JSONArray? = if (!task.mentionsJson.isNullOrBlank()) {
            try {
                JSONArray(task.mentionsJson)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        if (mentionsArr != null && containsAllMention(mentionsArr)) {
            val expanded = expandBoardMembersBestEffort(
                transport = transport,
                machineId = machineId,
                boardId = boardId,
                authHeader = task.authHeader,
                pinnedMachine = batchMachine ?: machineId,
            )
            if (cancelFlag.get() || isShutdown.get()) {
                throw ChunkedTransferEngine.CancelledException()
            }
            if (expanded.isEmpty()) {
                return RpcHttpResponse(
                    status = 503,
                    bodyJson = """{"ok":false,"error_code":"BOARD_MEMBERS_UNAVAILABLE","error_message":"暂未获取到交流板成员列表，保留 @all 待重试"}""",
                )
            }
            mentionsArr = mergeExpandedMentions(mentionsArr, expanded)
        }

        val payload = JSONObject()
            .put("body", task.body)
            .put("client_post_id", task.dedupeKey)

        if (mentionsArr != null && mentionsArr.length() > 0) {
            payload.put("mentions", mentionsArr)
        }
        val fileIds = JSONArray()
        for (att in task.attachments) {
            val fid = att.uploadedFileId?.trim()
            if (!fid.isNullOrEmpty()) {
                fileIds.put(fid)
            }
        }
        if (fileIds.length() > 0) {
            payload.put("file_ids", fileIds)
        }
        if (!task.contextRefsJson.isNullOrBlank()) {
            try {
                payload.put("context_refs", JSONArray(task.contextRefsJson))
            } catch (_: Exception) {
            }
        }
        val effectiveMeta = buildEffectiveMeta(task)
        if (effectiveMeta != null && effectiveMeta.length() > 0) {
            payload.put("meta", effectiveMeta)
            val clientTs = effectiveMeta.optLong("client_created_at_ms", 0L)
            if (clientTs >= 1_577_836_800_000L) {
                payload.put("client_created_at_ms", clientTs)
            }
        }

        return transport.sendJsonRequest(
            method = "POST",
            path = "/api/v1/boards/$encodedMachine/$encodedBoard/posts",
            bodyJson = payload.toString(),
            authHeader = task.authHeader,
            pinnedMachine = batchMachine ?: machineId,
            timeoutMs = 25_000L,
        )
    }

    private fun expandBoardMembersBestEffort(
        transport: Transport,
        machineId: String,
        boardId: String,
        authHeader: String?,
        pinnedMachine: String?,
    ): List<String> {
        return try {
            val resp = transport.sendJsonRequest(
                method = "GET",
                path = "/api/v1/boards/${urlEncodeSegment(machineId)}/${urlEncodeSegment(boardId)}/members",
                bodyJson = null,
                authHeader = authHeader,
                pinnedMachine = pinnedMachine,
                timeoutMs = 8_000L,
            )
            if (resp.status !in 200..299) return emptyList()
            val root = JSONObject(resp.bodyJson)
            val data = root.optJSONObject("data") ?: root
            val arr = data.optJSONArray("members") ?: data.optJSONArray("items") ?: return emptyList()
            val out = ArrayList<String>()
            val inactiveStates = setOf("unsubscribed", "left", "removed", "inactive", "kicked")
            for (i in 0 until arr.length()) {
                val item = arr.opt(i)
                val memberId = when (item) {
                    is String -> item.trim()
                    is JSONObject -> {
                        val st = optCleanString(item, "status")
                            .ifBlank { optCleanString(item, "state") }
                            .lowercase(Locale.ROOT)
                        if (st in inactiveStates || item.optBoolean("active", true) == false) {
                            ""
                        } else {
                            optCleanString(item, "member_key")
                                .ifBlank { optCleanString(item, "entity_id") }
                                .ifBlank { optCleanString(item, "member_id") }
                                .ifBlank { optCleanString(item, "agent_id") }
                                .ifBlank { optCleanString(item, "id") }
                                .ifBlank { optCleanString(item, "name") }
                        }
                    }
                    else -> ""
                }
                val lower = memberId.lowercase(Locale.ROOT)
                val isOwnerPseudo = lower == "owner-catlink" || lower == "p_owner" || lower == "owner" || lower == "all"
                if (memberId.isNotEmpty() && !isOwnerPseudo && !out.contains(memberId)) {
                    out.add(memberId)
                }
            }
            out
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun buildEffectiveMeta(task: TaskRecord): JSONObject? {
        val baseMeta = if (!task.metaJson.isNullOrBlank()) {
            try {
                sanitizeMetaObject(JSONObject(task.metaJson)) ?: JSONObject()
            } catch (_: Exception) {
                JSONObject()
            }
        } else {
            JSONObject()
        }

        val voiceAtt = task.attachments.firstOrNull { it.role == "voice" && !it.uploadedFileId.isNullOrBlank() }
        if (voiceAtt != null) {
            val prevVoice = baseMeta.optJSONObject("voice") ?: JSONObject()
            val voiceMeta = voiceAtt.voiceMetaJson?.let {
                try {
                    JSONObject(it)
                } catch (_: Exception) {
                    null
                }
            }
            val merged = JSONObject(prevVoice.toString())
            merged.put("file_id", voiceAtt.uploadedFileId)
            merged.put("name", optCleanString(voiceMeta, "name").ifBlank { voiceAtt.name })
            merged.put("mime_type", optCleanString(voiceMeta, "mime_type").ifBlank { voiceAtt.mimeType })
            val durMs = voiceMeta?.optLong("duration_ms", 0L)?.takeIf { it > 0L }
                ?: prevVoice.optLong("duration_ms", 0L).takeIf { it > 0L }
                ?: 1000L
            merged.put("duration_ms", durMs)
            merged.put("bytes", voiceAtt.uploadedBytes.takeIf { it > 0L } ?: voiceAtt.sizeBytes)
            baseMeta.put("voice", merged)
        }

        return if (baseMeta.length() > 0) baseMeta else null
    }

    private fun handleUploadProgress(
        taskId: String,
        priorCompletedBytes: Long,
        totalAllBytes: Long,
        event: ChunkedTransferEngine.ProgressEvent,
    ) {
        val enrichedEvent = ChunkedTransferEngine.ProgressEvent(
            clientUploadId = event.clientUploadId,
            fileName = event.fileName,
            uploadedBytes = event.uploadedBytes,
            totalBytes = event.totalBytes,
            confirmedParts = event.confirmedParts,
            totalParts = event.totalParts,
            speedBps = event.speedBps,
            transport = event.transport,
            phase = event.phase,
            outboxItemId = taskId,
            entityId = event.entityId,
            fileIndex = event.fileIndex,
            fileCount = event.fileCount,
        )
        val snapshot: NotificationSnapshot?
        val enrichedJson = enrichedEvent.toRealtimeEventJson()
        val dataJsonStr = enrichedEvent.toDataJson().toString()

        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (task.status != STATUS_RUNNING) return
            task.uploadedBytesAggregate = (priorCompletedBytes + event.uploadedBytes)
                .coerceIn(0L, maxOf(totalAllBytes, event.totalBytes))
            task.totalBytesAggregate = maxOf(totalAllBytes, event.totalBytes)
            task.currentFileName = event.fileName
            task.currentSpeedBps = event.speedBps
            task.currentConfirmedParts = event.confirmedParts
            task.currentTotalParts = event.totalParts
            task.currentTransport = event.transport
            task.currentPhase = event.phase
            task.currentFileIndex = event.fileIndex
            task.progressJson = dataJsonStr
            task.updatedAtMs = nowMsProvider()
            snapshot = buildNotificationSnapshotLocked()
        }

        safeEmitRealtime(enrichedJson)
        snapshot?.let { safeNotifySnapshot(it) }
    }

    private fun recordAttachmentUploaded(
        taskId: String,
        attIndex: Int,
        attId: String,
        fileId: String,
        name: String,
        bytes: Long,
        mimeType: String,
        handledByMachine: String?,
    ) {
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (attIndex in task.attachments.indices) {
                val prev = task.attachments[attIndex]
                task.attachments[attIndex] = prev.copy(
                    uploadedFileId = fileId,
                    uploadedByMachine = handledByMachine,
                    uploadedBytes = bytes,
                )
            }
            if (!handledByMachine.isNullOrBlank()) {
                task.handledByMachine = handledByMachine
            }
            task.uploadedFiles.removeAll { it.id == attId }
            task.uploadedFiles.add(
                UploadedFileRecord(
                    id = attId,
                    fileId = fileId,
                    name = name,
                    bytes = bytes,
                    mimeType = mimeType,
                    handledByMachine = handledByMachine,
                )
            )
            task.uploadedBytesAggregate = task.attachments
                .filter { !it.uploadedFileId.isNullOrBlank() }
                .sumOf { it.sizeBytes.coerceAtLeast(0L) }
                .coerceAtMost(task.totalBytesAggregate)
            task.updatedAtMs = nowMsProvider()
            pruneAndPersistLocked()
        }
    }

    private fun resetUploadedCheckpoints(taskId: String) {
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            for (i in task.attachments.indices) {
                val att = task.attachments[i]
                if (att.vaultId.isNotBlank()) {
                    task.attachments[i] = att.copy(
                        uploadedFileId = null,
                        uploadedByMachine = null,
                        uploadedBytes = 0L,
                    )
                }
            }
            task.uploadedFiles.clear()
            task.uploadedBytesAggregate = 0L
            task.updatedAtMs = nowMsProvider()
            pruneAndPersistLocked()
        }
    }

    private fun updateDispatchingPhase(taskId: String, totalBytes: Long, fileCount: Int) {
        val snapshot: NotificationSnapshot?
        val progressEvJson: String?
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (task.status != STATUS_RUNNING) return
            task.uploadedBytesAggregate = totalBytes
            task.currentPhase = "dispatching"
            task.updatedAtMs = nowMsProvider()
            val ev = ChunkedTransferEngine.ProgressEvent(
                clientUploadId = "task_$taskId",
                fileName = task.currentFileName.ifBlank { task.targetTitle },
                uploadedBytes = totalBytes,
                totalBytes = totalBytes,
                confirmedParts = task.currentTotalParts.coerceAtLeast(1),
                totalParts = task.currentTotalParts.coerceAtLeast(1),
                speedBps = 0L,
                transport = task.currentTransport,
                phase = "completing",
                outboxItemId = taskId,
                entityId = task.targetEntityId,
                fileIndex = fileCount.coerceAtLeast(1),
                fileCount = fileCount.coerceAtLeast(1),
            )
            task.progressJson = ev.toDataJson().toString()
            progressEvJson = ev.toRealtimeEventJson()
            snapshot = buildNotificationSnapshotLocked()
        }
        progressEvJson?.let { safeEmitRealtime(it) }
        snapshot?.let { safeNotifySnapshot(it) }
    }

    private fun finalizeDelivered(
        taskId: String,
        handledByMachine: String?,
        messageJson: String?,
        postJson: String?,
        expectedRecord: TaskRecord? = null,
    ) {
        val vaultsToDelete = ArrayList<String>()
        val eventToEmit: String?
        val snapshotToPost: NotificationSnapshot?
        val terminalNotice: TerminalNotice?
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (expectedRecord != null && task !== expectedRecord) return
            if (task.status == STATUS_CANCELLED || task.status == STATUS_DELIVERED) return
            task.status = STATUS_DELIVERED
            task.currentPhase = "done"
            task.uploadedBytesAggregate = task.totalBytesAggregate
            if (!handledByMachine.isNullOrBlank()) {
                task.handledByMachine = handledByMachine
            }
            task.messageJson = messageJson
            task.postJson = postJson
            task.errorStatus = null
            task.errorCode = null
            task.errorMessage = null
            task.updatedAtMs = nowMsProvider()
            collectDeletableVaultIdsLocked(task, vaultsToDelete)
            pruneAndPersistLocked()
            eventToEmit = buildTaskUpdateEventJsonLocked(task)
            snapshotToPost = buildNotificationSnapshotLocked()
            terminalNotice = buildTerminalNoticeLocked(task)
        }
        deleteVaultFilesQuietly(vaultsToDelete)
        eventToEmit?.let { safeEmitRealtime(it) }
        snapshotToPost?.let { safeNotifySnapshot(it) }
        terminalNotice?.let { safeNotifyTerminal(it) }
        CatLinkDiagLogger.log("INFO", "BgUpload", "Delivered task=$taskId handledBy=${handledByMachine ?: "-"}")
    }

    private fun finalizeFailed(
        taskId: String,
        errorStatus: Int?,
        errorCode: String?,
        errorMessage: String,
        clearUploadedCheckpoints: Boolean,
        expectedRecord: TaskRecord? = null,
    ) {
        val eventToEmit: String?
        val snapshotToPost: NotificationSnapshot?
        val terminalNotice: TerminalNotice?
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (expectedRecord != null && task !== expectedRecord) return
            if (task.status == STATUS_CANCELLED || task.status == STATUS_DELIVERED) return
            if (clearUploadedCheckpoints) {
                for (i in task.attachments.indices) {
                    val att = task.attachments[i]
                    if (att.vaultId.isNotBlank()) {
                        task.attachments[i] = att.copy(
                            uploadedFileId = null,
                            uploadedByMachine = null,
                            uploadedBytes = 0L,
                        )
                    }
                }
                task.uploadedFiles.clear()
                task.uploadedBytesAggregate = 0L
            }
            task.status = STATUS_FAILED
            task.currentPhase = "error"
            task.errorStatus = errorStatus
            task.errorCode = errorCode
            task.errorMessage = errorMessage
            task.updatedAtMs = nowMsProvider()
            pruneAndPersistLocked()
            eventToEmit = buildTaskUpdateEventJsonLocked(task)
            snapshotToPost = buildNotificationSnapshotLocked()
            terminalNotice = buildTerminalNoticeLocked(task)
        }
        eventToEmit?.let { safeEmitRealtime(it) }
        snapshotToPost?.let { safeNotifySnapshot(it) }
        terminalNotice?.let { safeNotifyTerminal(it) }
        CatLinkDiagLogger.log("WARN", "BgUpload", "Failed task=$taskId status=$errorStatus code=$errorCode msg=$errorMessage")
    }

    private fun finalizeCancelled(taskId: String, expectedRecord: TaskRecord? = null) {
        val vaultsToDelete = ArrayList<String>()
        val eventToEmit: String?
        val snapshotToPost: NotificationSnapshot?
        val terminalNotice: TerminalNotice?
        synchronized(stateLock) {
            val task = tasksById[taskId] ?: return
            if (expectedRecord != null && task !== expectedRecord) return
            if (task.status == STATUS_CANCELLED || task.status == STATUS_DELIVERED) return
            task.status = STATUS_CANCELLED
            task.currentPhase = "cancelled"
            task.errorStatus = 499
            task.errorCode = "UPLOAD_CANCELLED"
            task.errorMessage = "上传已取消"
            task.updatedAtMs = nowMsProvider()
            collectDeletableVaultIdsLocked(task, vaultsToDelete)
            pruneAndPersistLocked()
            eventToEmit = buildTaskUpdateEventJsonLocked(task)
            snapshotToPost = buildNotificationSnapshotLocked()
            terminalNotice = buildTerminalNoticeLocked(task)
        }
        deleteVaultFilesQuietly(vaultsToDelete)
        eventToEmit?.let { safeEmitRealtime(it) }
        snapshotToPost?.let { safeNotifySnapshot(it) }
        terminalNotice?.let { safeNotifyTerminal(it) }
        CatLinkDiagLogger.log("INFO", "BgUpload", "Cancelled task=$taskId")
    }

    private fun collectDeletableVaultIdsLocked(task: TaskRecord, out: MutableList<String>) {
        for (att in task.attachments) {
            val vid = att.vaultId.trim()
            if (vid.isEmpty()) continue
            val referencedElsewhere = tasksById.values.any { other ->
                other.taskId != task.taskId &&
                    (other.status == STATUS_RUNNING || other.status == STATUS_FAILED) &&
                    other.attachments.any { it.vaultId == vid }
            }
            if (!referencedElsewhere && !out.contains(vid)) {
                out.add(vid)
            }
        }
    }

    private fun deleteVaultFilesQuietly(vaultIds: List<String>) {
        if (vaultIds.isEmpty()) return
        val vault = vaultProvider() ?: return
        for (vid in vaultIds) {
            try {
                vault.delete(vid)
            } catch (_: Throwable) {
            }
        }
    }

    private fun buildNotificationSnapshotLocked(): NotificationSnapshot {
        val active = tasksById.values.filter { it.status == STATUS_RUNNING }
        if (active.isEmpty()) {
            return NotificationSnapshot(activeCount = 0)
        }
        // Prefer the task currently actively uploading/completing/dispatching over queued ones
        val primary = active.firstOrNull { runningEntities.contains(it.targetEntityId) } ?: active.first()
        val aggUploaded = active.sumOf { it.uploadedBytesAggregate.coerceAtLeast(0L) }
        val aggTotal = active.sumOf { it.totalBytesAggregate.coerceAtLeast(0L) }
        val aggSpeed = active
            .filter { runningEntities.contains(it.targetEntityId) }
            .sumOf { it.currentSpeedBps.coerceAtLeast(0L) }
        val pct = if (aggTotal > 0L) {
            ((aggUploaded * 100L) / aggTotal).toInt().coerceIn(0, 100)
        } else {
            0
        }
        return NotificationSnapshot(
            activeCount = active.size,
            primaryTaskId = primary.taskId,
            primaryEntityId = primary.targetEntityId,
            primaryTargetTitle = primary.targetTitle,
            primaryFileName = primary.currentFileName.ifBlank { primary.attachments.firstOrNull()?.name ?: primary.targetTitle },
            uploadedBytes = aggUploaded,
            totalBytes = aggTotal,
            percent = pct,
            speedBps = aggSpeed,
            confirmedParts = primary.currentConfirmedParts,
            totalParts = primary.currentTotalParts,
            transport = primary.currentTransport,
            phase = primary.currentPhase,
            fileIndex = primary.currentFileIndex,
            fileCount = primary.attachments.size.coerceAtLeast(1),
        )
    }

    private fun buildTerminalNoticeLocked(task: TaskRecord): TerminalNotice {
        val remaining = tasksById.values.count { it.status == STATUS_RUNNING }
        return TerminalNotice(
            taskId = task.taskId,
            targetEntityId = task.targetEntityId,
            targetTitle = task.targetTitle,
            primaryFileName = task.attachments.firstOrNull()?.name ?: task.targetTitle,
            fileCount = task.attachments.size,
            status = task.status,
            errorMessage = task.errorMessage,
            remainingActiveCount = remaining,
        )
    }

    private fun taskToPublicJsonLocked(task: TaskRecord): JSONObject {
        val obj = JSONObject()
            .put("task_id", task.taskId)
            .put("dedupe_key", task.dedupeKey)
            .put("target_entity_id", task.targetEntityId)
            .put("target_title", task.targetTitle)
            .put("status", task.status)
            .put("updated_at_ms", task.updatedAtMs)
        val handledMachine = task.handledByMachine
        if (!handledMachine.isNullOrBlank()) {
            obj.put("handled_by_machine", handledMachine)
        }
        val uploadedArr = JSONArray()
        for (uf in task.uploadedFiles) {
            val uo = JSONObject()
                .put("id", uf.id)
                .put("file_id", uf.fileId)
                .put("name", uf.name)
                .put("bytes", uf.bytes)
                .put("mime_type", uf.mimeType)
            val ufMachine = uf.handledByMachine
            if (!ufMachine.isNullOrBlank()) {
                uo.put("handled_by_machine", ufMachine)
            }
            uploadedArr.put(uo)
        }
        obj.put("uploaded_files", uploadedArr)
        val msgJson = task.messageJson
        if (!msgJson.isNullOrBlank()) {
            try {
                obj.put("message", JSONObject(msgJson))
            } catch (_: Exception) {
            }
        }
        val postJson = task.postJson
        if (!postJson.isNullOrBlank()) {
            try {
                obj.put("post", JSONObject(postJson))
            } catch (_: Exception) {
            }
        }
        val errStatus = task.errorStatus
        if (errStatus != null) {
            obj.put("error_status", errStatus)
        }
        val errCode = task.errorCode
        if (!errCode.isNullOrBlank()) {
            obj.put("error_code", errCode)
        }
        val errMsg = task.errorMessage
        if (!errMsg.isNullOrBlank()) {
            obj.put("error_message", errMsg)
        }
        val progJson = task.progressJson
        if (!progJson.isNullOrBlank()) {
            try {
                obj.put("progress", JSONObject(progJson))
            } catch (_: Exception) {
            }
        }
        return obj
    }

    private fun buildTaskUpdateEventJsonLocked(task: TaskRecord): String {
        return JSONObject()
            .put("type", "outbox_bg_task_update")
            .put("data", taskToPublicJsonLocked(task))
            .toString()
    }

    // ---- Atomic Disk Persistence ----

    private fun loadPersistedStateOnBoot() {
        val stateFile = File(stateDir, STATE_FILE_NAME)
        if (!stateFile.isFile || stateFile.length() <= 0L) return
        val nowMs = nowMsProvider()
        var mutated = false
        try {
            val raw = stateFile.readText(Charsets.UTF_8)
            val root = JSONObject(raw)
            val arr = root.optJSONArray("tasks") ?: return
            synchronized(stateLock) {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val taskId = optCleanString(o, "task_id")
                    val targetEntityId = optCleanString(o, "target_entity_id")
                    if (taskId.isEmpty() || targetEntityId.isEmpty()) continue
                    var status = optCleanString(o, "status").ifBlank { STATUS_FAILED }
                    val updatedAtMs = o.optLong("updated_at_ms", 0L)
                    // Expire stale terminal records older than 24h
                    if (status != STATUS_RUNNING && updatedAtMs > 0L && nowMs - updatedAtMs > TERMINAL_TTL_MS) {
                        mutated = true
                        continue
                    }

                    val atts = ArrayList<AttachmentSpec>()
                    val attArr = o.optJSONArray("attachments")
                    if (attArr != null) {
                        for (j in 0 until attArr.length()) {
                            val ao = attArr.optJSONObject(j) ?: continue
                            atts.add(
                                AttachmentSpec(
                                    id = optCleanString(ao, "id").ifBlank { "att_$j" },
                                    role = optCleanString(ao, "role").ifBlank { "file" },
                                    name = optCleanString(ao, "name").ifBlank { "file.bin" },
                                    mimeType = optCleanString(ao, "mime_type").ifBlank { "application/octet-stream" },
                                    sizeBytes = ao.optLong("size_bytes", 0L).coerceAtLeast(0L),
                                    vaultId = optCleanString(ao, "vault_id"),
                                    uploadedFileId = optCleanString(ao, "uploaded_file_id").takeIf { it.isNotEmpty() },
                                    uploadedByMachine = optCleanString(ao, "uploaded_by_machine").takeIf { it.isNotEmpty() },
                                    uploadedBytes = ao.optLong("uploaded_bytes", 0L).coerceAtLeast(0L),
                                )
                            )
                        }
                    }

                    val uploadedFiles = ArrayList<UploadedFileRecord>()
                    val ufArr = o.optJSONArray("uploaded_files")
                    if (ufArr != null) {
                        for (j in 0 until ufArr.length()) {
                            val uo = ufArr.optJSONObject(j) ?: continue
                            val fid = optCleanString(uo, "file_id")
                            if (fid.isEmpty()) continue
                            uploadedFiles.add(
                                UploadedFileRecord(
                                    id = optCleanString(uo, "id").ifBlank { "att_$j" },
                                    fileId = fid,
                                    name = optCleanString(uo, "name"),
                                    bytes = uo.optLong("bytes", 0L).coerceAtLeast(0L),
                                    mimeType = optCleanString(uo, "mime_type").ifBlank { "application/octet-stream" },
                                    handledByMachine = optCleanString(uo, "handled_by_machine").takeIf { it.isNotEmpty() },
                                )
                            )
                        }
                    }

                    var errStatus = if (o.has("error_status") && !o.isNull("error_status")) o.optInt("error_status") else null
                    var errCode = optCleanString(o, "error_code").takeIf { it.isNotEmpty() }
                    var errMsg = optCleanString(o, "error_message").takeIf { it.isNotEmpty() }

                    // Cold-boot safety: any task marked `running` from a killed previous process is converted
                    // to `failed(PROCESS_RESTARTED)` so frontend reconciles and resumes cleanly without duplicates.
                    if (status == STATUS_RUNNING) {
                        status = STATUS_FAILED
                        errStatus = 503
                        errCode = "PROCESS_RESTARTED"
                        errMsg = "应用后台进程已重启，点重试可断点续传"
                        mutated = true
                    }

                    val rec = TaskRecord(
                        taskId = taskId,
                        dedupeKey = optCleanString(o, "dedupe_key").ifBlank { taskId },
                        targetEntityId = targetEntityId,
                        targetKind = optCleanString(o, "target_kind").ifBlank { "conversation" },
                        targetMachineId = optCleanString(o, "target_machine_id").takeIf { it.isNotEmpty() },
                        targetTitle = optCleanString(o, "target_title").ifBlank { targetEntityId },
                        scope = optCleanString(o, "scope").ifBlank { "uploads" },
                        body = "",
                        inReplyTo = null,
                        recipientsJson = null,
                        mentionsJson = null,
                        contextRefsJson = null,
                        bundleRefJson = null,
                        deliveryMode = null,
                        metaJson = null,
                        authHeader = null,
                        attachments = atts,
                        status = status,
                        handledByMachine = optCleanString(o, "handled_by_machine").takeIf { it.isNotEmpty() },
                        uploadedFiles = uploadedFiles,
                        messageJson = o.optJSONObject("message")?.toString(),
                        postJson = o.optJSONObject("post")?.toString(),
                        errorStatus = errStatus,
                        errorCode = errCode,
                        errorMessage = errMsg,
                        updatedAtMs = if (updatedAtMs > 0L) updatedAtMs else nowMs,
                    )
                    tasksById[taskId] = rec
                }
                if (mutated) {
                    pruneAndPersistLocked()
                }
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "BgUpload", "Failed loading persisted bg_tasks_state: ${t.javaClass.simpleName}")
        }
    }

    private fun pruneAndPersistLocked() {
        val nowMs = nowMsProvider()
        val expiredIds = tasksById.values
            .filter { it.status != STATUS_RUNNING && it.updatedAtMs > 0L && nowMs - it.updatedAtMs > TERMINAL_TTL_MS }
            .map { it.taskId }
        for (id in expiredIds) {
            tasksById.remove(id)
        }
        if (tasksById.size > MAX_PERSISTED_TASKS) {
            val excess = tasksById.size - MAX_PERSISTED_TASKS
            val candidates = tasksById.values
                .filter { it.status != STATUS_RUNNING }
                .sortedBy { it.updatedAtMs }
                .take(excess)
                .map { it.taskId }
            for (id in candidates) {
                tasksById.remove(id)
            }
        }
        persistStateFileLocked()
    }

    private fun persistStateFileLocked() {
        try {
            if (!stateDir.exists()) {
                stateDir.mkdirs()
            }
            val arr = JSONArray()
            for (task in tasksById.values) {
                val obj = taskToPublicJsonLocked(task)
                obj.put("target_kind", task.targetKind)
                obj.put("scope", task.scope)
                if (!task.targetMachineId.isNullOrBlank()) {
                    obj.put("target_machine_id", task.targetMachineId)
                }
                val attArr = JSONArray()
                for (att in task.attachments) {
                    val ao = JSONObject()
                        .put("id", att.id)
                        .put("role", att.role)
                        .put("name", att.name)
                        .put("mime_type", att.mimeType)
                        .put("size_bytes", att.sizeBytes)
                        .put("vault_id", att.vaultId)
                        .put("uploaded_bytes", att.uploadedBytes)
                    if (!att.uploadedFileId.isNullOrBlank()) ao.put("uploaded_file_id", att.uploadedFileId)
                    if (!att.uploadedByMachine.isNullOrBlank()) ao.put("uploaded_by_machine", att.uploadedByMachine)
                    attArr.put(ao)
                }
                obj.put("attachments", attArr)
                // Intentionally exclude authHeader and raw progress churn from disk state
                obj.remove("progress")
                arr.put(obj)
            }
            val payload = JSONObject()
                .put("version", 1)
                .put("saved_at_ms", nowMsProvider())
                .put("tasks", arr)
                .toString()
                .toByteArray(Charsets.UTF_8)

            val tmpFile = File(stateDir, "$STATE_FILE_NAME.tmp")
            val finalFile = File(stateDir, STATE_FILE_NAME)
            FileOutputStream(tmpFile).use { fos ->
                fos.write(payload)
                fos.flush()
                try {
                    fos.fd.sync()
                } catch (_: Throwable) {
                }
            }
            if (!tmpFile.renameTo(finalFile)) {
                if (finalFile.exists()) {
                    finalFile.delete()
                }
                if (!tmpFile.renameTo(finalFile)) {
                    throw IOException("Failed to rename $STATE_FILE_NAME.tmp")
                }
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "BgUpload", "Failed persisting bg_tasks_state: ${t.javaClass.simpleName}")
        }
    }

    private fun safeEmitRealtime(rawJson: String) {
        try {
            emitRealtimeEvent(rawJson)
        } catch (_: Throwable) {
        }
    }

    private fun safeNotifySnapshot(snapshot: NotificationSnapshot) {
        try {
            onNotificationSnapshot(snapshot)
        } catch (_: Throwable) {
        }
    }

    private fun safeNotifyTerminal(notice: TerminalNotice) {
        try {
            onTaskTerminal(notice)
        } catch (_: Throwable) {
        }
    }

    companion object {
        const val STATUS_RUNNING = "running"
        const val STATUS_DELIVERED = "delivered"
        const val STATUS_FAILED = "failed"
        const val STATUS_CANCELLED = "cancelled"

        private const val DEFAULT_MAX_CONCURRENT_TASKS = 2
        private const val MAX_ATTACHMENTS_PER_TASK = 32
        private const val MAX_PERSISTED_TASKS = 64
        private const val TERMINAL_TTL_MS = 24L * 60L * 60L * 1000L
        private const val STATE_FILE_NAME = "bg_tasks_state.json"

        private val SAFE_TASK_ID_RE = Regex("^[A-Za-z0-9._:-]{4,128}$")
        private val ALLOWED_TARGET_KINDS = setOf("conversation", "transfer", "board", "inbox")
        private val DUPLICATE_CODES = setOf(
            "DUPLICATE_POST",
            "DUPLICATE_MESSAGE",
            "ALREADY_EXISTS",
            "DUPLICATE_CLIENT_POST_ID",
        )

        fun isSocialEntityId(entityId: String?): Boolean {
            val lower = entityId?.trim()?.lowercase(Locale.ROOT).orEmpty()
            return lower.startsWith("dm:") ||
                lower.startsWith("room:") ||
                lower.startsWith("u:") ||
                lower.startsWith("u_")
        }

        internal fun extractEntityMachineId(entityId: String): String? {
            val trimmed = entityId.trim()
            if (trimmed.startsWith("conv:") || trimmed.startsWith("board:")) {
                val parts = trimmed.split(':')
                if (parts.size >= 3) {
                    val candidate = parts[1].trim()
                    if (RelayBridgeRouter.isValidMachineId(candidate)) return candidate
                }
            }
            return null
        }

        internal fun parseBoardCoords(entityId: String, fallbackMachine: String?): Pair<String, String>? {
            val trimmed = entityId.trim()
            if (!trimmed.startsWith("board:")) return null
            val parts = trimmed.split(':')
            if (parts.size >= 3) {
                val m = parts[1].trim().ifBlank { fallbackMachine.orEmpty().trim() }
                val b = parts.subList(2, parts.size).joinToString(":").trim()
                if (m.isNotEmpty() && b.isNotEmpty()) return m to b
            }
            return null
        }

        private fun isImageMime(mimeType: String?): Boolean =
            mimeType?.trim()?.lowercase(Locale.ROOT)?.startsWith("image/") == true

        private fun optCleanString(obj: JSONObject?, key: String): String {
            if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
            return obj.optString(key, "").trim()
        }

        private fun urlEncodeSegment(raw: String): String = try {
            URLEncoder.encode(raw, "UTF-8").replace("+", "%20")
        } catch (_: Exception) {
            raw
        }

        private fun sanitizeContextRefsArray(arr: JSONArray?): JSONArray? {
            if (arr == null) return null
            val out = JSONArray()
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val copy = JSONObject(item.toString())
                copy.remove("preview_items")
                out.put(copy)
            }
            return out
        }

        private fun sanitizeMetaObject(meta: JSONObject?): JSONObject? {
            if (meta == null) return null
            val copy = JSONObject(meta.toString())
            val refs = copy.optJSONArray("context_refs")
            if (refs != null) {
                copy.put("context_refs", sanitizeContextRefsArray(refs))
            }
            return copy
        }

        private fun containsAllMention(arr: JSONArray): Boolean {
            for (i in 0 until arr.length()) {
                val clean = arr.optString(i, "").trim().lowercase(Locale.ROOT)
                if (clean == "all" || clean == "@all") return true
            }
            return false
        }

        private fun mergeExpandedMentions(rawArr: JSONArray, expanded: List<String>): JSONArray {
            val seen = LinkedHashSet<String>()
            for (i in 0 until rawArr.length()) {
                val tok = rawArr.optString(i, "").trim()
                if (tok.isEmpty()) continue
                val lower = tok.lowercase(Locale.ROOT)
                if (lower == "all" || lower == "@all") {
                    for (m in expanded) {
                        val cm = m.trim()
                        if (cm.isNotEmpty()) seen.add(cm)
                    }
                } else {
                    seen.add(tok)
                }
            }
            val out = JSONArray()
            for (s in seen) out.put(s)
            return out
        }

        private fun extractErrorCode(bodyJson: String?): String? {
            if (bodyJson.isNullOrBlank()) return null
            return try {
                optCleanString(JSONObject(bodyJson), "error_code")
                    .uppercase(Locale.ROOT)
                    .takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
        }

        private fun extractErrorMessage(bodyJson: String?): String? {
            if (bodyJson.isNullOrBlank()) return null
            return try {
                val obj = JSONObject(bodyJson)
                optCleanString(obj, "error_message")
                    .ifBlank { optCleanString(obj, "message") }
                    .takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
        }

        private fun isDuplicateAlreadyDelivered(status: Int, code: String?, message: String?): Boolean {
            if (code != null && code in DUPLICATE_CODES) return true
            if (status == 409) {
                val text = "${code.orEmpty()} ${message.orEmpty()}".lowercase(Locale.ROOT)
                if (text.contains("duplicate") || text.contains("already_exists") || text.contains("already exists")) {
                    return true
                }
            }
            return false
        }

        private fun extractUploadDataField(bodyJson: String, field: String): String? {
            return try {
                val root = JSONObject(bodyJson)
                if (!root.optBoolean("ok", true)) return null
                val data = root.optJSONObject("data") ?: root
                optCleanString(data, field).takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
        }

        private fun extractUploadDataLong(bodyJson: String, field: String): Long? {
            return try {
                val root = JSONObject(bodyJson)
                if (!root.optBoolean("ok", true)) return null
                val data = root.optJSONObject("data") ?: root
                if (!data.has(field) || data.isNull(field)) return null
                data.optLong(field, -1L).takeIf { it >= 0L }
            } catch (_: Exception) {
                null
            }
        }

        private fun extractDeliveredPayload(bodyJson: String, isBoard: Boolean): Pair<String?, String?> {
            return try {
                val root = JSONObject(bodyJson)
                val data = root.optJSONObject("data") ?: root
                if (isBoard) {
                    val post = data.optJSONObject("post") ?: root.optJSONObject("post")
                    null to post?.toString()
                } else {
                    val msg = data.optJSONObject("message") ?: root.optJSONObject("message")
                    msg?.toString() to null
                }
            } catch (_: Exception) {
                null to null
            }
        }
    }
}
