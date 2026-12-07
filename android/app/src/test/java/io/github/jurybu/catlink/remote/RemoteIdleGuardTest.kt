package io.github.jurybu.catlink.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteIdleGuardTest {

    private fun assertDelayEquals(expectedMs: Long, actualMs: Long?) {
        assertNotNull(actualMs)
        assertEquals(expectedMs, actualMs!!)
    }

    private class RecordingCallbacks : RemoteIdleGuard.Callbacks {
        val warnings = mutableListOf<Int>()
        var warningClearedCount = 0
        var idleTimeoutCount = 0
        var bgTimeoutCount = 0

        override fun onIdleWarning(remainingSec: Int) {
            warnings += remainingSec
        }

        override fun onIdleWarningCleared() {
            warningClearedCount++
        }

        override fun onIdleTimeout() {
            idleTimeoutCount++
        }

        override fun onBackgroundTimeout() {
            bgTimeoutCount++
        }
    }

    @Test
    fun normalizesIdleTimeoutAndBackgroundGraceBoundsStrictly() {
        assertEquals(0, RemoteIdleGuard.normalizeIdleTimeoutMin(0))
        assertEquals(0, RemoteIdleGuard.normalizeIdleTimeoutMin(-10))
        assertEquals(5, RemoteIdleGuard.normalizeIdleTimeoutMin(1))
        assertEquals(5, RemoteIdleGuard.normalizeIdleTimeoutMin(5))
        assertEquals(10, RemoteIdleGuard.normalizeIdleTimeoutMin(10))
        assertEquals(10, RemoteIdleGuard.normalizeIdleTimeoutMin(12))
        assertEquals(15, RemoteIdleGuard.normalizeIdleTimeoutMin(15))
        assertEquals(15, RemoteIdleGuard.normalizeIdleTimeoutMin(20))
        assertEquals(30, RemoteIdleGuard.normalizeIdleTimeoutMin(30))
        assertEquals(30, RemoteIdleGuard.normalizeIdleTimeoutMin(120))

        assertEquals(30, RemoteIdleGuard.normalizeBgGraceSec(0))
        assertEquals(30, RemoteIdleGuard.normalizeBgGraceSec(29))
        assertEquals(60, RemoteIdleGuard.normalizeBgGraceSec(60))
        assertEquals(600, RemoteIdleGuard.normalizeBgGraceSec(600))
        assertEquals(600, RemoteIdleGuard.normalizeBgGraceSec(1800))
    }

    @Test
    fun foregroundIdleEnters30sWarningCountdownAndFiresTimeoutOnce() {
        val cb = RecordingCallbacks()
        val t0 = 10_000L
        val guard = RemoteIdleGuard(
            idleTimeoutMin = 15,
            bgGraceSec = 60,
            initialNowMs = t0,
            callbacks = cb,
        )

        // Immediately at t0 -> exact delay to 30s warning boundary = 14m30s = 870_000ms
        val s0 = guard.evaluate(t0)
        assertFalse(s0.warningActive)
        assertFalse(s0.timedOut)
        assertDelayEquals(870_000L, s0.nextCheckDelayMs)
        assertTrue(cb.warnings.isEmpty())

        // 1ms before warning boundary -> still no warning
        val beforeWarn = guard.evaluate(t0 + 869_999L)
        assertFalse(beforeWarn.warningActive)
        assertDelayEquals(1L, beforeWarn.nextCheckDelayMs)
        assertTrue(cb.warnings.isEmpty())

        // Exact 30s warning boundary -> emits 30s warning and schedules 1000ms next check
        val warn30 = guard.evaluate(t0 + 870_000L)
        assertTrue(warn30.warningActive)
        assertEquals(30, warn30.warningRemainingSec)
        assertDelayEquals(1_000L, warn30.nextCheckDelayMs)
        assertEquals(listOf(30), cb.warnings)

        // Mid-second re-evaluation (29.4s left) still maps to 30s without duplicate callback
        val warn30Mid = guard.evaluate(t0 + 870_600L)
        assertEquals(30, warn30Mid.warningRemainingSec)
        assertDelayEquals(400L, warn30Mid.nextCheckDelayMs)
        assertEquals(listOf(30), cb.warnings)

        // Next second boundary -> emits 29s
        val warn29 = guard.evaluate(t0 + 871_000L)
        assertEquals(29, warn29.warningRemainingSec)
        assertEquals(listOf(30, 29), cb.warnings)

        // 500ms before timeout -> emits 1s and schedules exact 500ms delay
        val warn1 = guard.evaluate(t0 + 899_500L)
        assertEquals(1, warn1.warningRemainingSec)
        assertDelayEquals(500L, warn1.nextCheckDelayMs)
        assertEquals(listOf(30, 29, 1), cb.warnings)

        // Exact 15m timeout -> clears warning, triggers idle timeout once, stops scheduling
        val timedOut = guard.evaluate(t0 + 900_000L)
        assertTrue(timedOut.timedOut)
        assertFalse(timedOut.warningActive)
        assertNull(timedOut.nextCheckDelayMs)
        assertEquals(1, cb.warningClearedCount)
        assertEquals(1, cb.idleTimeoutCount)
        assertEquals(0, cb.bgTimeoutCount)

        // Subsequent evaluations remain idempotent
        val after = guard.evaluate(t0 + 960_000L)
        assertTrue(after.timedOut)
        assertNull(after.nextCheckDelayMs)
        assertEquals(1, cb.idleTimeoutCount)
    }

    @Test
    fun userActivityDuringWarningCancelsWarningAndResetsIdleDeadline() {
        val cb = RecordingCallbacks()
        val t0 = 5_000L
        val guard = RemoteIdleGuard(idleTimeoutMin = 5, bgGraceSec = 60, initialNowMs = t0, callbacks = cb)

        // 5m = 300s; enter warning at +275s (25s left)
        val warn = guard.evaluate(t0 + 275_000L)
        assertTrue(warn.warningActive)
        assertEquals(25, warn.warningRemainingSec)
        assertEquals(listOf(25), cb.warnings)

        // User touches screen at +280s -> immediately clears warning and resets 5m timer
        val actAt = t0 + 280_000L
        guard.recordUserActivity(actAt)
        assertFalse(guard.isWarningActive())
        assertEquals(1, cb.warningClearedCount)

        // Original deadline (+305s) must NOT fire timeout or warning anymore
        val afterOldDeadline = guard.evaluate(t0 + 305_000L)
        assertFalse(afterOldDeadline.warningActive)
        assertFalse(afterOldDeadline.timedOut)
        assertEquals(0, cb.idleTimeoutCount)

        // New warning starts at actAt + 270s
        val newWarn = guard.evaluate(actAt + 270_000L)
        assertTrue(newWarn.warningActive)
        assertEquals(30, newWarn.warningRemainingSec)
        assertEquals(listOf(25, 30), cb.warnings)
    }

    @Test
    fun backgroundGraceReleasesAfter60sAndCancelsCleanlyOnReturnForeground() {
        val cb = RecordingCallbacks()
        val t0 = 1_000L
        val guard = RemoteIdleGuard(idleTimeoutMin = 15, bgGraceSec = 60, initialNowMs = t0, callbacks = cb)

        // Enter background at t=20s
        guard.onEnterBackground(t0 + 20_000L)
        assertTrue(guard.isInBackground())

        // Duplicate onEnterBackground does not extend the grace deadline
        guard.onEnterBackground(t0 + 45_000L)
        val midBg = guard.evaluate(t0 + 50_000L)
        assertTrue(midBg.inBackground)
        assertFalse(midBg.timedOut)
        assertDelayEquals(30_000L, midBg.nextCheckDelayMs)
        assertEquals(0, cb.bgTimeoutCount)

        // Return to foreground at t=75s (55s in background < 60s) cancels countdown and counts as activity
        guard.onReturnForeground(t0 + 75_000L)
        assertFalse(guard.isInBackground())
        val backFg = guard.evaluate(t0 + 85_000L)
        assertFalse(backFg.timedOut)
        assertEquals(0, cb.bgTimeoutCount)

        // Enter background again at t=100s and stay past 60s -> triggers onBackgroundTimeout once
        guard.onEnterBackground(t0 + 100_000L)
        val bgExpired = guard.evaluate(t0 + 160_000L)
        assertTrue(bgExpired.timedOut)
        assertNull(bgExpired.nextCheckDelayMs)
        assertEquals(1, cb.bgTimeoutCount)
        assertEquals(0, cb.idleTimeoutCount)

        // Calling onReturnForeground after timeout does not revive or re-trigger
        guard.onReturnForeground(t0 + 165_000L)
        assertTrue(guard.isTimedOut())
        assertEquals(1, cb.bgTimeoutCount)
    }

    @Test
    fun disabledForegroundIdleStillEnforcesBackgroundAutoReleaseAndLiveUpdates() {
        val cb = RecordingCallbacks()
        val t0 = 0L
        val guard = RemoteIdleGuard(idleTimeoutMin = 0, bgGraceSec = 60, initialNowMs = t0, callbacks = cb)

        // Foreground idle disabled -> never warns or times out, schedules no timer
        val longFg = guard.evaluate(10_000_000L)
        assertFalse(longFg.warningActive)
        assertFalse(longFg.timedOut)
        assertNull(longFg.nextCheckDelayMs)
        assertEquals(0, cb.idleTimeoutCount)

        // Updating to 5m dynamically starts foreground tracking from now
        guard.updateIdleTimeoutMin(5, nowMs = 10_000_000L)
        assertEquals(5, guard.getIdleTimeoutMin())
        val warn = guard.evaluate(10_280_000L)
        assertTrue(warn.warningActive)
        assertEquals(20, warn.warningRemainingSec)

        // Disabling mid-warning clears the warning banner immediately
        guard.updateIdleTimeoutMin(0, nowMs = 10_281_000L)
        assertFalse(guard.isWarningActive())
        assertEquals(1, cb.warningClearedCount)

        // Entering background still releases PC after 60s even when foreground idle is disabled
        guard.onEnterBackground(10_300_000L)
        val bgDone = guard.evaluate(10_360_000L)
        assertTrue(bgDone.timedOut)
        assertEquals(1, cb.bgTimeoutCount)
        assertEquals(0, cb.idleTimeoutCount)
    }

    @Test
    fun enteringBackgroundClearsActiveForegroundWarningAndResetRestartsFresh() {
        val cb = RecordingCallbacks()
        val guard = RemoteIdleGuard(idleTimeoutMin = 5, bgGraceSec = 45, initialNowMs = 1_000L, callbacks = cb)

        // Enter warning in foreground
        guard.evaluate(281_000L)
        assertTrue(guard.isWarningActive())

        // Backgrounding clears foreground warning and switches to 45s bg grace
        guard.onEnterBackground(282_000L)
        assertFalse(guard.isWarningActive())
        assertEquals(1, cb.warningClearedCount)
        val bgSnap = guard.evaluate(300_000L)
        assertDelayEquals(27_000L, bgSnap.nextCheckDelayMs)

        // Guard handles non-monotonic timestamp gracefully without negative overflow
        val backwards = guard.evaluate(250_000L)
        assertFalse(backwards.timedOut)
        assertDelayEquals(45_000L, backwards.nextCheckDelayMs)

        // Reset restores clean foreground state for a switched session
        guard.reset(400_000L)
        assertFalse(guard.isInBackground())
        assertFalse(guard.isWarningActive())
        assertFalse(guard.isTimedOut())
        assertDelayEquals(270_000L, guard.evaluate(400_000L).nextCheckDelayMs)
    }
}
