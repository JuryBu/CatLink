package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

class BackgroundEventBufferTest {

    @Test
    fun classifiesReplayMarkRefreshAndPassthroughEvents() {
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"message","data":{"msg_id":"m1","body":"hi"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"owner_notification","data":{"msg_id":"n1"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"state_update","data":{"msg_id":"m1","stage":5}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"read_sync","data":{"entity_id":"conv:dev:1"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify("""{"type":"machine_presence","data":{"online_machines":["development"]}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify("""{"type":"hello","data":{"machine_id":"development"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"social_profile_updated","data":{"uid":"u_1"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.BUFFER_REPLAY,
            BackgroundEventBuffer.classify("""{"type":"social_friend_updated","data":{"peer_uid":"u_1"}}"""),
        )

        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify("""{"type":"native_status","data":{"connected":true}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify("""{"type":"directory_updated","data":{}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            BackgroundEventBuffer.classify("""{"type":"presence_update","data":{}}"""),
        )

        assertEquals(
            BackgroundEventDisposition.PASSTHROUGH,
            BackgroundEventBuffer.classify("""{"type":"request_client_logs","data":{"request_id":"d1"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.PASSTHROUGH,
            BackgroundEventBuffer.classify("""{"type":"open_entity","data":{"entity_id":"conv:dev:1"}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.PASSTHROUGH,
            BackgroundEventBuffer.classify("""{"type":"adb_state_changed","data":{}}"""),
        )
        assertEquals(
            BackgroundEventDisposition.PASSTHROUGH,
            BackgroundEventBuffer.classify("""{"type":"voice_permission_result","data":{"granted":true}}"""),
        )
    }

    @Test
    fun deduplicatesByKeyAndPreservesLatestOrderOnDrain() {
        val buf = BackgroundEventBuffer()
        val msg1Old = """{"type":"message","data":{"msg_id":"m_1","body":"v1"}}"""
        val msg2 = """{"type":"message","data":{"msg_id":"m_2","body":"second"}}"""
        val msg1New = """{"type":"message","data":{"msg_id":"m_1","body":"v2"}}"""
        val presOld = """{"type":"machine_presence","data":{"online_machines":["training"]}}"""
        val readOld = """{"type":"read_sync","data":{"entity_id":"P_owner","seq":1}}"""
        val readNew = """{"type":"read_sync","data":{"entity_id":"owner:inbox","seq":2}}"""
        val nullMsg1 = """{"type":"message","data":{"msg_id":null,"body":"no_id_1"}}"""
        val nullMsg2 = """{"type":"message","data":{"msg_id":null,"body":"no_id_2"}}"""

        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(msg1Old))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(msg2))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(msg1New))
        assertEquals(BackgroundEventDisposition.MARK_REFRESH_ONLY, buf.record(presOld))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(readOld))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(readNew))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(nullMsg1))
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(nullMsg2))

        assertEquals(5, buf.size())
        val drained = buf.drain()
        assertFalse(drained.overflowed)
        assertTrue(drained.needsDirectoryRefresh)
        assertEquals(listOf(msg2, msg1New, readNew, nullMsg1, nullMsg2), drained.events)

        // Second drain is atomically empty
        val second = buf.drain()
        assertTrue(second.events.isEmpty())
        assertFalse(second.overflowed)
        assertFalse(second.needsDirectoryRefresh)
        assertEquals(0, buf.bufferedBytes())
    }

    @Test
    fun markRefreshOnlySetsFlagWithoutQueuingEvents() {
        val buf = BackgroundEventBuffer()
        assertEquals(
            BackgroundEventDisposition.MARK_REFRESH_ONLY,
            buf.record("""{"type":"native_status","data":{"connected":false}}"""),
        )
        assertEquals(0, buf.size())
        val drained = buf.drain()
        assertTrue(drained.events.isEmpty())
        assertFalse(drained.overflowed)
        assertTrue(drained.needsDirectoryRefresh)
    }

    @Test
    fun enforcesMaxEventCountAndByteCapsWithOverflowFlag() {
        val buf = BackgroundEventBuffer(maxEvents = 4, maxTotalBytes = 1024, maxSingleEventBytes = 256)
        for (i in 1..6) {
            buf.record("""{"type":"message","data":{"msg_id":"m_$i","body":"msg_$i"}}""")
        }
        val drained = buf.drain()
        assertTrue(drained.overflowed)
        assertTrue(drained.needsDirectoryRefresh)
        assertEquals(4, drained.events.size)
        assertTrue(drained.events.first().contains("\"m_3\""))
        assertTrue(drained.events.last().contains("\"m_6\""))

        // Single oversized payload marks overflow without entering queue
        val huge = """{"type":"message","data":{"msg_id":"huge","body":"${"x".repeat(400)}"}}"""
        buf.record(huge)
        assertEquals(0, buf.size())
        val hugeDrain = buf.drain()
        assertTrue(hugeDrain.overflowed)
        assertTrue(hugeDrain.needsDirectoryRefresh)
        assertTrue(hugeDrain.events.isEmpty())
    }

    @Test
    fun concurrentRecordingAndDrainingRemainsConsistent() {
        val buf = BackgroundEventBuffer(maxEvents = 64, maxTotalBytes = 256 * 1024)
        val pool = Executors.newFixedThreadPool(4)
        val latch = CountDownLatch(4)
        try {
            for (t in 0 until 4) {
                pool.execute {
                    try {
                        for (i in 0 until 40) {
                            buf.record("""{"type":"message","data":{"msg_id":"t${t}_$i","body":"hello"}}""")
                        }
                    } finally {
                        latch.countDown()
                    }
                }
            }
            latch.await()
        } finally {
            pool.shutdownNow()
        }
        val drained = buf.drain()
        assertEquals(64, drained.events.size)
        assertTrue(drained.overflowed)
        assertTrue(drained.needsDirectoryRefresh)
        assertEquals(0, buf.size())
        assertEquals(0, buf.bufferedBytes())
    }

    @Test
    fun foldsOversizedProfileSyncAndAvatarUpdatesIntoLightweightInvalidationMarkers() {
        val buf = BackgroundEventBuffer(maxEvents = 16, maxTotalBytes = 4096, maxSingleEventBytes = 256)
        val bigProfile = """{"type":"profile_sync","data":{"blob":"${"A".repeat(400)}"}}"""
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(bigProfile))
        val bigAvatarUpdate = """{"type":"profile_avatars_updated","data":{"updated_at_ms":1798000000000,"items":[{"entity_id":"conv:a","data_url":"data:image/webp;base64,${"B".repeat(300)}"}]}}"""
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(bigAvatarUpdate))
        val smallAvatarUpdate = """{"type":"profile_avatars_updated","data":{"items":[{"entity_id":"conv:b"}]}}"""
        assertEquals(BackgroundEventDisposition.BUFFER_REPLAY, buf.record(smallAvatarUpdate))

        val drained = buf.drain()
        assertTrue(drained.overflowed)
        assertTrue(drained.needsDirectoryRefresh)
        assertEquals(3, drained.events.size)
        assertTrue(drained.events[0].contains("\"type\":\"profile_sync_invalidated\""))
        assertTrue(drained.events[1].contains("\"bg_oversized_folded\":true"))
        assertEquals(smallAvatarUpdate, drained.events[2])
    }
}
