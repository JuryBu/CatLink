package io.github.jurybu.catlink

import org.json.JSONObject

enum class BackgroundEventDisposition {
    BUFFER_REPLAY,
    MARK_REFRESH_ONLY,
    PASSTHROUGH,
}

/**
 * Thread-safe bounded buffer for realtime events arriving while the Android WebView is paused
 * in the background or still loading/reloading its HTML document.
 *
 * Instead of permanently dropping incoming messages/state updates or waking a paused WebView
 * (which causes stale lists and queued HTTP_TIMEOUT avalanches upon resume), WebView-bound
 * realtime events are classified, deduplicated, and replayed synchronously once foregrounded
 * and web-ready, right before `app_resumed` is emitted.
 *
 * Native listeners (e.g. `RemoteSessionActivity` privacy-loss alerts) are registered on a
 * separate channel and bypass this buffer so native security alerts are never delayed.
 */
class BackgroundEventBuffer(
    private val maxEvents: Int = MAX_EVENTS,
    private val maxTotalBytes: Int = MAX_TOTAL_BYTES,
    private val maxSingleEventBytes: Int = MAX_SINGLE_EVENT_BYTES,
) {
    init {
        require(maxEvents > 0) { "maxEvents must be positive" }
        require(maxTotalBytes > 0) { "maxTotalBytes must be positive" }
        require(maxSingleEventBytes > 0) { "maxSingleEventBytes must be positive" }
    }

    private val effectiveSingleEventCap = minOf(maxSingleEventBytes, maxTotalBytes)

    data class DrainResult(
        val events: List<String>,
        val overflowed: Boolean,
        val needsDirectoryRefresh: Boolean,
    )

    private data class BufferedItem(
        val rawJson: String,
        val bytes: Int,
        val dedupeKey: String?,
    )

    private val lock = Any()
    private val queue = ArrayDeque<BufferedItem>()
    private var totalBytes: Int = 0
    private var overflowed: Boolean = false
    private var needsDirectoryRefresh: Boolean = false

    fun record(rawJson: String): BackgroundEventDisposition {
        if (rawJson.isBlank()) return BackgroundEventDisposition.PASSTHROUGH
        val parsed = parseTypeAndRoot(rawJson) ?: return BackgroundEventDisposition.PASSTHROUGH
        val (evType, root) = parsed
        val disposition = classifyType(evType)
        if (disposition == BackgroundEventDisposition.PASSTHROUGH) {
            return disposition
        }
        synchronized(lock) {
            if (disposition == BackgroundEventDisposition.MARK_REFRESH_ONLY) {
                if (evType !in SILENT_DROP_IN_BG_TYPES) {
                    needsDirectoryRefresh = true
                }
                return disposition
            }
            val byteLen = rawJson.toByteArray(Charsets.UTF_8).size
            if (byteLen > effectiveSingleEventCap) {
                overflowed = true
                needsDirectoryRefresh = true
                // Fold oversized profile_sync or profile_avatars_updated into a tiny invalidation
                // signal so foreground resume always triggers a fresh pull without silent drop.
                if (evType == "profile_sync") {
                    val foldedJson = """{"type":"profile_sync_invalidated","data":{"reason":"bg_oversized_folded"}}"""
                    val foldedBytes = foldedJson.toByteArray(Charsets.UTF_8).size
                    if (foldedBytes <= effectiveSingleEventCap) {
                        val foldedKey = "profile_sync_invalidated"
                        val iter = queue.iterator()
                        while (iter.hasNext()) {
                            val existing = iter.next()
                            if (existing.dedupeKey == foldedKey || existing.dedupeKey == "profile_sync") {
                                totalBytes -= existing.bytes
                                iter.remove()
                            }
                        }
                        while (queue.isNotEmpty() && (queue.size >= maxEvents || totalBytes + foldedBytes > maxTotalBytes)) {
                            val evicted = queue.removeFirst()
                            totalBytes -= evicted.bytes
                        }
                        queue.addLast(BufferedItem(rawJson = foldedJson, bytes = foldedBytes, dedupeKey = foldedKey))
                        totalBytes += foldedBytes
                    }
                } else if (evType == "profile_avatars_updated") {
                    val dataObj = root.optJSONObject("data")
                    val updatedAtMs = dataObj?.optLong("updated_at_ms", 0L) ?: 0L
                    val foldedJson =
                        """{"type":"profile_avatars_updated","data":{"items":[],"updated_at_ms":$updatedAtMs,"bg_oversized_folded":true}}"""
                    val foldedBytes = foldedJson.toByteArray(Charsets.UTF_8).size
                    if (foldedBytes <= effectiveSingleEventCap) {
                        val foldedKey = "profile_avatars_updated_folded"
                        val iter = queue.iterator()
                        while (iter.hasNext()) {
                            val existing = iter.next()
                            if (existing.dedupeKey == foldedKey) {
                                totalBytes -= existing.bytes
                                iter.remove()
                            }
                        }
                        while (queue.isNotEmpty() && (queue.size >= maxEvents || totalBytes + foldedBytes > maxTotalBytes)) {
                            val evicted = queue.removeFirst()
                            totalBytes -= evicted.bytes
                        }
                        queue.addLast(BufferedItem(rawJson = foldedJson, bytes = foldedBytes, dedupeKey = foldedKey))
                        totalBytes += foldedBytes
                    }
                }
                return disposition
            }
            val key = extractDedupeKey(evType, root)
            if (key != null) {
                val iter = queue.iterator()
                while (iter.hasNext()) {
                    val existing = iter.next()
                    if (
                        existing.dedupeKey == key ||
                        (evType == "profile_sync" && existing.dedupeKey == "profile_sync_invalidated")
                    ) {
                        totalBytes -= existing.bytes
                        iter.remove()
                    }
                }
            }
            while (queue.isNotEmpty() && (queue.size >= maxEvents || totalBytes + byteLen > maxTotalBytes)) {
                val evicted = queue.removeFirst()
                totalBytes -= evicted.bytes
                overflowed = true
                needsDirectoryRefresh = true
            }
            queue.addLast(BufferedItem(rawJson = rawJson, bytes = byteLen, dedupeKey = key))
            totalBytes += byteLen
            if (evType in REFRESH_HINT_EVENT_TYPES) {
                needsDirectoryRefresh = true
            }
        }
        return disposition
    }

    fun markNeedsDirectoryRefresh() {
        synchronized(lock) {
            needsDirectoryRefresh = true
        }
    }

    fun drain(): DrainResult = synchronized(lock) {
        if (queue.isEmpty() && !overflowed && !needsDirectoryRefresh) {
            return DrainResult(emptyList(), overflowed = false, needsDirectoryRefresh = false)
        }
        val out = ArrayList<String>(queue.size)
        for (item in queue) {
            out.add(item.rawJson)
        }
        val wasOverflowed = overflowed
        val wasNeedsRefresh = needsDirectoryRefresh || wasOverflowed
        queue.clear()
        totalBytes = 0
        overflowed = false
        needsDirectoryRefresh = false
        DrainResult(
            events = out,
            overflowed = wasOverflowed,
            needsDirectoryRefresh = wasNeedsRefresh,
        )
    }

    fun clear() {
        synchronized(lock) {
            queue.clear()
            totalBytes = 0
            overflowed = false
            needsDirectoryRefresh = false
        }
    }

    fun size(): Int = synchronized(lock) { queue.size }

    fun bufferedBytes(): Int = synchronized(lock) { totalBytes }

    companion object {
        const val MAX_EVENTS = 64
        const val MAX_TOTAL_BYTES = 256 * 1024
        const val MAX_SINGLE_EVENT_BYTES = 64 * 1024

        private val BUFFER_REPLAY_TYPES = setOf(
            "message",
            "owner_notification",
            "state_update",
            "read_sync",
            "conversation_pref_updated",
            "profile_sync",
            "profile_sync_invalidated",
            "profile_avatars_updated",
            "social_read_receipt",
            "social_receipt_updated",
            "social_message_recalled",
            "social_identity_updated",
            "social_profile_updated",
            "social_friend_updated",
            "social_friend_removed",
            "social_device_revoked",
            "social_presence_updated",
            "social_room_updated",
            "recovery_enroll_alert",
            "quota_warning",
            "array_status_updated",
            "domain_topology_updated",
            "connection_config_updated",
            "tenant_grant_updated",
            "tenant_kicked",
            "delegation_revoked",
            "remote_privacy_state",
            "outbox_bg_task_update",
            "attachment_cached",
        )

        /**
         * Events folded in background: `machine_presence` is a reconstructible authoritative
         * snapshot replayed live from `RelayPushService.replayStatusToUi()` + `app_resumed`, so
         * buffering an older copy would risk overwriting the fresher live state on resume.
         */
        private val MARK_REFRESH_ONLY_TYPES = setOf(
            "native_status",
            "directory_updated",
            "topology_updated",
            "drain_notice",
            "peer_presence",
            "machine_presence",
            "bridge_ready",
            "presence_update",
            "hello",
            "pong",
            "subscribed",
            "upload_progress",
            "attachment_progress",
        )

        private val SILENT_DROP_IN_BG_TYPES = setOf(
            "pong",
            "subscribed",
            "upload_progress",
            "attachment_progress",
        )

        private val REFRESH_HINT_EVENT_TYPES = setOf(
            "message",
            "owner_notification",
            "read_sync",
            "conversation_pref_updated",
            "profile_sync",
            "profile_sync_invalidated",
            "profile_avatars_updated",
            "social_friend_updated",
            "social_friend_removed",
            "social_room_updated",
            "array_status_updated",
            "domain_topology_updated",
            "connection_config_updated",
            "tenant_grant_updated",
            "tenant_kicked",
            "outbox_bg_task_update",
        )

        fun classify(rawJson: String): BackgroundEventDisposition {
            if (rawJson.isBlank()) return BackgroundEventDisposition.PASSTHROUGH
            val parsed = parseTypeAndRoot(rawJson) ?: return BackgroundEventDisposition.PASSTHROUGH
            return classifyType(parsed.first)
        }

        private fun classifyType(evType: String): BackgroundEventDisposition = when {
            evType in BUFFER_REPLAY_TYPES -> BackgroundEventDisposition.BUFFER_REPLAY
            evType in MARK_REFRESH_ONLY_TYPES -> BackgroundEventDisposition.MARK_REFRESH_ONLY
            else -> BackgroundEventDisposition.PASSTHROUGH
        }

        private fun optCleanString(obj: JSONObject?, key: String): String {
            if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
            return obj.optString(key, "").trim()
        }

        private fun parseTypeAndRoot(rawJson: String): Pair<String, JSONObject>? {
            return try {
                val root = JSONObject(rawJson)
                val evType = optCleanString(root, "type")
                if (evType.isEmpty()) null else evType to root
            } catch (_: Exception) {
                null
            }
        }

        private fun extractDedupeKey(evType: String, root: JSONObject): String? {
            val data = root.optJSONObject("data")
            return when (evType) {
                "message", "owner_notification" -> {
                    val msgId = optCleanString(data, "msg_id")
                    if (msgId.isNotEmpty()) "$evType:$msgId" else null
                }
                "state_update" -> {
                    val msgId = optCleanString(data, "msg_id")
                    if (msgId.isNotEmpty()) "state_update:$msgId" else null
                }
                "read_sync" -> {
                    val rawEid = optCleanString(data, "entity_id")
                    val eid = CatLinkNativeHelpers.normalizeNotificationEntityId(rawEid)
                    if (eid.isNotEmpty()) "read_sync:$eid" else null
                }
                "conversation_pref_updated" -> {
                    val eid = optCleanString(data, "entity_id")
                    if (eid.isNotEmpty()) "conversation_pref_updated:$eid" else null
                }
                "profile_sync",
                "profile_sync_invalidated",
                "social_identity_updated",
                "social_profile_updated",
                "array_status_updated",
                "domain_topology_updated",
                "connection_config_updated",
                "tenant_grant_updated",
                "tenant_kicked",
                "quota_warning" -> evType
                "social_read_receipt", "social_receipt_updated", "social_message_recalled" -> {
                    val eid = optCleanString(data, "entity_id")
                    val msgId = optCleanString(data, "msg_id")
                    if (eid.isNotEmpty() || msgId.isNotEmpty()) "$evType:$eid:$msgId" else null
                }
                "social_friend_updated", "social_friend_removed", "social_presence_updated" -> {
                    val peer = optCleanString(data, "peer_uid")
                        .ifEmpty { optCleanString(data, "uid") }
                        .ifEmpty { optCleanString(data, "entity_id") }
                    if (peer.isNotEmpty()) "$evType:$peer" else null
                }
                "social_room_updated" -> {
                    val roomId = optCleanString(data, "room_id")
                        .ifEmpty { optCleanString(data, "entity_id") }
                    if (roomId.isNotEmpty()) "social_room_updated:$roomId" else null
                }
                "remote_privacy_state" -> {
                    val mid = optCleanString(data, "machine_id")
                    if (mid.isNotEmpty()) "remote_privacy_state:$mid" else "remote_privacy_state"
                }
                "outbox_bg_task_update" -> {
                    val tid = optCleanString(data, "task_id")
                    if (tid.isNotEmpty()) "outbox_bg_task_update:$tid" else null
                }
                "attachment_cached" -> {
                    val key = optCleanString(data, "url").ifEmpty { optCleanString(data, "key") }
                    if (key.isNotEmpty()) "attachment_cached:$key" else null
                }
                else -> null
            }
        }
    }
}
