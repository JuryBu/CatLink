package io.github.jurybu.catlink.remote

import kotlin.math.abs

/**
 * Pure Kotlin idle and background auto-disconnect state machine for remote desktop sessions.
 *
 * Driven strictly by caller-supplied monotonic timestamps via [evaluate], with zero hidden
 * threads or Android View dependencies so every transition is deterministically unit-testable.
 *
 * Rules:
 * 1. Foreground idle auto-disconnect: supports 0 (disabled) or 5/10/15/30 minutes (default 15).
 *    Enters a 30-second countdown warning via [Callbacks.onIdleWarning] before calling
 *    [Callbacks.onIdleTimeout]. Any user interaction via [recordUserActivity] resets the timer
 *    and clears an active warning via [Callbacks.onIdleWarningCleared].
 * 2. Background / screen-off grace release: [onEnterBackground] starts a grace countdown
 *    (default 60s, clamped to 30..600s). [onReturnForeground] cancels it immediately and counts
 *    as user activity. Expiring while in background invokes [Callbacks.onBackgroundTimeout].
 */
class RemoteIdleGuard(
    idleTimeoutMin: Int = DEFAULT_IDLE_TIMEOUT_MIN,
    bgGraceSec: Int = DEFAULT_BG_GRACE_SEC,
    initialNowMs: Long = 0L,
    private val callbacks: Callbacks,
) {
    interface Callbacks {
        fun onIdleWarning(remainingSec: Int)
        fun onIdleWarningCleared()
        fun onIdleTimeout()
        fun onBackgroundTimeout()
    }

    data class Snapshot(
        val idleTimeoutMin: Int,
        val bgGraceSec: Int,
        val inBackground: Boolean,
        val warningActive: Boolean,
        val warningRemainingSec: Int,
        val timedOut: Boolean,
        val nextCheckDelayMs: Long?,
    )

    private var idleTimeoutMin: Int = normalizeIdleTimeoutMin(idleTimeoutMin)
    private var bgGraceSec: Int = normalizeBgGraceSec(bgGraceSec)
    private var lastActivityMs: Long = initialNowMs
    private var inBackground: Boolean = false
    private var backgroundSinceMs: Long = 0L
    private var warningActive: Boolean = false
    private var lastWarningSec: Int = -1
    private var timedOut: Boolean = false

    fun getIdleTimeoutMin(): Int = idleTimeoutMin

    fun getBgGraceSec(): Int = bgGraceSec

    fun isInBackground(): Boolean = inBackground

    fun isWarningActive(): Boolean = warningActive

    fun isTimedOut(): Boolean = timedOut

    fun recordUserActivity(nowMs: Long) {
        if (timedOut) return
        lastActivityMs = nowMs
        clearWarningIfNeeded()
    }

    fun updateIdleTimeoutMin(minutes: Int, nowMs: Long) {
        if (timedOut) return
        idleTimeoutMin = normalizeIdleTimeoutMin(minutes)
        lastActivityMs = nowMs
        clearWarningIfNeeded()
    }

    fun updateBgGraceSec(seconds: Int) {
        bgGraceSec = normalizeBgGraceSec(seconds)
    }

    fun onEnterBackground(nowMs: Long) {
        if (timedOut) return
        if (!inBackground) {
            inBackground = true
            backgroundSinceMs = nowMs
        }
        clearWarningIfNeeded()
    }

    fun onReturnForeground(nowMs: Long) {
        if (timedOut) return
        inBackground = false
        backgroundSinceMs = 0L
        recordUserActivity(nowMs)
    }

    fun reset(nowMs: Long) {
        timedOut = false
        inBackground = false
        backgroundSinceMs = 0L
        lastActivityMs = nowMs
        clearWarningIfNeeded()
    }

    /**
     * Evaluates idle and background deadlines at monotonic timestamp [nowMs] and returns a
     * [Snapshot] whose `nextCheckDelayMs` tells the caller the exact delay until the next state
     * change (or null when no timer is needed).
     */
    fun evaluate(nowMs: Long): Snapshot {
        if (timedOut) {
            return snapshot(nextCheckDelayMs = null)
        }

        if (inBackground) {
            val bgLimitMs = bgGraceSec * 1_000L
            val bgElapsedMs = (nowMs - backgroundSinceMs).coerceAtLeast(0L)
            val bgRemainingMs = bgLimitMs - bgElapsedMs
            if (bgRemainingMs <= 0L) {
                timedOut = true
                clearWarningIfNeeded()
                callbacks.onBackgroundTimeout()
                return snapshot(nextCheckDelayMs = null)
            }
            return snapshot(nextCheckDelayMs = bgRemainingMs.coerceAtLeast(1L))
        }

        if (idleTimeoutMin <= 0) {
            clearWarningIfNeeded()
            return snapshot(nextCheckDelayMs = null)
        }

        val idleLimitMs = idleTimeoutMin * 60_000L
        val idleElapsedMs = (nowMs - lastActivityMs).coerceAtLeast(0L)
        val remainingMs = idleLimitMs - idleElapsedMs
        if (remainingMs <= 0L) {
            timedOut = true
            clearWarningIfNeeded()
            callbacks.onIdleTimeout()
            return snapshot(nextCheckDelayMs = null)
        }

        val warningWindowMs = WARNING_WINDOW_SEC * 1_000L
        if (remainingMs <= warningWindowMs) {
            val remainingSec = ((remainingMs + 999L) / 1_000L).toInt().coerceIn(1, WARNING_WINDOW_SEC)
            if (!warningActive || remainingSec != lastWarningSec) {
                warningActive = true
                lastWarningSec = remainingSec
                callbacks.onIdleWarning(remainingSec)
            }
            val delayToNextBoundary = (remainingMs - (remainingSec - 1) * 1_000L).coerceIn(1L, 1_000L)
            return snapshot(nextCheckDelayMs = delayToNextBoundary)
        }

        clearWarningIfNeeded()
        val delayToWarning = (remainingMs - warningWindowMs).coerceAtLeast(1L)
        return snapshot(nextCheckDelayMs = delayToWarning)
    }

    private fun clearWarningIfNeeded() {
        if (warningActive) {
            warningActive = false
            lastWarningSec = -1
            callbacks.onIdleWarningCleared()
        } else {
            lastWarningSec = -1
        }
    }

    private fun snapshot(nextCheckDelayMs: Long?): Snapshot = Snapshot(
        idleTimeoutMin = idleTimeoutMin,
        bgGraceSec = bgGraceSec,
        inBackground = inBackground,
        warningActive = warningActive,
        warningRemainingSec = if (warningActive && lastWarningSec > 0) lastWarningSec else 0,
        timedOut = timedOut,
        nextCheckDelayMs = nextCheckDelayMs,
    )

    companion object {
        val ALLOWED_IDLE_TIMEOUT_MIN = listOf(0, 5, 10, 15, 30)
        const val DEFAULT_IDLE_TIMEOUT_MIN = 15
        const val WARNING_WINDOW_SEC = 30
        const val DEFAULT_BG_GRACE_SEC = 60
        const val MIN_BG_GRACE_SEC = 30
        const val MAX_BG_GRACE_SEC = 600

        fun normalizeIdleTimeoutMin(raw: Int): Int {
            if (raw <= 0) return 0
            return ALLOWED_IDLE_TIMEOUT_MIN
                .filter { it > 0 }
                .minByOrNull { abs(it - raw) }
                ?: DEFAULT_IDLE_TIMEOUT_MIN
        }

        fun normalizeBgGraceSec(raw: Int): Int =
            raw.coerceIn(MIN_BG_GRACE_SEC, MAX_BG_GRACE_SEC)
    }
}
