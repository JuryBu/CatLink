package io.github.jurybu.catlink.remote

import kotlin.math.max
import kotlin.math.min

/**
 * Pure Kotlin state machine and frame-rate-independent physics calculator for
 * edge auto-panning during active left-hold drag gestures on zoomed remote viewports.
 *
 * Guarantees:
 * - Zero viewport motion inside the central safe area (always >= 72% of safe viewport on each axis
 *   after subtracting system insets).
 * - Continuous dwell >= [HOLD_DELAY_MS] inside an edge hot-zone is required before panning starts;
 *   returning to the central safe area or jumping directly to the opposite edge resets dwell timing.
 * - Drag gestures starting already inside an edge hot-zone suppress auto-panning on that edge until
 *   the pointer either exits that edge zone or pushes noticeably deeper toward that outer edge.
 * - Quadratic acceleration from [MIN_SPEED_DP_PER_SEC] at the hot-zone inner edge to
 *   [MAX_SPEED_DP_PER_SEC] at the safe outer edge, integrated with clamped [MAX_DT_SEC]
 *   so 60Hz/90Hz/120Hz deliver consistent pan speed without frame-drop jumps.
 */
class RemoteEdgeAutoPanner(
    private val density: Float,
    private val edgeZoneDp: Float = EDGE_ZONE_DP,
    private val holdDelayMs: Long = HOLD_DELAY_MS,
    private val minSpeedDpPerSec: Float = MIN_SPEED_DP_PER_SEC,
    private val maxSpeedDpPerSec: Float = MAX_SPEED_DP_PER_SEC,
) {
    data class EdgeInsets(
        val leftPx: Float = 0f,
        val topPx: Float = 0f,
        val rightPx: Float = 0f,
        val bottomPx: Float = 0f,
    )

    data class PanStep(
        val panDx: Float,
        val panDy: Float,
        val activeLeft: Boolean,
        val activeTop: Boolean,
        val activeRight: Boolean,
        val activeBottom: Boolean,
        val isPanning: Boolean,
        val inEdgeZone: Boolean,
    )

    data class EdgeZoneHit(
        val leftDepth: Float,
        val topDepth: Float,
        val rightDepth: Float,
        val bottomDepth: Float,
    ) {
        val inLeft: Boolean get() = leftDepth > 0f
        val inTop: Boolean get() = topDepth > 0f
        val inRight: Boolean get() = rightDepth > 0f
        val inBottom: Boolean get() = bottomDepth > 0f
        val inAnyEdge: Boolean get() = inLeft || inTop || inRight || inBottom
    }

    private var edgeEnteredAtMs: Long = NO_TIMESTAMP
    private var lastStepAtMs: Long = NO_TIMESTAMP
    private var hasPannedSinceEntry: Boolean = false
    private var lastDirectionMask: Int = DIR_NONE

    private var suppressLeft: Boolean = false
    private var suppressTop: Boolean = false
    private var suppressRight: Boolean = false
    private var suppressBottom: Boolean = false
    private var startLeftDepth: Float = 0f
    private var startTopDepth: Float = 0f
    private var startRightDepth: Float = 0f
    private var startBottomDepth: Float = 0f

    fun reset() {
        resetDwell()
        clearStartSuppression()
    }

    fun resetDwell() {
        edgeEnteredAtMs = NO_TIMESTAMP
        lastStepAtMs = NO_TIMESTAMP
        hasPannedSinceEntry = false
        lastDirectionMask = DIR_NONE
    }

    private fun clearStartSuppression() {
        suppressLeft = false
        suppressTop = false
        suppressRight = false
        suppressBottom = false
        startLeftDepth = 0f
        startTopDepth = 0f
        startRightDepth = 0f
        startBottomDepth = 0f
    }

    /**
     * Records the starting coordinates of a left-hold drag gesture.
     * Any edge hot-zone containing the initial touch point is suppressed until the pointer
     * exits that edge zone or pushes noticeably deeper toward that outer edge.
     */
    fun onDragStart(
        startX: Float,
        startY: Float,
        viewWidth: Float,
        viewHeight: Float,
        insets: EdgeInsets = EdgeInsets(),
        density: Float = this.density,
    ) {
        resetDwell()
        val startHit = Companion.evaluateEdgeZone(
            x = startX,
            y = startY,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            density = density,
            insets = insets,
            edgeZoneDp = edgeZoneDp,
        )
        suppressLeft = startHit.inLeft
        startLeftDepth = startHit.leftDepth
        suppressTop = startHit.inTop
        startTopDepth = startHit.topDepth
        suppressRight = startHit.inRight
        startRightDepth = startHit.rightDepth
        suppressBottom = startHit.inBottom
        startBottomDepth = startHit.bottomDepth
    }

    fun evaluateEffectiveEdgeZone(
        x: Float,
        y: Float,
        viewWidth: Float,
        viewHeight: Float,
        insets: EdgeInsets = EdgeInsets(),
    ): EdgeZoneHit {
        val raw = evaluateEdgeZone(x, y, viewWidth, viewHeight, insets)
        return applyStartSuppression(raw)
    }

    private fun applyStartSuppression(raw: EdgeZoneHit): EdgeZoneHit {
        if (suppressLeft && shouldReleaseStartSuppression(raw.leftDepth, startLeftDepth)) {
            suppressLeft = false
            startLeftDepth = 0f
        }
        if (suppressTop && shouldReleaseStartSuppression(raw.topDepth, startTopDepth)) {
            suppressTop = false
            startTopDepth = 0f
        }
        if (suppressRight && shouldReleaseStartSuppression(raw.rightDepth, startRightDepth)) {
            suppressRight = false
            startRightDepth = 0f
        }
        if (suppressBottom && shouldReleaseStartSuppression(raw.bottomDepth, startBottomDepth)) {
            suppressBottom = false
            startBottomDepth = 0f
        }

        val effLeft = if (suppressLeft) 0f else raw.leftDepth
        val effTop = if (suppressTop) 0f else raw.topDepth
        val effRight = if (suppressRight) 0f else raw.rightDepth
        val effBottom = if (suppressBottom) 0f else raw.bottomDepth
        if (effLeft == raw.leftDepth &&
            effTop == raw.topDepth &&
            effRight == raw.rightDepth &&
            effBottom == raw.bottomDepth
        ) {
            return raw
        }
        return EdgeZoneHit(
            leftDepth = effLeft,
            topDepth = effTop,
            rightDepth = effRight,
            bottomDepth = effBottom,
        )
    }

    fun evaluateEdgeZone(
        x: Float,
        y: Float,
        viewWidth: Float,
        viewHeight: Float,
        insets: EdgeInsets = EdgeInsets(),
    ): EdgeZoneHit = Companion.evaluateEdgeZone(
        x = x,
        y = y,
        viewWidth = viewWidth,
        viewHeight = viewHeight,
        density = density,
        insets = insets,
        edgeZoneDp = edgeZoneDp,
    )

    fun isInEdgeZone(
        x: Float,
        y: Float,
        viewWidth: Float,
        viewHeight: Float,
        insets: EdgeInsets = EdgeInsets(),
    ): Boolean = Companion.isInEdgeZone(
        x = x,
        y = y,
        viewWidth = viewWidth,
        viewHeight = viewHeight,
        density = density,
        insets = insets,
        edgeZoneDp = edgeZoneDp,
    )

    fun step(
        x: Float,
        y: Float,
        viewWidth: Float,
        viewHeight: Float,
        nowMs: Long,
        insets: EdgeInsets = EdgeInsets(),
    ): PanStep {
        val hit = evaluateEffectiveEdgeZone(x, y, viewWidth, viewHeight, insets)
        if (!hit.inAnyEdge) {
            resetDwell()
            return IDLE_STEP
        }

        val dirMask = directionMaskFor(hit)
        val oppositeFlipped = hasOppositeDirectionFlip(lastDirectionMask, dirMask)
        val safeHoldDelayMs = holdDelayMs.coerceAtLeast(0L)
        if (edgeEnteredAtMs == NO_TIMESTAMP || nowMs < edgeEnteredAtMs || oppositeFlipped) {
            edgeEnteredAtMs = nowMs
            lastStepAtMs = nowMs
            hasPannedSinceEntry = false
            lastDirectionMask = dirMask
            return DWELL_STEP
        }
        lastDirectionMask = dirMask

        val holdElapsedMs = nowMs - edgeEnteredAtMs
        if (holdElapsedMs < safeHoldDelayMs) {
            if (nowMs > lastStepAtMs) {
                lastStepAtMs = nowMs
            }
            return DWELL_STEP
        }

        val rawDtMs = (nowMs - lastStepAtMs).coerceAtLeast(0L)
        val effectiveDtMs = if (!hasPannedSinceEntry && rawDtMs > 0L) {
            val pastHoldMs = (holdElapsedMs - safeHoldDelayMs).coerceAtLeast(1L)
            min(rawDtMs, pastHoldMs)
        } else {
            rawDtMs
        }
        if (nowMs > lastStepAtMs) {
            lastStepAtMs = nowMs
        }
        hasPannedSinceEntry = true

        val dtSec = (effectiveDtMs / 1000f).coerceAtMost(MAX_DT_SEC)
        if (dtSec <= 0f) {
            return DWELL_STEP
        }

        val minSpeedPx = max(0f, minSpeedDpPerSec) * density
        val maxSpeedPx = max(minSpeedPx, maxSpeedDpPerSec * density)

        val panDx = when {
            hit.inLeft -> +speedPxForDepth(hit.leftDepth, minSpeedPx, maxSpeedPx) * dtSec
            hit.inRight -> -speedPxForDepth(hit.rightDepth, minSpeedPx, maxSpeedPx) * dtSec
            else -> 0f
        }
        val panDy = when {
            hit.inTop -> +speedPxForDepth(hit.topDepth, minSpeedPx, maxSpeedPx) * dtSec
            hit.inBottom -> -speedPxForDepth(hit.bottomDepth, minSpeedPx, maxSpeedPx) * dtSec
            else -> 0f
        }

        val activeLeft = panDx > 0f
        val activeRight = panDx < 0f
        val activeTop = panDy > 0f
        val activeBottom = panDy < 0f
        val isPanning = activeLeft || activeRight || activeTop || activeBottom

        return PanStep(
            panDx = panDx,
            panDy = panDy,
            activeLeft = activeLeft,
            activeTop = activeTop,
            activeRight = activeRight,
            activeBottom = activeBottom,
            isPanning = isPanning,
            inEdgeZone = true,
        )
    }

    companion object {
        const val EDGE_ZONE_DP = 44f
        const val MAX_EDGE_ZONE_RATIO = 0.14f
        const val HOLD_DELAY_MS = 140L
        const val MIN_SPEED_DP_PER_SEC = 95f
        const val MAX_SPEED_DP_PER_SEC = 420f
        const val MAX_DT_SEC = 0.05f
        const val START_SUPPRESS_PUSH_DELTA = 0.12f
        const val START_SUPPRESS_STICK_EDGE_DEPTH = 0.85f

        private const val NO_TIMESTAMP = Long.MIN_VALUE
        private const val DIR_NONE = 0
        private const val DIR_LEFT = 1 shl 0
        private const val DIR_TOP = 1 shl 1
        private const val DIR_RIGHT = 1 shl 2
        private const val DIR_BOTTOM = 1 shl 3
        private const val START_SUPPRESS_EXTREME_EDGE_PUSH_DELTA = 0.02f

        private val NO_HIT = EdgeZoneHit(0f, 0f, 0f, 0f)

        private val IDLE_STEP = PanStep(
            panDx = 0f,
            panDy = 0f,
            activeLeft = false,
            activeTop = false,
            activeRight = false,
            activeBottom = false,
            isPanning = false,
            inEdgeZone = false,
        )

        private val DWELL_STEP = PanStep(
            panDx = 0f,
            panDy = 0f,
            activeLeft = false,
            activeTop = false,
            activeRight = false,
            activeBottom = false,
            isPanning = false,
            inEdgeZone = true,
        )

        fun computeEffectiveZonePx(
            viewWidth: Float,
            viewHeight: Float,
            density: Float,
            edgeZoneDp: Float = EDGE_ZONE_DP,
        ): Float {
            if (!viewWidth.isFinite() || !viewHeight.isFinite() || viewWidth <= 0f || viewHeight <= 0f) {
                return 0f
            }
            if (!density.isFinite() || density <= 0f || !edgeZoneDp.isFinite() || edgeZoneDp <= 0f) {
                return 0f
            }
            val rawZonePx = edgeZoneDp * density
            val maxZonePx = min(viewWidth, viewHeight) * MAX_EDGE_ZONE_RATIO
            return min(rawZonePx, maxZonePx)
        }

        fun computeAxisZonePx(
            safeSpanPx: Float,
            density: Float,
            edgeZoneDp: Float = EDGE_ZONE_DP,
        ): Float {
            if (!safeSpanPx.isFinite() || safeSpanPx <= 0f) {
                return 0f
            }
            if (!density.isFinite() || density <= 0f || !edgeZoneDp.isFinite() || edgeZoneDp <= 0f) {
                return 0f
            }
            val rawZonePx = edgeZoneDp * density
            return min(rawZonePx, safeSpanPx * MAX_EDGE_ZONE_RATIO)
        }

        /**
         * Maps detected system navigation bar placement and actual bottom inset into edge auto-pan insets.
         *
         * Only LEFT/RIGHT navigation bars reserve [effectiveDeadZonePx]; the bottom edge uses the actual
         * [navBottomInsetPx] directly so full-screen gesture pills (16~24dp) are not inflated into a 48dp
         * dead zone while real bottom 3-button bars naturally report ~48dp.
         */
        fun computeInsetsForNav(
            navSide: RemoteAntiMisclickLayout.SystemNavSide,
            effectiveDeadZonePx: Float,
            navBottomInsetPx: Int,
        ): EdgeInsets {
            val cleanDeadZone = sanitizeInset(effectiveDeadZonePx)
            val leftPx = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.LEFT) cleanDeadZone else 0f
            val rightPx = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.RIGHT) cleanDeadZone else 0f
            val bottomPx = navBottomInsetPx.coerceAtLeast(0).toFloat()
            return EdgeInsets(
                leftPx = leftPx,
                topPx = 0f,
                rightPx = rightPx,
                bottomPx = bottomPx,
            )
        }

        fun evaluateEdgeZone(
            x: Float,
            y: Float,
            viewWidth: Float,
            viewHeight: Float,
            density: Float,
            insets: EdgeInsets = EdgeInsets(),
            edgeZoneDp: Float = EDGE_ZONE_DP,
        ): EdgeZoneHit {
            if (!x.isFinite() || !y.isFinite()) return NO_HIT
            if (!viewWidth.isFinite() || !viewHeight.isFinite() || viewWidth <= 0f || viewHeight <= 0f) {
                return NO_HIT
            }
            if (!density.isFinite() || density <= 0f || !edgeZoneDp.isFinite() || edgeZoneDp <= 0f) {
                return NO_HIT
            }

            val leftInset = sanitizeInset(insets.leftPx)
            val topInset = sanitizeInset(insets.topPx)
            val rightInset = sanitizeInset(insets.rightPx)
            val bottomInset = sanitizeInset(insets.bottomPx)

            val safeLeft = leftInset
            val safeRight = max(safeLeft, viewWidth - rightInset)
            val safeTop = topInset
            val safeBottom = max(safeTop, viewHeight - bottomInset)

            val safeW = safeRight - safeLeft
            val safeH = safeBottom - safeTop
            val zoneXPx = computeAxisZonePx(safeW, density, edgeZoneDp)
            val zoneYPx = computeAxisZonePx(safeH, density, edgeZoneDp)

            // Cap each axis against its inset-adjusted safe span so central safe area is always >= 72%
            val canEvalX = zoneXPx > 0f && safeW > zoneXPx * 2f
            val canEvalY = zoneYPx > 0f && safeH > zoneYPx * 2f
            if (!canEvalX && !canEvalY) return NO_HIT

            val leftThreshold = safeLeft + zoneXPx
            val rightThreshold = safeRight - zoneXPx
            val topThreshold = safeTop + zoneYPx
            val bottomThreshold = safeBottom - zoneYPx

            val leftDepth = if (canEvalX && x < leftThreshold) {
                ((leftThreshold - x) / zoneXPx).coerceIn(0f, 1f)
            } else {
                0f
            }
            val rightDepth = if (canEvalX && x > rightThreshold) {
                ((x - rightThreshold) / zoneXPx).coerceIn(0f, 1f)
            } else {
                0f
            }
            val topDepth = if (canEvalY && y < topThreshold) {
                ((topThreshold - y) / zoneYPx).coerceIn(0f, 1f)
            } else {
                0f
            }
            val bottomDepth = if (canEvalY && y > bottomThreshold) {
                ((y - bottomThreshold) / zoneYPx).coerceIn(0f, 1f)
            } else {
                0f
            }

            return EdgeZoneHit(
                leftDepth = leftDepth,
                topDepth = topDepth,
                rightDepth = rightDepth,
                bottomDepth = bottomDepth,
            )
        }

        fun isInEdgeZone(
            x: Float,
            y: Float,
            viewWidth: Float,
            viewHeight: Float,
            density: Float,
            insets: EdgeInsets = EdgeInsets(),
            edgeZoneDp: Float = EDGE_ZONE_DP,
        ): Boolean = evaluateEdgeZone(
            x = x,
            y = y,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            density = density,
            insets = insets,
            edgeZoneDp = edgeZoneDp,
        ).inAnyEdge

        private fun shouldReleaseStartSuppression(currentDepth: Float, startDepth: Float): Boolean {
            if (currentDepth <= 0f) return true
            if (currentDepth > startDepth + START_SUPPRESS_PUSH_DELTA) return true
            if (currentDepth >= START_SUPPRESS_STICK_EDGE_DEPTH && startDepth < START_SUPPRESS_STICK_EDGE_DEPTH) {
                return true
            }
            if (currentDepth >= START_SUPPRESS_STICK_EDGE_DEPTH &&
                currentDepth > startDepth + START_SUPPRESS_EXTREME_EDGE_PUSH_DELTA
            ) {
                return true
            }
            return false
        }

        private fun directionMaskFor(hit: EdgeZoneHit): Int {
            var mask = DIR_NONE
            if (hit.inLeft) mask = mask or DIR_LEFT
            if (hit.inTop) mask = mask or DIR_TOP
            if (hit.inRight) mask = mask or DIR_RIGHT
            if (hit.inBottom) mask = mask or DIR_BOTTOM
            return mask
        }

        private fun hasOppositeDirectionFlip(prevMask: Int, curMask: Int): Boolean {
            if (prevMask == DIR_NONE) return false
            val horizontalFlipped =
                ((prevMask and DIR_LEFT) != 0 && (curMask and DIR_RIGHT) != 0) ||
                ((prevMask and DIR_RIGHT) != 0 && (curMask and DIR_LEFT) != 0)
            val verticalFlipped =
                ((prevMask and DIR_TOP) != 0 && (curMask and DIR_BOTTOM) != 0) ||
                ((prevMask and DIR_BOTTOM) != 0 && (curMask and DIR_TOP) != 0)
            return horizontalFlipped || verticalFlipped
        }

        private fun sanitizeInset(value: Float): Float =
            if (value.isFinite()) max(0f, value) else 0f

        private fun speedPxForDepth(depth: Float, minSpeedPx: Float, maxSpeedPx: Float): Float {
            val clampedDepth = depth.coerceIn(0f, 1f)
            return minSpeedPx + (maxSpeedPx - minSpeedPx) * clampedDepth * clampedDepth
        }
    }
}
