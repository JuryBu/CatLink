package io.github.jurybu.catlink

import io.github.jurybu.catlink.remote.RemoteClipboardBridge
import io.github.jurybu.catlink.remote.RemoteCoordinateMapper
import io.github.jurybu.catlink.remote.RemoteGestureLogic
import io.github.jurybu.catlink.remote.RemoteGesturePrefs
import io.github.jurybu.catlink.remote.RemoteSessionConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class RemoteGestureLogicTest {

    private val defaultConfig = RemoteGestureLogic.GestureConfig()

    @Test
    fun singleTapEmitsLeftClickAndPreservesStandardDoubleClickWithoutTripleTapChaining() {
        val logic = RemoteGestureLogic(touchSlopPx = 24f, doubleTapSlopPx = 132f)

        // Tap 1 down & up without moving -> standard single click
        val down1 = logic.onSingleDown(500f, 400f, nowMs = 1000L, insideNavDeadZone = false, config = defaultConfig)
        assertTrue(down1.any { it is RemoteGestureLogic.GestureAction.ScheduleLongPress })
        val up1 = logic.onSingleUpOrCancel(502f, 401f, nowMs = 1050L, isCancel = false, config = defaultConfig)
        val click1 = up1.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(click1.isSecondTapOfDoubleTap)

        // Tap 2 within 320ms and <= 44dp, released without moving -> standard double-click snapped to Tap 1 anchor
        val down2 = logic.onSingleDown(515f, 410f, nowMs = 1220L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse("Second tap within window must defer long-press timer", down2.any { it is RemoteGestureLogic.GestureAction.ScheduleLongPress })
        assertTrue(logic.isPendingDoubleTapDrag())

        val up2 = logic.onSingleUpOrCancel(515f, 410f, nowMs = 1270L, isCancel = false, config = defaultConfig)
        val click2 = up2.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertTrue(click2.isSecondTapOfDoubleTap)
        assertEquals(2, click2.tapCount)
        assertEquals(click1.x, click2.x, 0.001f)
        assertEquals(click1.y, click2.y, 0.001f)

        // Tap 3 immediately after Tap 2 -> must NOT chain into double-tap drag (only Tap 2 triggers drag)
        val down3 = logic.onSingleDown(516f, 411f, nowMs = 1350L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        assertTrue(down3.any { it is RemoteGestureLogic.GestureAction.ScheduleLongPress })
        val move3 = logic.onSingleMove(580f, 411f, defaultConfig)
        assertTrue(move3.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        assertFalse(move3.any { it is RemoteGestureLogic.GestureAction.StartLeftHoldDrag })
    }

    @Test
    fun directDoubleAndTripleTapSnapToFirstTapAnchorSurviveMicroSlipAndResetAfterThirdTap() {
        val logic = RemoteGestureLogic(
            touchSlopPx = 24f,
            doubleTapSlopPx = 132f,
            doubleClickSnapSlopPx = 72f,
            doubleTapDragSlopPx = 42f,
        )

        // Tap 1 on desktop icon -> establishes anchor at (612, 488)
        logic.onSingleDown(610f, 486f, nowMs = 1_000L, insideNavDeadZone = false, config = defaultConfig)
        val up1 = logic.onSingleUpOrCancel(612f, 488f, nowMs = 1_045L, isCancel = false, config = defaultConfig)
        val c1 = up1.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertEquals(612f, c1.x, 0.001f)
        assertEquals(488f, c1.y, 0.001f)
        assertEquals(1, c1.tapCount)

        // Tap 2 lands 22px away (well outside Windows SM_CXDOUBLECLK=4px, inside 72px snap radius)
        // and micro-slips 30px (> touchSlop 24px, <= dragSlop 42px)
        logic.onSingleDown(630f, 500f, nowMs = 1_210L, insideNavDeadZone = false, config = defaultConfig)
        assertTrue(logic.isPendingDoubleTapDrag())
        val microSlip = logic.onSingleMove(654f, 518f, defaultConfig)
        assertTrue("Small finger roll on 2nd tap must NOT hijack into drag", microSlip.isEmpty())
        assertFalse(logic.isLeftHoldDragActive())

        val up2 = logic.onSingleUpOrCancel(654f, 518f, nowMs = 1_260L, isCancel = false, config = defaultConfig)
        val c2 = up2.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertTrue(c2.isSecondTapOfDoubleTap)
        assertEquals(2, c2.tapCount)
        assertEquals("2nd tap must snap strictly to 1st tap X for Windows 4px tolerance", 612f, c2.x, 0.001f)
        assertEquals("2nd tap must snap strictly to 1st tap Y for Windows 4px tolerance", 488f, c2.y, 0.001f)

        // Tap 3 within snap window snaps strictly to same anchor (enables Windows triple-click select-paragraph)
        logic.onSingleDown(625f, 495f, nowMs = 1_410L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse("3rd tap must never enter pendingDoubleTapDrag", logic.isPendingDoubleTapDrag())
        val up3 = logic.onSingleUpOrCancel(628f, 497f, nowMs = 1_455L, isCancel = false, config = defaultConfig)
        val c3 = up3.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(c3.isSecondTapOfDoubleTap)
        assertEquals(3, c3.tapCount)
        assertEquals(612f, c3.x, 0.001f)
        assertEquals(488f, c3.y, 0.001f)

        // Tap 4 immediately after Tap 3 MUST start a fresh chain at its real coordinates (no infinite anchor lock)
        logic.onSingleDown(640f, 512f, nowMs = 1_560L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val up4 = logic.onSingleUpOrCancel(642f, 514f, nowMs = 1_605L, isCancel = false, config = defaultConfig)
        val c4 = up4.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(c4.isSecondTapOfDoubleTap)
        assertEquals(1, c4.tapCount)
        assertEquals(642f, c4.x, 0.001f)
        assertEquals(514f, c4.y, 0.001f)
    }

    @Test
    fun adjacentButtonBeyondSnapRadiusIsNotPulledBackAndRelaxedCadenceWithMicroSlipStillSnaps() {
        val logic = RemoteGestureLogic(
            touchSlopPx = 24f,
            doubleTapSlopPx = 132f,
            doubleClickSnapSlopPx = 72f,
            doubleTapDragSlopPx = 42f,
        )

        // 1. Clicking adjacent button B 96px away (> 72px snap radius, < 132px drag slop) within 460ms
        // must NOT snap back to button A
        logic.onSingleDown(300f, 200f, nowMs = 1_000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onSingleUpOrCancel(300f, 200f, nowMs = 1_040L, isCancel = false, config = defaultConfig)
        logic.onSingleDown(396f, 200f, nowMs = 1_200L, insideNavDeadZone = false, config = defaultConfig)
        val adjUp = logic.onSingleUpOrCancel(396f, 200f, nowMs = 1_245L, isCancel = false, config = defaultConfig)
        val adjClick = adjUp.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(adjClick.isSecondTapOfDoubleTap)
        assertEquals(1, adjClick.tapCount)
        assertEquals(396f, adjClick.x, 0.001f)
        assertEquals(200f, adjClick.y, 0.001f)

        // 2. Default config with relaxed 350ms cadence (> 320ms drag window, <= 460ms snap window):
        // does NOT enter pendingDoubleTapDrag, resists 30px micro-slip without triggering PanScreen, and snaps on up
        logic.onSingleDown(396f, 200f, nowMs = 1_595L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse("350ms gap exceeds 320ms drag window", logic.isPendingDoubleTapDrag())
        val relaxedSlip = logic.onSingleMove(420f, 218f, defaultConfig)
        assertTrue("Relaxed 2nd tap micro-slip must not prematurely trigger PanScreen", relaxedSlip.isEmpty())
        val relaxedUp = logic.onSingleUpOrCancel(420f, 218f, nowMs = 1_640L, isCancel = false, config = defaultConfig)
        val relaxedClick = relaxedUp.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertTrue(relaxedClick.isSecondTapOfDoubleTap)
        assertEquals(2, relaxedClick.tapCount)
        assertEquals(396f, relaxedClick.x, 0.001f)
        assertEquals(200f, relaxedClick.y, 0.001f)

        // 3. DoubleTapDragMode.OFF independently supports snapped double-click within 320ms
        val offConfig = defaultConfig.copy(doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF)
        logic.clearLastTap()
        logic.onSingleDown(500f, 300f, nowMs = 2_000L, insideNavDeadZone = false, config = offConfig)
        logic.onSingleUpOrCancel(500f, 300f, nowMs = 2_040L, isCancel = false, config = offConfig)
        logic.onSingleDown(518f, 314f, nowMs = 2_200L, insideNavDeadZone = false, config = offConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val offUp = logic.onSingleUpOrCancel(518f, 314f, nowMs = 2_250L, isCancel = false, config = offConfig)
        val offClick = offUp.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertTrue(offClick.isSecondTapOfDoubleTap)
        assertEquals(2, offClick.tapCount)
        assertEquals(500f, offClick.x, 0.001f)
        assertEquals(300f, offClick.y, 0.001f)

        // 4. Holding past 460ms before lifting emits a fresh single click at real coordinates
        logic.onSingleDown(515f, 312f, nowMs = 2_450L, insideNavDeadZone = false, config = offConfig)
        val lateUp = logic.onSingleUpOrCancel(515f, 312f, nowMs = 2_860L, isCancel = false, config = offConfig)
        val fresh = lateUp.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(fresh.isSecondTapOfDoubleTap)
        assertEquals(1, fresh.tapCount)
        assertEquals(515f, fresh.x, 0.001f)
        assertEquals(312f, fresh.y, 0.001f)

        // 5. clearLastTap() prevents snapping to stale anchor (e.g. after zoom/pan/layout/virtual mouse)
        logic.clearLastTap()
        logic.onSingleDown(522f, 318f, nowMs = 2_950L, insideNavDeadZone = false, config = defaultConfig)
        val afterClear = logic.onSingleUpOrCancel(522f, 318f, nowMs = 2_990L, isCancel = false, config = defaultConfig)
        val unSnapped = afterClear.filterIsInstance<RemoteGestureLogic.GestureAction.SendLeftClick>().single()
        assertFalse(unSnapped.isSecondTapOfDoubleTap)
        assertEquals(1, unSnapped.tapCount)
        assertEquals(522f, unSnapped.x, 0.001f)
        assertEquals(318f, unSnapped.y, 0.001f)

        // 6. SingleFingerDragMode.LEFT_DRAG preserves both 1st-tap drag and 2nd-tap drag
        val leftDragCfg = defaultConfig.copy(
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG,
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF,
        )
        logic.clearLastTap()
        logic.onSingleDown(700f, 400f, nowMs = 4_000L, insideNavDeadZone = false, config = leftDragCfg)
        logic.onSingleUpOrCancel(700f, 400f, nowMs = 4_040L, isCancel = false, config = leftDragCfg)
        logic.onSingleDown(710f, 405f, nowMs = 4_200L, insideNavDeadZone = false, config = leftDragCfg)
        val drag2 = logic.onSingleMove(770f, 405f, leftDragCfg)
        assertEquals(
            RemoteGestureLogic.DragTrigger.SINGLE_LEFT_DRAG,
            drag2.filterIsInstance<RemoteGestureLogic.GestureAction.StartLeftHoldDrag>().single().trigger,
        )
        logic.onSingleUpOrCancel(770f, 405f, nowMs = 4_400L, isCancel = false, config = leftDragCfg)
    }

    @Test
    fun doubleTapHoldAndDragActivatesLeftHoldDragAndShowsSelectionBubbleOnRelease() {
        val logic = RemoteGestureLogic(touchSlopPx = 24f, doubleTapSlopPx = 132f)

        // Tap 1
        logic.onSingleDown(400f, 300f, nowMs = 2000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onSingleUpOrCancel(400f, 300f, nowMs = 2040L, isCancel = false, config = defaultConfig)

        // Tap 2 within 200ms and 18px
        logic.onSingleDown(412f, 312f, nowMs = 2240L, insideNavDeadZone = false, config = defaultConfig)
        assertTrue(logic.isPendingDoubleTapDrag())

        // Small jitter below touchSlop does not activate drag yet
        val jitter = logic.onSingleMove(420f, 315f, defaultConfig)
        assertTrue(jitter.isEmpty())
        assertFalse(logic.isLeftHoldDragActive())

        // Move past touchSlop -> activates left-hold drag anchored at Tap 2 down coordinates
        val dragStart = logic.onSingleMove(460f, 330f, defaultConfig)
        val startAct = dragStart.filterIsInstance<RemoteGestureLogic.GestureAction.StartLeftHoldDrag>().single()
        assertEquals(RemoteGestureLogic.DragTrigger.DOUBLE_TAP_HOLD, startAct.trigger)
        assertEquals(412f, startAct.downX, 0.01f)
        assertEquals(312f, startAct.downY, 0.01f)
        assertTrue(dragStart.any { it is RemoteGestureLogic.GestureAction.MoveLeftHoldDrag })
        assertTrue(logic.isLeftHoldDragActive())

        // Continued drag emits MoveLeftHoldDrag
        val dragCont = logic.onSingleMove(620f, 360f, defaultConfig)
        val moveAct = dragCont.filterIsInstance<RemoteGestureLogic.GestureAction.MoveLeftHoldDrag>().single()
        assertEquals(620f, moveAct.x, 0.01f)
        assertEquals(360f, moveAct.y, 0.01f)

        // Release emits EndLeftHoldDrag with selection bubble enabled
        val release = logic.onSingleUpOrCancel(620f, 360f, nowMs = 2800L, isCancel = false, config = defaultConfig)
        val endAct = release.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single()
        assertTrue(endAct.showSelectionBubble)
        assertFalse(logic.isLeftHoldDragActive())
    }

    @Test
    fun doubleTapWindowDistanceAndOffSettingAreStrictlyEnforced() {
        val logic = RemoteGestureLogic(touchSlopPx = 20f, doubleTapSlopPx = 100f)

        // 1. Exceeding 320ms window falls back to single-finger pan
        logic.onSingleDown(300f, 300f, nowMs = 1000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onSingleUpOrCancel(300f, 300f, nowMs = 1050L, isCancel = false, config = defaultConfig)
        logic.onSingleDown(305f, 305f, nowMs = 1371L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val moveAfterTimeout = logic.onSingleMove(380f, 305f, defaultConfig)
        assertTrue(moveAfterTimeout.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        logic.onSingleUpOrCancel(380f, 305f, nowMs = 1500L, isCancel = false, config = defaultConfig)

        // 2. Exceeding 44dp distance slop falls back to single-finger pan
        logic.onSingleDown(300f, 300f, nowMs = 2000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onSingleUpOrCancel(300f, 300f, nowMs = 2040L, isCancel = false, config = defaultConfig)
        logic.onSingleDown(420f, 300f, nowMs = 2180L, insideNavDeadZone = false, config = defaultConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val moveFar = logic.onSingleMove(500f, 300f, defaultConfig)
        assertTrue(moveFar.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        logic.onSingleUpOrCancel(500f, 300f, nowMs = 2300L, isCancel = false, config = defaultConfig)

        // 3. doubleTapDragMode = OFF disables double-tap hold drag even inside window
        val offConfig = defaultConfig.copy(doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF)
        logic.onSingleDown(300f, 300f, nowMs = 3000L, insideNavDeadZone = false, config = offConfig)
        logic.onSingleUpOrCancel(300f, 300f, nowMs = 3040L, isCancel = false, config = offConfig)
        logic.onSingleDown(302f, 302f, nowMs = 3150L, insideNavDeadZone = false, config = offConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val moveOff = logic.onSingleMove(360f, 302f, offConfig)
        assertTrue(moveOff.any { it is RemoteGestureLogic.GestureAction.PanScreen })
    }

    @Test
    fun singleFingerDragModesAndViewOnlyDispatchExpectedActions() {
        val logic = RemoteGestureLogic(touchSlopPx = 16f, doubleTapSlopPx = 100f)

        // MOVE_CURSOR + DIRECT
        val moveCursorDirect = defaultConfig.copy(
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR,
            touchMode = RemoteSessionConfig.TouchControlMode.DIRECT,
        )
        logic.onSingleDown(200f, 200f, 100L, false, moveCursorDirect)
        val m1 = logic.onSingleMove(250f, 220f, moveCursorDirect)
        assertTrue(m1.any { it is RemoteGestureLogic.GestureAction.MoveCursorAbsolute })
        logic.onSingleUpOrCancel(250f, 220f, 200L, false, moveCursorDirect)

        // MOVE_CURSOR + TRACKPAD
        val moveCursorTrackpad = moveCursorDirect.copy(touchMode = RemoteSessionConfig.TouchControlMode.TRACKPAD)
        logic.onSingleDown(200f, 200f, 500L, false, moveCursorTrackpad)
        val m2 = logic.onSingleMove(240f, 210f, moveCursorTrackpad)
        assertTrue(m2.any { it is RemoteGestureLogic.GestureAction.MoveCursorRelative })
        logic.onSingleUpOrCancel(240f, 210f, 600L, false, moveCursorTrackpad)

        // LEFT_DRAG
        val leftDragCfg = defaultConfig.copy(
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG,
        )
        logic.onSingleDown(100f, 100f, 900L, false, leftDragCfg)
        val m3 = logic.onSingleMove(160f, 120f, leftDragCfg)
        val start = m3.filterIsInstance<RemoteGestureLogic.GestureAction.StartLeftHoldDrag>().single()
        assertEquals(RemoteGestureLogic.DragTrigger.SINGLE_LEFT_DRAG, start.trigger)
        val u3 = logic.onSingleUpOrCancel(160f, 120f, 1100L, false, leftDragCfg)
        assertTrue(u3.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single().showSelectionBubble)

        // viewOnly allows PanScreen while blocking clicks
        val viewOnlyCfg = defaultConfig.copy(viewOnly = true)
        logic.onSingleDown(100f, 100f, 2000L, false, viewOnlyCfg)
        val upTap = logic.onSingleUpOrCancel(100f, 100f, 2050L, false, viewOnlyCfg)
        assertFalse(upTap.any { it is RemoteGestureLogic.GestureAction.SendLeftClick })
        logic.onSingleDown(100f, 100f, 2200L, false, viewOnlyCfg)
        val panMove = logic.onSingleMove(180f, 140f, viewOnlyCfg)
        assertTrue(panMove.any { it is RemoteGestureLogic.GestureAction.PanScreen })
    }

    @Test
    fun longPressToggleAndMultiTouchInterruptionPreventStuckMouseButton() {
        val logic = RemoteGestureLogic(touchSlopPx = 20f, doubleTapSlopPx = 100f)

        // Disabled long press never schedules or activates drag
        val noLp = defaultConfig.copy(longPressDragEnabled = false)
        val d1 = logic.onSingleDown(300f, 300f, 1000L, false, noLp)
        assertFalse(d1.any { it is RemoteGestureLogic.GestureAction.ScheduleLongPress })
        assertTrue(logic.onLongPressTimeout(noLp).isEmpty())
        logic.onSingleUpOrCancel(300f, 300f, 1500L, false, noLp)

        // Enabled long press triggers drag, and 2nd finger down releases left button cleanly
        logic.onSingleDown(300f, 300f, 2000L, false, defaultConfig)
        val lpStart = logic.onLongPressTimeout(defaultConfig)
        assertEquals(
            RemoteGestureLogic.DragTrigger.LONG_PRESS,
            lpStart.filterIsInstance<RemoteGestureLogic.GestureAction.StartLeftHoldDrag>().single().trigger
        )
        assertTrue(logic.isLeftHoldDragActive())

        val multiInterrupt = logic.onMultiTouchEntered()
        val endAct = multiInterrupt.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single()
        assertFalse(endAct.showSelectionBubble)
        assertFalse(logic.isLeftHoldDragActive())
    }

    @Test
    fun panViewportBySupportsOneXSlackAndZoomedPanWithZeroCoordinateDrift() {
        val viewW = 2480f
        val viewH = 1116f

        // 16:10 stream (2560x1600) on 20:9 phone at 1.0x has +/-347.2px horizontal slack
        val oneXPan = RemoteCoordinateMapper.panViewportBy(
            transform = RemoteCoordinateMapper.ViewportTransform(scale = 1.0f, panX = 0f, panY = 0f),
            viewWidth = viewW,
            viewHeight = viewH,
            streamWidth = 2560,
            streamHeight = 1600,
            dx = 150f,
            dy = 50f,
        )
        assertTrue(oneXPan.hasAnyPanRoom)
        assertTrue(oneXPan.moved)
        assertEquals(150f, oneXPan.transform.panX, 0.1f)
        assertEquals(0f, oneXPan.transform.panY, 0.1f)

        // Verify 0-drift coordinate round-trip while panned at 1.0x
        val rect1x = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, 2560, 1600, oneXPan.transform)
        val probeX = rect1x.left + rect1x.width * 0.4f
        val probeY = rect1x.top + rect1x.height * 0.6f
        val streamPt = RemoteCoordinateMapper.mapViewPointToStream(probeX, probeY, rect1x, 2560, 1600)
        assertTrue(streamPt.insideContent)
        val back1x = RemoteCoordinateMapper.mapStreamPointToView(streamPt.x, streamPt.y, rect1x, 2560, 1600)
        assertTrue(abs(back1x.x - probeX) < 2.0f)
        assertTrue(abs(back1x.y - probeY) < 2.0f)

        // Exact-fit 20:9 virtual display at 1.0x reports no pan room until zoomed
        val fullFit1x = RemoteCoordinateMapper.panViewportBy(
            transform = RemoteCoordinateMapper.ViewportTransform(scale = 1.0f, panX = 0f, panY = 0f),
            viewWidth = viewW,
            viewHeight = viewH,
            streamWidth = 2480,
            streamHeight = 1116,
            dx = 80f,
            dy = -60f,
        )
        assertFalse(fullFit1x.hasAnyPanRoom)
        assertFalse(fullFit1x.moved)

        // Quick zoom to 1.5x unlocks full 2D panning with sub-2px round-trip precision
        val zoomed15 = RemoteCoordinateMapper.applyQuickZoomPreset(
            prev = fullFit1x.transform,
            targetScale = 1.5f,
            viewWidth = viewW,
            viewHeight = viewH,
            streamWidth = 2480,
            streamHeight = 1116,
        )
        assertEquals(1.5f, zoomed15.scale, 0.01f)
        val panned15 = RemoteCoordinateMapper.panViewportBy(zoomed15, viewW, viewH, 2480, 1116, -240f, 160f)
        assertTrue(panned15.hasAnyPanRoom)
        assertTrue(panned15.moved)
        val rect15 = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, 2480, 1116, panned15.transform)
        val mapped15 = RemoteCoordinateMapper.mapViewPointToStream(1100f, 520f, rect15, 2480, 1116)
        assertTrue(mapped15.insideContent)
        val back15 = RemoteCoordinateMapper.mapStreamPointToView(mapped15.x, mapped15.y, rect15, 2480, 1116)
        assertTrue(abs(back15.x - 1100f) < 2.0f)
        assertTrue(abs(back15.y - 520f) < 2.0f)

        // Returning to 1.0x cleanly re-centers
        val reset = RemoteCoordinateMapper.applyQuickZoomPreset(panned15.transform, 1.0f, viewW, viewH, 2480, 1116)
        assertEquals(1.0f, reset.scale, 0.001f)
        assertEquals(0f, reset.panX, 0.001f)
        assertEquals(0f, reset.panY, 0.001f)
    }

    @Test
    fun sessionConfigAndGesturePrefsMergeRespectExplicitOverridesAndStoredFallback() {
        val spec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发机",
            hostAddress = "198.51.100.10",
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG,
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF,
            autoKeyboardOnInput = false,
            longPressDragEnabled = false,
        )
        val jsonStr = spec.toJson().toString()
        val parsed = RemoteSessionConfig.parseLaunchSpec(jsonStr)
        assertNotNull(parsed)
        assertEquals(RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG, parsed!!.singleFingerDragMode)
        assertEquals(RemoteSessionConfig.DoubleTapDragMode.OFF, parsed.doubleTapDragMode)
        assertFalse(parsed.autoKeyboardOnInput)
        assertFalse(parsed.longPressDragEnabled)

        val stored = RemoteGesturePrefs.GestureSettings(
            touchMode = RemoteSessionConfig.TouchControlMode.TRACKPAD,
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR,
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF,
            autoKeyboardOnInput = false,
            longPressDragEnabled = false,
        )

        // Legacy LaunchSpec omitting new fields inherits stored preferences
        val legacyJson = """{"host_address":"198.51.100.10","device_id":"dev_main"}"""
        val inherited = RemoteGesturePrefs.resolveLaunchGestureSettings(legacyJson, stored)
        assertEquals(RemoteSessionConfig.TouchControlMode.TRACKPAD, inherited.touchMode)
        assertEquals(RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR, inherited.singleFingerDragMode)
        assertEquals(RemoteSessionConfig.DoubleTapDragMode.OFF, inherited.doubleTapDragMode)
        assertFalse(inherited.autoKeyboardOnInput)
        assertFalse(inherited.longPressDragEnabled)

        // Explicit LaunchSpec fields override stored preferences while omitted ones remain intact
        val partialOverrideJson = """
            {
              "host_address":"198.51.100.10",
              "single_finger_drag_mode":"pan_screen",
              "auto_keyboard_on_input":true
            }
        """.trimIndent()
        val merged = RemoteGesturePrefs.resolveLaunchGestureSettings(partialOverrideJson, stored)
        assertEquals(RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN, merged.singleFingerDragMode)
        assertTrue(merged.autoKeyboardOnInput)
        assertEquals(RemoteSessionConfig.DoubleTapDragMode.OFF, merged.doubleTapDragMode)
        assertFalse(merged.longPressDragEnabled)
    }

    @Test
    fun clipboardBridgeParsesInputFocusResponsesSafely() {
        val editable = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, editable.editable)
        assertEquals("ibeam", editable.cursorKind)

        val nonEditable = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":false,"cursor_kind":"arrow"}}"""
        )
        assertEquals(false, nonEditable.editable)
        assertEquals("arrow", nonEditable.cursorKind)

        val inferredFromCursor = RemoteClipboardBridge.parseInputFocusResponse(
            """{"cursor_kind":"ibeam"}"""
        )
        assertEquals(true, inferredFromCursor.editable)
        assertEquals("ibeam", inferredFromCursor.cursorKind)

        val unsupported = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":false,"error":"unsupported_action"}"""
        )
        assertNull(unsupported.editable)
        assertNull(unsupported.cursorKind)

        val malformed = RemoteClipboardBridge.parseInputFocusResponse("not-valid-json")
        assertNull(malformed.editable)
        assertNull(malformed.cursorKind)
    }

    @Test
    fun droppedUpBeforeNextSingleDownReleasesStuckLeftHoldDragWithoutBubble() {
        val logic = RemoteGestureLogic(touchSlopPx = 20f, doubleTapSlopPx = 100f)

        // Start a left-hold drag via long press and move cursor
        logic.onSingleDown(300f, 300f, nowMs = 1000L, insideNavDeadZone = false, config = defaultConfig)
        val lpStart = logic.onLongPressTimeout(defaultConfig)
        assertTrue(lpStart.any { it is RemoteGestureLogic.GestureAction.StartLeftHoldDrag })
        assertTrue(logic.isLeftHoldDragActive())
        logic.onSingleMove(420f, 360f, defaultConfig)

        // Simulate dropped ACTION_UP / ACTION_CANCEL: a brand-new ACTION_DOWN arrives directly
        val nextDown = logic.onSingleDown(500f, 400f, nowMs = 2000L, insideNavDeadZone = false, config = defaultConfig)
        val release = nextDown.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single()
        assertFalse(release.showSelectionBubble)
        assertEquals(420f, release.x, 0.01f)
        assertEquals(360f, release.y, 0.01f)
        assertFalse(logic.isLeftHoldDragActive())
        // Fresh gesture still schedules normal long-press
        assertTrue(nextDown.any { it is RemoteGestureLogic.GestureAction.ScheduleLongPress })
    }

    @Test
    fun threeFingerTouchBlocksTwoFingerRightClickUntilAllFingersLift() {
        val logic = RemoteGestureLogic(touchSlopPx = 24f, doubleTapSlopPx = 120f)

        // 1. Clean 2-finger tap triggers right click once
        logic.onSingleDown(400f, 300f, nowMs = 1000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onMultiTouchPointerDown(pointerCount = 2, midX = 450f, midY = 320f)
        assertFalse(logic.hasHadThreeOrMoreFingers())
        val rightClick = logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig)
        assertNotNull(rightClick)
        assertEquals(450f, rightClick!!.x, 0.01f)
        assertEquals(320f, rightClick.y, 0.01f)
        // Re-evaluating pointer up before all fingers lift does not double-fire
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig))
        logic.onSingleUpOrCancel(400f, 300f, nowMs = 1100L, isCancel = false, config = defaultConfig)

        // 2. 3-finger gesture (1 -> 2 -> 3 -> 2 -> 1) must NEVER fire 2-finger right click
        logic.onSingleDown(400f, 300f, nowMs = 2000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onMultiTouchPointerDown(pointerCount = 2, midX = 450f, midY = 320f)
        logic.onMultiTouchPointerDown(pointerCount = 3, midX = 460f, midY = 330f)
        assertTrue(logic.hasHadThreeOrMoreFingers())
        assertTrue(logic.isTwoFingerMoved())
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 3, config = defaultConfig))
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig))
        // Still blocked if another finger touches down before final ACTION_UP
        logic.onMultiTouchPointerDown(pointerCount = 2, midX = 455f, midY = 325f)
        assertTrue(logic.hasHadThreeOrMoreFingers())
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig))

        // Lifting final finger clears 3-finger block
        logic.onSingleUpOrCancel(400f, 300f, nowMs = 2300L, isCancel = false, config = defaultConfig)
        assertFalse(logic.hasHadThreeOrMoreFingers())

        // 3. Subsequent clean 2-finger tap works again
        logic.onSingleDown(600f, 350f, nowMs = 3000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onMultiTouchPointerDown(pointerCount = 2, midX = 640f, midY = 360f)
        val nextRightClick = logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig)
        assertNotNull(nextRightClick)
        assertEquals(640f, nextRightClick!!.x, 0.01f)
        logic.onSingleUpOrCancel(600f, 350f, nowMs = 3080L, isCancel = false, config = defaultConfig)

        // 4. Moving 2 fingers past slop, then touching 3rd finger, never resets twoFingerMoved
        logic.onSingleDown(200f, 200f, nowMs = 4000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onMultiTouchPointerDown(pointerCount = 2, midX = 250f, midY = 220f)
        logic.onMultiTouchMove(pointerCount = 2, midX = 320f, midY = 220f)
        assertTrue(logic.isTwoFingerMoved())
        logic.onMultiTouchPointerDown(pointerCount = 3, midX = 320f, midY = 220f)
        assertTrue(logic.isTwoFingerMoved())
        assertTrue(logic.hasHadThreeOrMoreFingers())
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 3, config = defaultConfig))
        assertNull(logic.onMultiTouchPointerUp(pointerCount = 2, config = defaultConfig))
        logic.onSingleUpOrCancel(200f, 200f, nowMs = 4200L, isCancel = true, config = defaultConfig)
        assertFalse(logic.hasHadThreeOrMoreFingers())
    }

    @Test
    fun gesturePrefsTimestampPreventsRollbackAndSupportsBridgePatchSync() {
        val drawerSaved = RemoteGesturePrefs.GestureSettings(
            touchMode = RemoteSessionConfig.TouchControlMode.TRACKPAD,
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG,
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.OFF,
            autoKeyboardOnInput = false,
            longPressDragEnabled = false,
            updatedAtMs = 5_000L,
        )

        // 1. Un-timestamped LaunchSpec with stale defaults MUST NOT roll back drawer edits
        val staleUntimestampedSpec = """
            {
              "host_address":"198.51.100.10",
              "touch_mode":"direct",
              "single_finger_drag_mode":"pan_screen",
              "double_tap_drag_mode":"left_hold_drag",
              "auto_keyboard_on_input":true,
              "long_press_drag_enabled":true
            }
        """.trimIndent()
        val keptAfterUntimestamped = RemoteGesturePrefs.resolveLaunchGestureSettings(staleUntimestampedSpec, drawerSaved)
        assertEquals(drawerSaved, keptAfterUntimestamped)

        // 2. Older timestamped LaunchSpec MUST NOT roll back drawer edits
        val staleTimestampedSpec = """
            {
              "host_address":"198.51.100.10",
              "touch_mode":"direct",
              "single_finger_drag_mode":"pan_screen",
              "updated_at_ms":4999
            }
        """.trimIndent()
        val keptAfterOlder = RemoteGesturePrefs.resolveLaunchGestureSettings(staleTimestampedSpec, drawerSaved)
        assertEquals(drawerSaved, keptAfterOlder)

        // 3. Strictly newer timestamped LaunchSpec overrides explicit fields and advances updatedAtMs
        val newerSpec = """
            {
              "host_address":"198.51.100.10",
              "single_finger_drag_mode":"move_cursor",
              "auto_keyboard_on_input":true,
              "updated_at_ms":6500
            }
        """.trimIndent()
        val updatedFromNewer = RemoteGesturePrefs.resolveLaunchGestureSettings(newerSpec, drawerSaved)
        assertEquals(RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR, updatedFromNewer.singleFingerDragMode)
        assertTrue(updatedFromNewer.autoKeyboardOnInput)
        assertEquals(RemoteSessionConfig.TouchControlMode.TRACKPAD, updatedFromNewer.touchMode)
        assertEquals(RemoteSessionConfig.DoubleTapDragMode.OFF, updatedFromNewer.doubleTapDragMode)
        assertEquals(6_500L, updatedFromNewer.updatedAtMs)

        // 4. Bridge JSON patch round-trip and validation
        val patched = RemoteGesturePrefs.parseGesturePrefsPatch(
            rawJson = """{"touch_mode":"direct","single_finger_drag_mode":"pan_screen","long_press_drag_enabled":true}""",
            base = drawerSaved,
            nowMs = 7_777L,
        )
        assertNotNull(patched)
        assertEquals(RemoteSessionConfig.TouchControlMode.DIRECT, patched!!.touchMode)
        assertEquals(RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN, patched.singleFingerDragMode)
        assertEquals(RemoteSessionConfig.DoubleTapDragMode.OFF, patched.doubleTapDragMode)
        assertFalse(patched.autoKeyboardOnInput)
        assertTrue(patched.longPressDragEnabled)
        assertEquals(7_777L, patched.updatedAtMs)

        val serialized = patched.toJson()
        assertEquals("direct", serialized.getString("touch_mode"))
        assertEquals("pan_screen", serialized.getString("single_finger_drag_mode"))
        assertEquals("off", serialized.getString("double_tap_drag_mode"))
        assertFalse(serialized.getBoolean("auto_keyboard_on_input"))
        assertTrue(serialized.getBoolean("long_press_drag_enabled"))
        assertEquals(7_777L, serialized.getLong("updated_at_ms"))

        assertNull(RemoteGesturePrefs.parseGesturePrefsPatch("{}", drawerSaved, nowMs = 8_000L))
        assertNull(RemoteGesturePrefs.parseGesturePrefsPatch("not-json", drawerSaved, nowMs = 8_000L))
    }

    @Test
    fun clipboardBridgeValidatesTargetHostIdStrictly() {
        assertFalse(RemoteClipboardBridge.isValidTargetHostId(null))
        assertFalse(RemoteClipboardBridge.isValidTargetHostId(""))
        assertFalse(RemoteClipboardBridge.isValidTargetHostId("   "))
        assertFalse(RemoteClipboardBridge.isValidTargetHostId("dev_local"))
        assertFalse(RemoteClipboardBridge.isValidTargetHostId("DEV_LOCAL"))
        assertTrue(RemoteClipboardBridge.isValidTargetHostId("dev_pc_main"))
        assertTrue(RemoteClipboardBridge.isValidTargetHostId("host-win-01"))
    }

    @Test
    fun doubleTapHoldDragNeverTriggersSingleFingerPanDuringOrAcrossVerticalSweeps() {
        val logic = RemoteGestureLogic(touchSlopPx = 20f, doubleTapSlopPx = 120f)
        val panConfig = defaultConfig.copy(
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN,
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG,
        )

        // Tap 1 down & up (clean click, zero pan)
        val d1 = logic.onSingleDown(500f, 320f, nowMs = 1_000L, insideNavDeadZone = false, config = panConfig)
        assertFalse(d1.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        val u1 = logic.onSingleUpOrCancel(500f, 320f, nowMs = 1_040L, isCancel = false, config = panConfig)
        assertTrue(u1.any { it is RemoteGestureLogic.GestureAction.SendLeftClick })
        assertFalse(u1.any { it is RemoteGestureLogic.GestureAction.PanScreen })

        // Tap 2 down within double-tap window and sweep vertically up/down (previously collided with QuickScale)
        val d2 = logic.onSingleDown(506f, 325f, nowMs = 1_190L, insideNavDeadZone = false, config = panConfig)
        assertTrue(logic.isPendingDoubleTapDrag())
        assertFalse(d2.any { it is RemoteGestureLogic.GestureAction.PanScreen })

        val sweepPoints = listOf(506f to 360f, 512f to 480f, 520f to 220f, 640f to 390f)
        var sawStart = false
        for ((x, y) in sweepPoints) {
            val acts = logic.onSingleMove(x, y, panConfig)
            assertFalse("Double-tap hold drag must never emit PanScreen", acts.any { it is RemoteGestureLogic.GestureAction.PanScreen })
            if (acts.any { it is RemoteGestureLogic.GestureAction.StartLeftHoldDrag }) {
                sawStart = true
            }
            assertTrue(acts.any { it is RemoteGestureLogic.GestureAction.MoveLeftHoldDrag })
            assertTrue(logic.isLeftHoldDragActive())
        }
        assertTrue(sawStart)

        // Release ends left-hold drag cleanly with selection bubble and zero PanScreen
        val u2 = logic.onSingleUpOrCancel(640f, 390f, nowMs = 1_600L, isCancel = false, config = panConfig)
        val endAct = u2.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single()
        assertTrue(endAct.showSelectionBubble)
        assertFalse(u2.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        assertFalse(logic.isLeftHoldDragActive())

        // Subsequent fresh single-finger drag resumes normal single-finger PanScreen
        logic.onSingleDown(700f, 400f, nowMs = 1_750L, insideNavDeadZone = false, config = panConfig)
        assertFalse(logic.isPendingDoubleTapDrag())
        val freshPan = logic.onSingleMove(760f, 410f, panConfig)
        assertTrue(freshPan.any { it is RemoteGestureLogic.GestureAction.PanScreen })
        assertFalse(freshPan.any { it is RemoteGestureLogic.GestureAction.StartLeftHoldDrag })
        logic.onSingleUpOrCancel(760f, 410f, nowMs = 1_850L, isCancel = false, config = panConfig)
    }

    @Test
    fun secondFingerInterruptingDoubleTapHoldDragSafelyReleasesLeftButton() {
        val logic = RemoteGestureLogic(touchSlopPx = 20f, doubleTapSlopPx = 120f)

        // Activate DOUBLE_TAP_HOLD_DRAG
        logic.onSingleDown(400f, 300f, nowMs = 2_000L, insideNavDeadZone = false, config = defaultConfig)
        logic.onSingleUpOrCancel(400f, 300f, nowMs = 2_040L, isCancel = false, config = defaultConfig)
        logic.onSingleDown(405f, 305f, nowMs = 2_200L, insideNavDeadZone = false, config = defaultConfig)
        val dragStart = logic.onSingleMove(460f, 340f, defaultConfig)
        assertEquals(
            RemoteGestureLogic.DragTrigger.DOUBLE_TAP_HOLD,
            dragStart.filterIsInstance<RemoteGestureLogic.GestureAction.StartLeftHoldDrag>().single().trigger,
        )
        assertTrue(logic.isLeftHoldDragActive())

        // Second finger arrives mid-drag -> must release PC left mouse button immediately without bubble
        val interrupted = logic.onMultiTouchPointerDown(pointerCount = 2, midX = 520f, midY = 380f)
        val endLeft = interrupted.filterIsInstance<RemoteGestureLogic.GestureAction.EndLeftHoldDrag>().single()
        assertFalse(endLeft.showSelectionBubble)
        assertEquals(460f, endLeft.x, 0.01f)
        assertEquals(340f, endLeft.y, 0.01f)
        assertFalse(logic.isLeftHoldDragActive())
        assertFalse(logic.isPendingDoubleTapDrag())

        // Subsequent single-move events while still in multi-touch emit no drag/pan actions
        assertTrue(logic.onSingleMove(540f, 390f, defaultConfig).isEmpty())

        // Final finger lift resets cleanly without double-releasing left button
        val finalUp = logic.onSingleUpOrCancel(540f, 390f, nowMs = 2_500L, isCancel = false, config = defaultConfig)
        assertFalse(finalUp.any { it is RemoteGestureLogic.GestureAction.EndLeftHoldDrag })
        assertFalse(logic.isLeftHoldDragActive())
    }
}
