package io.github.jurybu.catlink.remote

import kotlin.math.hypot

/**
 * Pure Kotlin single-finger touch gesture state machine for remote desktop control.
 *
 * Cleanly separates gesture recognition from Android Views so every threshold and transition
 * (single-finger screen pan / cursor move / direct left drag, double-tap-then-hold left drag
 * within <= 320ms & <= 44dp, standard double-click preservation, long-press drag toggle, and
 * multi-touch interruption safety) is deterministically unit-tested.
 */
class RemoteGestureLogic(
    private val touchSlopPx: Float,
    private val doubleTapSlopPx: Float,
    private val doubleTapWindowMs: Long = DOUBLE_TAP_WINDOW_MS,
) {
    data class GestureConfig(
        val viewOnly: Boolean = false,
        val touchMode: RemoteSessionConfig.TouchControlMode = RemoteSessionConfig.TouchControlMode.DIRECT,
        val singleFingerDragMode: RemoteSessionConfig.SingleFingerDragMode =
            RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN,
        val doubleTapDragMode: RemoteSessionConfig.DoubleTapDragMode =
            RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG,
        val longPressDragEnabled: Boolean = true,
    )

    enum class DragTrigger {
        DOUBLE_TAP_HOLD,
        LONG_PRESS,
        SINGLE_LEFT_DRAG,
    }

    sealed class GestureAction {
        data class ScheduleLongPress(val downX: Float, val downY: Float) : GestureAction()
        object CancelLongPress : GestureAction()
        object CancelInputFocusProbe : GestureAction()
        data class StartLeftHoldDrag(val downX: Float, val downY: Float, val trigger: DragTrigger) : GestureAction()
        data class MoveLeftHoldDrag(val x: Float, val y: Float, val dx: Float, val dy: Float) : GestureAction()
        data class EndLeftHoldDrag(val x: Float, val y: Float, val showSelectionBubble: Boolean) : GestureAction()
        data class PanScreen(val dx: Float, val dy: Float, val totalDx: Float, val totalDy: Float) : GestureAction()
        object EndPanScreen : GestureAction()
        data class MoveCursorAbsolute(val x: Float, val y: Float) : GestureAction()
        data class MoveCursorRelative(val dx: Float, val dy: Float) : GestureAction()
        data class SendLeftClick(val x: Float, val y: Float, val isSecondTapOfDoubleTap: Boolean) : GestureAction()
    }

    data class TwoFingerTapPoint(val x: Float, val y: Float)

    data class MultiTouchDelta(val dx: Float, val dy: Float)

    private enum class ActiveDrag {
        NONE,
        PAN_SCREEN,
        MOVE_CURSOR,
        DOUBLE_TAP_HOLD_DRAG,
        LONG_PRESS_DRAG,
        SINGLE_LEFT_DRAG,
    }

    private var isMultiTouch = false
    private var hadThreeOrMoreFingers = false
    private var twoFingerMoved = false
    private var twoFingerRightClickConsumed = false
    private var twoFingerStartMidX = 0f
    private var twoFingerStartMidY = 0f
    private var twoFingerLastMidX = 0f
    private var twoFingerLastMidY = 0f
    private var moved = false
    private var startedInNavDeadZone = false
    private var pendingDoubleTapDrag = false
    private var activeDrag = ActiveDrag.NONE

    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f

    private var lastSingleTapUpTimeMs = 0L
    private var lastSingleTapX = 0f
    private var lastSingleTapY = 0f

    fun isLeftHoldDragActive(): Boolean =
        activeDrag == ActiveDrag.DOUBLE_TAP_HOLD_DRAG ||
            activeDrag == ActiveDrag.LONG_PRESS_DRAG ||
            activeDrag == ActiveDrag.SINGLE_LEFT_DRAG

    fun isPendingDoubleTapDrag(): Boolean = pendingDoubleTapDrag

    fun hasHadThreeOrMoreFingers(): Boolean = hadThreeOrMoreFingers

    fun isTwoFingerMoved(): Boolean = twoFingerMoved

    fun clearLastTap() {
        lastSingleTapUpTimeMs = 0L
    }

    /**
     * Called by the host if StartLeftHoldDrag was rejected (e.g. pointer started in black pillarbox bar).
     */
    fun abortActiveDrag() {
        activeDrag = ActiveDrag.NONE
    }

    fun resetAll() {
        resetPerGestureState()
        lastSingleTapUpTimeMs = 0L
    }

    fun onSingleDown(
        x: Float,
        y: Float,
        nowMs: Long,
        insideNavDeadZone: Boolean,
        config: GestureConfig,
    ): List<GestureAction> {
        val actions = ArrayList<GestureAction>(4)
        // Guard against dropped UP/CANCEL from a previous gesture so PC left button never sticks
        if (isLeftHoldDragActive()) {
            actions.add(GestureAction.EndLeftHoldDrag(lastX, lastY, showSelectionBubble = false))
        } else if (activeDrag == ActiveDrag.PAN_SCREEN) {
            actions.add(GestureAction.EndPanScreen)
        }
        resetPerGestureState()
        downX = x
        downY = y
        lastX = x
        lastY = y
        startedInNavDeadZone = insideNavDeadZone

        actions.add(GestureAction.CancelLongPress)
        actions.add(GestureAction.CancelInputFocusProbe)

        if (config.viewOnly || insideNavDeadZone) {
            return actions
        }

        val elapsed = nowMs - lastSingleTapUpTimeMs
        val withinDoubleTapWindow = lastSingleTapUpTimeMs > 0L &&
            elapsed in 0L..doubleTapWindowMs &&
            hypot(x - lastSingleTapX, y - lastSingleTapY) <= doubleTapSlopPx

        if (withinDoubleTapWindow &&
            config.doubleTapDragMode == RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG
        ) {
            // Defer long-press timer while waiting to see whether the 2nd tap drags or releases
            pendingDoubleTapDrag = true
            return actions
        }

        if (config.longPressDragEnabled) {
            actions.add(GestureAction.ScheduleLongPress(x, y))
        }
        return actions
    }

    fun onLongPressTimeout(config: GestureConfig): List<GestureAction> {
        if (isMultiTouch || moved || pendingDoubleTapDrag || activeDrag != ActiveDrag.NONE) {
            return emptyList()
        }
        if (config.viewOnly || startedInNavDeadZone || !config.longPressDragEnabled) {
            return emptyList()
        }
        activeDrag = ActiveDrag.LONG_PRESS_DRAG
        lastSingleTapUpTimeMs = 0L
        return listOf(GestureAction.StartLeftHoldDrag(downX, downY, DragTrigger.LONG_PRESS))
    }

    fun onSingleMove(
        x: Float,
        y: Float,
        config: GestureConfig,
    ): List<GestureAction> {
        if (isMultiTouch) return emptyList()
        val dx = x - lastX
        val dy = y - lastY
        lastX = x
        lastY = y

        val totalDx = x - downX
        val totalDy = y - downY
        val distFromDown = hypot(totalDx, totalDy)

        if (config.viewOnly) {
            if (!moved && distFromDown > touchSlopPx) {
                moved = true
                activeDrag = ActiveDrag.PAN_SCREEN
            }
            return if (activeDrag == ActiveDrag.PAN_SCREEN) {
                listOf(GestureAction.PanScreen(dx, dy, totalDx, totalDy))
            } else {
                emptyList()
            }
        }

        if (isLeftHoldDragActive()) {
            return listOf(GestureAction.MoveLeftHoldDrag(x, y, dx, dy))
        }
        if (activeDrag == ActiveDrag.PAN_SCREEN) {
            return listOf(GestureAction.PanScreen(dx, dy, totalDx, totalDy))
        }
        if (activeDrag == ActiveDrag.MOVE_CURSOR) {
            return listOf(
                if (config.touchMode == RemoteSessionConfig.TouchControlMode.TRACKPAD) {
                    GestureAction.MoveCursorRelative(dx, dy)
                } else {
                    GestureAction.MoveCursorAbsolute(x, y)
                }
            )
        }

        if (distFromDown <= touchSlopPx) {
            return emptyList()
        }

        // Crossed touchSlop for the first time in this gesture
        val actions = ArrayList<GestureAction>(3)
        moved = true
        actions.add(GestureAction.CancelLongPress)

        if (pendingDoubleTapDrag) {
            pendingDoubleTapDrag = false
            lastSingleTapUpTimeMs = 0L
            activeDrag = ActiveDrag.DOUBLE_TAP_HOLD_DRAG
            actions.add(GestureAction.StartLeftHoldDrag(downX, downY, DragTrigger.DOUBLE_TAP_HOLD))
            actions.add(GestureAction.MoveLeftHoldDrag(x, y, dx, dy))
            return actions
        }

        lastSingleTapUpTimeMs = 0L
        when (config.singleFingerDragMode) {
            RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN -> {
                activeDrag = ActiveDrag.PAN_SCREEN
                actions.add(GestureAction.PanScreen(dx, dy, totalDx, totalDy))
            }
            RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR -> {
                activeDrag = ActiveDrag.MOVE_CURSOR
                if (config.touchMode == RemoteSessionConfig.TouchControlMode.TRACKPAD) {
                    actions.add(GestureAction.MoveCursorRelative(dx, dy))
                } else {
                    actions.add(GestureAction.MoveCursorAbsolute(x, y))
                }
            }
            RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG -> {
                if (!startedInNavDeadZone) {
                    activeDrag = ActiveDrag.SINGLE_LEFT_DRAG
                    actions.add(GestureAction.StartLeftHoldDrag(downX, downY, DragTrigger.SINGLE_LEFT_DRAG))
                    actions.add(GestureAction.MoveLeftHoldDrag(x, y, dx, dy))
                }
            }
        }
        return actions
    }

    fun onMultiTouchEntered(): List<GestureAction> {
        val actions = ArrayList<GestureAction>(3)
        actions.add(GestureAction.CancelLongPress)
        actions.add(GestureAction.CancelInputFocusProbe)
        if (isLeftHoldDragActive()) {
            activeDrag = ActiveDrag.NONE
            actions.add(GestureAction.EndLeftHoldDrag(lastX, lastY, showSelectionBubble = false))
        } else if (activeDrag == ActiveDrag.PAN_SCREEN) {
            activeDrag = ActiveDrag.NONE
            actions.add(GestureAction.EndPanScreen)
        }
        isMultiTouch = true
        pendingDoubleTapDrag = false
        lastSingleTapUpTimeMs = 0L
        return actions
    }

    /**
     * Handles ACTION_POINTER_DOWN for multi-touch gestures.
     * Only resets [twoFingerMoved] when freshly transitioning into a 2-finger gesture without any
     * prior 3+ finger contact; any 3+ finger touch permanently blocks 2-finger right-click until
     * all fingers lift (ACTION_UP / ACTION_CANCEL).
     */
    fun onMultiTouchPointerDown(
        pointerCount: Int,
        midX: Float,
        midY: Float,
    ): List<GestureAction> {
        val wasMultiTouch = isMultiTouch
        val actions = onMultiTouchEntered()
        if (pointerCount >= 3) {
            hadThreeOrMoreFingers = true
            twoFingerMoved = true
        } else if (pointerCount == 2 && !wasMultiTouch && !hadThreeOrMoreFingers && !twoFingerRightClickConsumed) {
            twoFingerMoved = false
            twoFingerStartMidX = midX
            twoFingerStartMidY = midY
        }
        if (pointerCount >= 2) {
            twoFingerLastMidX = midX
            twoFingerLastMidY = midY
        }
        return actions
    }

    fun onMultiTouchMove(
        pointerCount: Int,
        midX: Float,
        midY: Float,
    ): MultiTouchDelta {
        if (pointerCount >= 3) {
            hadThreeOrMoreFingers = true
            twoFingerMoved = true
        }
        val dx = midX - twoFingerLastMidX
        val dy = midY - twoFingerLastMidY
        twoFingerLastMidX = midX
        twoFingerLastMidY = midY
        if (hypot(midX - twoFingerStartMidX, midY - twoFingerStartMidY) > touchSlopPx) {
            twoFingerMoved = true
        }
        return MultiTouchDelta(dx, dy)
    }

    fun onScaleGestureMoved() {
        twoFingerMoved = true
    }

    fun syncMultiTouchMidpoint(midX: Float, midY: Float) {
        twoFingerLastMidX = midX
        twoFingerLastMidY = midY
    }

    /**
     * Evaluates ACTION_POINTER_UP and returns the tap anchor if (and only if) this was a clean
     * 2-finger tap with no movement and zero 3+ finger contact during the entire gesture.
     */
    fun onMultiTouchPointerUp(
        pointerCount: Int,
        config: GestureConfig,
    ): TwoFingerTapPoint? {
        if (pointerCount >= 3) {
            hadThreeOrMoreFingers = true
            twoFingerMoved = true
            return null
        }
        if (isMultiTouch &&
            pointerCount == 2 &&
            !hadThreeOrMoreFingers &&
            !twoFingerMoved &&
            !twoFingerRightClickConsumed &&
            !config.viewOnly
        ) {
            twoFingerRightClickConsumed = true
            return TwoFingerTapPoint(twoFingerStartMidX, twoFingerStartMidY)
        }
        return null
    }

    fun onSingleUpOrCancel(
        x: Float,
        y: Float,
        nowMs: Long,
        isCancel: Boolean,
        config: GestureConfig,
    ): List<GestureAction> {
        val actions = ArrayList<GestureAction>(2)
        actions.add(GestureAction.CancelLongPress)

        if (isMultiTouch) {
            resetPerGestureState()
            return actions
        }

        if (isLeftHoldDragActive()) {
            val shouldShowBubble = !isCancel && !config.viewOnly
            resetPerGestureState()
            actions.add(GestureAction.EndLeftHoldDrag(x, y, showSelectionBubble = shouldShowBubble))
            return actions
        }

        if (activeDrag == ActiveDrag.PAN_SCREEN) {
            resetPerGestureState()
            actions.add(GestureAction.EndPanScreen)
            return actions
        }

        if (!moved && !isCancel && !config.viewOnly && !startedInNavDeadZone) {
            val wasSecondTap = pendingDoubleTapDrag
            actions.add(GestureAction.SendLeftClick(x, y, isSecondTapOfDoubleTap = wasSecondTap))
            if (wasSecondTap) {
                // Consume double-tap window so a 3rd tap starts fresh instead of chaining
                lastSingleTapUpTimeMs = 0L
            } else {
                lastSingleTapUpTimeMs = nowMs
                lastSingleTapX = x
                lastSingleTapY = y
            }
            resetPerGestureState()
            return actions
        }

        if (isCancel) {
            lastSingleTapUpTimeMs = 0L
        }
        resetPerGestureState()
        return actions
    }

    private fun resetPerGestureState() {
        isMultiTouch = false
        hadThreeOrMoreFingers = false
        twoFingerMoved = false
        twoFingerRightClickConsumed = false
        moved = false
        startedInNavDeadZone = false
        pendingDoubleTapDrag = false
        activeDrag = ActiveDrag.NONE
    }

    companion object {
        const val DOUBLE_TAP_WINDOW_MS = 320L
        const val DOUBLE_TAP_SLOP_DP = 44f
        const val LONG_PRESS_TIMEOUT_MS = 380L
    }
}
