package io.github.jurybu.catlink.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.roundToLong

class RemoteEdgeAutoPannerTest {

    private val viewW = 2480f
    private val viewH = 1116f
    private val density = 3.0f

    @Test
    fun centerSafeZoneAlwaysProducesZeroMovement() {
        val panner = RemoteEdgeAutoPanner(density = density)
        val zonePx = RemoteEdgeAutoPanner.computeEffectiveZonePx(viewW, viewH, density)
        // 44dp * 3 = 132px <= 1116 * 0.14 (156.24px)
        assertEquals(132f, zonePx, 0.01f)

        val safePoints = listOf(
            viewW * 0.5f to viewH * 0.5f,
            zonePx + 1f to zonePx + 1f,
            viewW - zonePx - 1f to viewH - zonePx - 1f,
            viewW * 0.25f to viewH * 0.75f,
            viewW * 0.75f to viewH * 0.25f,
        )

        var nowMs = 1_000L
        for ((x, y) in safePoints) {
            assertFalse(
                "Point ($x, $y) must remain outside edge zone",
                panner.isInEdgeZone(x, y, viewW, viewH),
            )
            for (frame in 0 until 20) {
                nowMs += 16L
                val step = panner.step(x, y, viewW, viewH, nowMs)
                assertEquals(0f, step.panDx, 0.0001f)
                assertEquals(0f, step.panDy, 0.0001f)
                assertFalse(step.isPanning)
                assertFalse(step.inEdgeZone)
                assertFalse(step.activeLeft)
                assertFalse(step.activeTop)
                assertFalse(step.activeRight)
                assertFalse(step.activeBottom)
            }
        }
    }

    @Test
    fun fourEdgesProduceExactExpectedPanDirectionSigns() {
        fun drivePastHold(x: Float, y: Float): RemoteEdgeAutoPanner.PanStep {
            val panner = RemoteEdgeAutoPanner(density = density)
            panner.step(x, y, viewW, viewH, nowMs = 0L)
            panner.step(x, y, viewW, viewH, nowMs = 140L)
            return panner.step(x, y, viewW, viewH, nowMs = 156L)
        }

        // Right edge -> shift viewport content left (panDx < 0) to reveal further-right desktop area
        val rightStep = drivePastHold(viewW - 10f, viewH * 0.5f)
        assertTrue(rightStep.inEdgeZone)
        assertTrue(rightStep.isPanning)
        assertTrue("Expected panDx < 0 at right edge, got ${rightStep.panDx}", rightStep.panDx < 0f)
        assertEquals(0f, rightStep.panDy, 0.0001f)
        assertTrue(rightStep.activeRight)
        assertFalse(rightStep.activeLeft)
        assertFalse(rightStep.activeTop)
        assertFalse(rightStep.activeBottom)

        // Left edge -> shift viewport content right (panDx > 0) to reveal further-left desktop area
        val leftStep = drivePastHold(10f, viewH * 0.5f)
        assertTrue(leftStep.inEdgeZone)
        assertTrue(leftStep.isPanning)
        assertTrue("Expected panDx > 0 at left edge, got ${leftStep.panDx}", leftStep.panDx > 0f)
        assertEquals(0f, leftStep.panDy, 0.0001f)
        assertTrue(leftStep.activeLeft)
        assertFalse(leftStep.activeRight)
        assertFalse(leftStep.activeTop)
        assertFalse(leftStep.activeBottom)

        // Bottom edge -> shift viewport content up (panDy < 0) to reveal further-down desktop area
        val bottomStep = drivePastHold(viewW * 0.5f, viewH - 10f)
        assertTrue(bottomStep.inEdgeZone)
        assertTrue(bottomStep.isPanning)
        assertEquals(0f, bottomStep.panDx, 0.0001f)
        assertTrue("Expected panDy < 0 at bottom edge, got ${bottomStep.panDy}", bottomStep.panDy < 0f)
        assertTrue(bottomStep.activeBottom)
        assertFalse(bottomStep.activeTop)
        assertFalse(bottomStep.activeLeft)
        assertFalse(bottomStep.activeRight)

        // Top edge -> shift viewport content down (panDy > 0) to reveal further-up desktop area
        val topStep = drivePastHold(viewW * 0.5f, 10f)
        assertTrue(topStep.inEdgeZone)
        assertTrue(topStep.isPanning)
        assertEquals(0f, topStep.panDx, 0.0001f)
        assertTrue("Expected panDy > 0 at top edge, got ${topStep.panDy}", topStep.panDy > 0f)
        assertTrue(topStep.activeTop)
        assertFalse(topStep.activeBottom)
        assertFalse(topStep.activeLeft)
        assertFalse(topStep.activeRight)
    }

    @Test
    fun holdDelayBlocksAccidentalEdgeBrushesAndResetsImmediatelyOnReturnToCenter() {
        val panner = RemoteEdgeAutoPanner(density = density)
        val rightEdgeX = viewW - 8f
        val centerX = viewW * 0.5f
        val centerY = viewH * 0.5f

        // Enter edge zone at t=1000ms
        val enter = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_000L)
        assertTrue(enter.inEdgeZone)
        assertFalse(enter.isPanning)
        assertEquals(0f, enter.panDx, 0.0001f)

        // Still below 140ms threshold at t=1139ms -> must remain completely stationary
        val almostReady = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_139L)
        assertTrue(almostReady.inEdgeZone)
        assertFalse(almostReady.isPanning)
        assertEquals(0f, almostReady.panDx, 0.0001f)
        assertFalse(almostReady.activeRight)

        // Reaching 140ms threshold starts panning
        val started = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_140L)
        assertTrue(started.inEdgeZone)
        assertTrue(started.isPanning)
        assertTrue(started.panDx < 0f)
        assertTrue(started.activeRight)

        // Return to center safe area -> instant stop and timer reset
        val braked = panner.step(centerX, centerY, viewW, viewH, nowMs = 1_156L)
        assertFalse(braked.inEdgeZone)
        assertFalse(braked.isPanning)
        assertEquals(0f, braked.panDx, 0.0001f)
        assertEquals(0f, braked.panDy, 0.0001f)
        assertFalse(braked.activeRight)

        // Re-enter edge zone at t=1170ms -> must dwell another full 140ms (>= 1310ms)
        val reEnter = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_170L)
        assertTrue(reEnter.inEdgeZone)
        assertFalse(reEnter.isPanning)

        val stillWaiting = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_309L)
        assertTrue(stillWaiting.inEdgeZone)
        assertFalse(stillWaiting.isPanning)
        assertEquals(0f, stillWaiting.panDx, 0.0001f)

        val resumed = panner.step(rightEdgeX, centerY, viewW, viewH, nowMs = 1_326L)
        assertTrue(resumed.inEdgeZone)
        assertTrue(resumed.isPanning)
        assertTrue(resumed.panDx < 0f)
    }

    @Test
    fun quadraticAccelerationAndFrameRateIndependenceAcross60HzAnd120Hz() {
        val zonePx = RemoteEdgeAutoPanner.computeEffectiveZonePx(viewW, viewH, density)
        val centerY = viewH * 0.5f

        fun singleFrameSpeedPxPerSec(depth: Float): Float {
            val panner = RemoteEdgeAutoPanner(density = density)
            val x = (viewW - zonePx) + zonePx * depth
            panner.step(x, centerY, viewW, viewH, nowMs = 0L)
            panner.step(x, centerY, viewW, viewH, nowMs = 140L)
            val step = panner.step(x, centerY, viewW, viewH, nowMs = 160L) // dt = 0.02s
            return abs(step.panDx) / 0.02f
        }

        val speedShallow = singleFrameSpeedPxPerSec(0.15f)
        val speedMid = singleFrameSpeedPxPerSec(0.50f)
        val speedMax = singleFrameSpeedPxPerSec(1.00f)

        val expectedMinPx = RemoteEdgeAutoPanner.MIN_SPEED_DP_PER_SEC * density
        val expectedMaxPx = RemoteEdgeAutoPanner.MAX_SPEED_DP_PER_SEC * density
        val expectedMidPx = expectedMinPx + (expectedMaxPx - expectedMinPx) * 0.25f

        assertTrue("Deeper edge contact must pan faster: $speedShallow < $speedMid < $speedMax", speedShallow < speedMid && speedMid < speedMax)
        assertEquals(expectedMidPx, speedMid, 0.5f)
        assertEquals(expectedMaxPx, speedMax, 0.5f)

        // 120Hz (8.33ms x 12 = 100ms) vs 60Hz (16.67ms x 6 = 100ms): accumulated displacement diff < 2%
        val testX = viewW - zonePx * 0.25f // depth = 0.75
        val panner120 = RemoteEdgeAutoPanner(density = density)
        panner120.step(testX, centerY, viewW, viewH, nowMs = 0L)
        panner120.step(testX, centerY, viewW, viewH, nowMs = 140L)
        var totalDx120 = 0f
        for (i in 1..12) {
            val t = 140L + (i * (100.0 / 12.0)).roundToLong()
            totalDx120 += panner120.step(testX, centerY, viewW, viewH, nowMs = t).panDx
        }

        val panner60 = RemoteEdgeAutoPanner(density = density)
        panner60.step(testX, centerY, viewW, viewH, nowMs = 0L)
        panner60.step(testX, centerY, viewW, viewH, nowMs = 140L)
        var totalDx60 = 0f
        for (i in 1..6) {
            val t = 140L + (i * (100.0 / 6.0)).roundToLong()
            totalDx60 += panner60.step(testX, centerY, viewW, viewH, nowMs = t).panDx
        }

        assertTrue(totalDx120 < 0f && totalDx60 < 0f)
        val relDiff = abs(totalDx120 - totalDx60) / abs(totalDx60)
        assertTrue(
            "Expected < 2% difference between 120Hz ($totalDx120) and 60Hz ($totalDx60), got ${relDiff * 100f}%",
            relDiff < 0.02f,
        )

        // Frame-drop spike (500ms stall) must clamp dt to MAX_DT_SEC (0.05s) without teleporting
        val stallPanner = RemoteEdgeAutoPanner(density = density)
        stallPanner.step(viewW, centerY, viewW, viewH, nowMs = 0L)
        stallPanner.step(viewW, centerY, viewW, viewH, nowMs = 140L)
        val stallStep = stallPanner.step(viewW, centerY, viewW, viewH, nowMs = 640L)
        assertEquals(expectedMaxPx * RemoteEdgeAutoPanner.MAX_DT_SEC, abs(stallStep.panDx), 0.5f)
    }

    @Test
    fun diagonalCornersPanBothAxesSimultaneously() {
        val panner = RemoteEdgeAutoPanner(density = density)
        // Bottom-right corner
        panner.step(viewW - 5f, viewH - 5f, viewW, viewH, nowMs = 0L)
        panner.step(viewW - 5f, viewH - 5f, viewW, viewH, nowMs = 140L)
        val brStep = panner.step(viewW - 5f, viewH - 5f, viewW, viewH, nowMs = 160L)
        assertTrue(brStep.isPanning)
        assertTrue(brStep.panDx < 0f)
        assertTrue(brStep.panDy < 0f)
        assertTrue(brStep.activeRight)
        assertTrue(brStep.activeBottom)
        assertFalse(brStep.activeLeft)
        assertFalse(brStep.activeTop)

        // Top-left corner
        panner.reset()
        panner.step(5f, 5f, viewW, viewH, nowMs = 500L)
        panner.step(5f, 5f, viewW, viewH, nowMs = 640L)
        val tlStep = panner.step(5f, 5f, viewW, viewH, nowMs = 660L)
        assertTrue(tlStep.isPanning)
        assertTrue(tlStep.panDx > 0f)
        assertTrue(tlStep.panDy > 0f)
        assertTrue(tlStep.activeLeft)
        assertTrue(tlStep.activeTop)
        assertFalse(tlStep.activeRight)
        assertFalse(tlStep.activeBottom)
    }

    @Test
    fun navigationBarEdgeInsetsShiftHotZoneInwardSoUsersNeverEnterNavDeadZone() {
        val panner = RemoteEdgeAutoPanner(density = density)
        val navDeadZonePx = 144f // 48dp on 3x display
        val rightNavInsets = RemoteEdgeAutoPanner.EdgeInsets(rightPx = navDeadZonePx)

        // safeRight = 2480 - 144 = 2336; zonePx = 132 -> hot-zone starts at x > 2204
        val insideMoatInnerEdgeX = 2300f
        val centerY = viewH * 0.5f

        // Without insets, x=2300 is still inside central safe area (2480 - 132 = 2348)
        assertFalse(panner.isInEdgeZone(insideMoatInnerEdgeX, centerY, viewW, viewH))

        // With right nav bar insets, x=2300 triggers right edge auto-pan without touching nav dead zone
        assertTrue(panner.isInEdgeZone(insideMoatInnerEdgeX, centerY, viewW, viewH, rightNavInsets))
        panner.step(insideMoatInnerEdgeX, centerY, viewW, viewH, nowMs = 0L, insets = rightNavInsets)
        panner.step(insideMoatInnerEdgeX, centerY, viewW, viewH, nowMs = 140L, insets = rightNavInsets)
        val stepRight = panner.step(insideMoatInnerEdgeX, centerY, viewW, viewH, nowMs = 160L, insets = rightNavInsets)
        assertTrue(stepRight.isPanning)
        assertTrue(stepRight.panDx < 0f)
        assertTrue(stepRight.activeRight)

        // Left nav bar inset shifts left hot-zone inward to [144, 276)
        val leftNavInsets = RemoteEdgeAutoPanner.EdgeInsets(leftPx = navDeadZonePx)
        assertFalse(panner.isInEdgeZone(200f, centerY, viewW, viewH))
        assertTrue(panner.isInEdgeZone(200f, centerY, viewW, viewH, leftNavInsets))

        // Bottom nav bar inset shifts bottom hot-zone upward to (1116 - 144 - 132 = 840, 972]
        val bottomNavInsets = RemoteEdgeAutoPanner.EdgeInsets(bottomPx = navDeadZonePx)
        assertFalse(panner.isInEdgeZone(viewW * 0.5f, 920f, viewW, viewH))
        assertTrue(panner.isInEdgeZone(viewW * 0.5f, 920f, viewW, viewH, bottomNavInsets))
    }

    @Test
    fun smallViewportCapsZoneAt14PercentAndInvalidOrOverlappingInputsReturnStationary() {
        // On 1600x720 @ 3x: raw 44dp = 132px > 720 * 0.14 = 100.8px -> capped at 100.8px (>= 72% central safe area)
        val smallZone = RemoteEdgeAutoPanner.computeEffectiveZonePx(1600f, 720f, density)
        assertEquals(720f * 0.14f, smallZone, 0.05f)
        assertFalse(RemoteEdgeAutoPanner.isInEdgeZone(800f, 102f, 1600f, 720f, density))
        assertTrue(RemoteEdgeAutoPanner.isInEdgeZone(800f, 99f, 1600f, 720f, density))

        val panner = RemoteEdgeAutoPanner(density = density)
        // Overlapping opposite zones caused by huge insets -> safely stationary
        val hugeInsets = RemoteEdgeAutoPanner.EdgeInsets(leftPx = 1200f, rightPx = 1200f, topPx = 500f, bottomPx = 500f)
        val overlapStep = panner.step(1240f, 558f, viewW, viewH, nowMs = 500L, insets = hugeInsets)
        assertFalse(overlapStep.inEdgeZone)
        assertFalse(overlapStep.isPanning)
        assertEquals(0f, overlapStep.panDx, 0.0001f)
        assertEquals(0f, overlapStep.panDy, 0.0001f)

        // Zero/negative viewport and non-finite coordinates -> safely stationary
        for (invalid in listOf(
            panner.step(10f, 10f, 0f, viewH, nowMs = 500L),
            panner.step(10f, 10f, viewW, -10f, nowMs = 500L),
            panner.step(Float.NaN, 500f, viewW, viewH, nowMs = 500L),
            panner.step(500f, Float.POSITIVE_INFINITY, viewW, viewH, nowMs = 500L),
        )) {
            assertFalse(invalid.inEdgeZone)
            assertFalse(invalid.isPanning)
            assertEquals(0f, invalid.panDx, 0.0001f)
            assertEquals(0f, invalid.panDy, 0.0001f)
        }
    }

    @Test
    fun integrationWithCoordinateMapperPansSmoothlyToRightEdgeAt2Point1xZoom() {
        val streamW = 2560
        val streamH = 1600
        val zoomScale = 2.1f
        val (maxPanX, _) = RemoteCoordinateMapper.maxPanBounds(zoomScale, viewW, viewH, streamW, streamH)
        assertTrue("2.1x zoom must have horizontal pan room", maxPanX > 500f)

        var transform = RemoteCoordinateMapper.ViewportTransform(scale = zoomScale, panX = 0f, panY = 0f)
        val panner = RemoteEdgeAutoPanner(density = density)
        val dragX = viewW - 2f
        val dragY = viewH * 0.5f

        val initialRect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, streamW, streamH, transform)
        val initialStreamPt = RemoteCoordinateMapper.mapViewPointToStream(dragX, dragY, initialRect, streamW, streamH)
        var prevStreamX = initialStreamPt.x
        var movedFrames = 0
        var reachedRightBound = false

        // Simulate 120Hz animation loop (8.33ms per frame) up to 2.5 seconds
        for (frame in 0..300) {
            val nowMs = (frame * (1000.0 / 120.0)).roundToLong()
            val step = panner.step(dragX, dragY, viewW, viewH, nowMs)
            if (!step.isPanning) continue

            val panRes = RemoteCoordinateMapper.panViewportBy(
                transform = transform,
                viewWidth = viewW,
                viewHeight = viewH,
                streamWidth = streamW,
                streamHeight = streamH,
                dx = step.panDx,
                dy = step.panDy,
            )
            if (panRes.moved) {
                movedFrames++
                assertTrue("panX must decrease while dragging right edge", panRes.transform.panX < transform.panX)
                transform = panRes.transform
                val contentRect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, streamW, streamH, transform)
                val mappedPt = RemoteCoordinateMapper.mapViewPointToStream(dragX, dragY, contentRect, streamW, streamH)
                assertTrue(
                    "Mapped remote stream X must monotonically increase: prev=$prevStreamX, next=${mappedPt.x}",
                    mappedPt.x >= prevStreamX,
                )
                prevStreamX = mappedPt.x
            } else {
                reachedRightBound = true
                break
            }
        }

        assertTrue("Should pan smoothly across many frames, movedFrames=$movedFrames", movedFrames >= 20)
        assertTrue("Should reach exact right boundary within 2.5s", reachedRightBound)
        assertEquals(-maxPanX, transform.panX, 0.1f)
        assertTrue(
            "Remote cursor X must progress from ${initialStreamPt.x} all the way to right edge ($streamW), got $prevStreamX",
            prevStreamX >= streamW - 3 && prevStreamX > initialStreamPt.x + 400,
        )
    }

    @Test
    fun dualAxisSafeSpanCapGuaranteesAtLeast72PercentCentralSafeAreaUnderLargeInsets() {
        // Vertical axis shrunk heavily by insets while horizontal axis stays wide
        val largeVerticalInsets = RemoteEdgeAutoPanner.EdgeInsets(
            leftPx = 144f,
            topPx = 100f,
            rightPx = 0f,
            bottomPx = 416f,
        )
        // safeW = 2480 - 144 = 2336 -> zoneX = min(132, 2336 * 0.14 = 327.04) = 132
        // safeH = 1116 - 516 = 600 -> zoneY = min(132, 600 * 0.14 = 84) = 84 (central safe area = 432/600 = 72%)
        val safeW = viewW - 144f
        val safeH = viewH - 516f
        val expectedZoneX = RemoteEdgeAutoPanner.computeAxisZonePx(safeW, density)
        val expectedZoneY = RemoteEdgeAutoPanner.computeAxisZonePx(safeH, density)
        assertEquals(132f, expectedZoneX, 0.01f)
        assertEquals(84f, expectedZoneY, 0.01f)

        val centralRatioX = (safeW - expectedZoneX * 2f) / safeW
        val centralRatioY = (safeH - expectedZoneY * 2f) / safeH
        assertTrue("Expected central X ratio >= 0.72, got $centralRatioX", centralRatioX >= 0.72f - 1e-5f)
        assertTrue("Expected central Y ratio >= 0.72, got $centralRatioY", centralRatioY >= 0.72f - 1e-5f)

        // Just inside vertical central safe area (y = 100 + 84 + 1 = 185 and y = 700 - 84 - 1 = 615) -> NO hit
        assertFalse(
            RemoteEdgeAutoPanner.isInEdgeZone(viewW * 0.5f, 185f, viewW, viewH, density, largeVerticalInsets)
        )
        assertFalse(
            RemoteEdgeAutoPanner.isInEdgeZone(viewW * 0.5f, 615f, viewW, viewH, density, largeVerticalInsets)
        )
        // Just inside vertical hot-zones (y = 182 and y = 618) -> hits top and bottom respectively
        val topHit = RemoteEdgeAutoPanner.evaluateEdgeZone(viewW * 0.5f, 182f, viewW, viewH, density, largeVerticalInsets)
        assertTrue(topHit.inTop)
        assertFalse(topHit.inBottom)
        val bottomHit = RemoteEdgeAutoPanner.evaluateEdgeZone(viewW * 0.5f, 618f, viewW, viewH, density, largeVerticalInsets)
        assertTrue(bottomHit.inBottom)
        assertFalse(bottomHit.inTop)

        // Meanwhile X axis retains full 132px hot-zone instead of being shrunk by safeH
        assertTrue(
            RemoteEdgeAutoPanner.isInEdgeZone(144f + 130f, 400f, viewW, viewH, density, largeVerticalInsets)
        )
        assertFalse(
            RemoteEdgeAutoPanner.isInEdgeZone(144f + 134f, 400f, viewW, viewH, density, largeVerticalInsets)
        )
    }

    @Test
    fun gesturePillBottomInsetIsNotInflatedTo48dpWhileSideThreeButtonNavUsesDeadZone() {
        val deadZone48dpPx = 48f * density // 144px
        val gesturePillBottomPx = (20f * density).toInt() // 60px (20dp full-screen gesture pill)

        // Full-screen gesture pill reports BOTTOM with 60px inset -> must stay 60px, NOT 144px
        val pillInsets = RemoteEdgeAutoPanner.computeInsetsForNav(
            navSide = RemoteAntiMisclickLayout.SystemNavSide.BOTTOM,
            effectiveDeadZonePx = deadZone48dpPx,
            navBottomInsetPx = gesturePillBottomPx,
        )
        assertEquals(0f, pillInsets.leftPx, 0.01f)
        assertEquals(0f, pillInsets.rightPx, 0.01f)
        assertEquals(60f, pillInsets.bottomPx, 0.01f)

        // With 60px bottom inset, safeBottom = 1056, zoneY = 132 -> bottom hot-zone starts at y > 924.
        // At y = 900 (which would wrongly trigger if bottom were inflated to 144px -> threshold 840), must stay safe!
        assertFalse(RemoteEdgeAutoPanner.isInEdgeZone(viewW * 0.5f, 900f, viewW, viewH, density, pillInsets))
        assertTrue(RemoteEdgeAutoPanner.isInEdgeZone(viewW * 0.5f, 960f, viewW, viewH, density, pillInsets))

        // Real bottom 3-button nav naturally reports ~48dp (144px) -> preserved directly
        val bottomThreeBtnInsets = RemoteEdgeAutoPanner.computeInsetsForNav(
            navSide = RemoteAntiMisclickLayout.SystemNavSide.BOTTOM,
            effectiveDeadZonePx = deadZone48dpPx,
            navBottomInsetPx = 144,
        )
        assertEquals(144f, bottomThreeBtnInsets.bottomPx, 0.01f)

        // Side 3-button nav uses effectiveDeadZonePx on its own side only
        val rightThreeBtnInsets = RemoteEdgeAutoPanner.computeInsetsForNav(
            navSide = RemoteAntiMisclickLayout.SystemNavSide.RIGHT,
            effectiveDeadZonePx = deadZone48dpPx,
            navBottomInsetPx = 0,
        )
        assertEquals(0f, rightThreeBtnInsets.leftPx, 0.01f)
        assertEquals(deadZone48dpPx, rightThreeBtnInsets.rightPx, 0.01f)
        assertEquals(0f, rightThreeBtnInsets.bottomPx, 0.01f)

        val leftThreeBtnInsets = RemoteEdgeAutoPanner.computeInsetsForNav(
            navSide = RemoteAntiMisclickLayout.SystemNavSide.LEFT,
            effectiveDeadZonePx = deadZone48dpPx,
            navBottomInsetPx = 0,
        )
        assertEquals(deadZone48dpPx, leftThreeBtnInsets.leftPx, 0.01f)
        assertEquals(0f, leftThreeBtnInsets.rightPx, 0.01f)
        assertEquals(0f, leftThreeBtnInsets.bottomPx, 0.01f)
    }

    @Test
    fun dragStartingInsideEdgeSuppressesAutoPanWhenDraggingTowardCenterAndReleasesOnExitOrPush() {
        val panner = RemoteEdgeAutoPanner(density = density)
        val zonePx = RemoteEdgeAutoPanner.computeAxisZonePx(viewW, density) // 132px
        val centerY = viewH * 0.5f
        val rightThreshold = viewW - zonePx // 2348px

        // Start drag already inside right edge hot-zone at depth = 0.40 (x = 2400.8)
        val startX = rightThreshold + zonePx * 0.40f
        panner.onDragStart(startX, centerY, viewW, viewH)

        // Slowly drag toward screen center across 300ms while still inside right hot-zone -> 0 movement!
        val inwardXs = listOf(
            rightThreshold + zonePx * 0.40f,
            rightThreshold + zonePx * 0.35f,
            rightThreshold + zonePx * 0.25f,
            rightThreshold + zonePx * 0.15f,
            rightThreshold + zonePx * 0.05f,
        )
        var t = 0L
        for (x in inwardXs) {
            t += 80L
            val step = panner.step(x, centerY, viewW, viewH, nowMs = t)
            assertFalse("Dragging inward from start-edge must not pan at x=$x", step.isPanning)
            assertFalse("Suppressed start-edge must not accumulate dwell at x=$x", step.inEdgeZone)
            assertEquals(0f, step.panDx, 0.0001f)
            assertEquals(0f, step.panDy, 0.0001f)
        }

        // Exit into central safe area -> releases right-edge suppression
        t += 40L
        val safeStep = panner.step(viewW * 0.5f, centerY, viewW, viewH, nowMs = t)
        assertFalse(safeStep.inEdgeZone)
        assertFalse(safeStep.isPanning)

        // Re-entering right edge hot-zone even at shallow depth (0.30) now activates normally after dwell
        val reEnterX = rightThreshold + zonePx * 0.30f
        t += 20L
        val reEnterDwell = panner.step(reEnterX, centerY, viewW, viewH, nowMs = t)
        assertTrue(reEnterDwell.inEdgeZone)
        assertFalse(reEnterDwell.isPanning)
        val reEnterPan = panner.step(reEnterX, centerY, viewW, viewH, nowMs = t + 160L)
        assertTrue(reEnterPan.isPanning)
        assertTrue(reEnterPan.activeRight)
        assertTrue(reEnterPan.panDx < 0f)

        // Case 2: Start inside edge (depth 0.40) and push deeper (> startDepth + 0.12 = 0.52) -> releases immediately
        panner.onDragStart(startX, centerY, viewW, viewH)
        val slightPushX = rightThreshold + zonePx * 0.48f // +0.08 <= 0.12 -> still suppressed
        val stillSuppressed = panner.step(slightPushX, centerY, viewW, viewH, nowMs = 2_000L)
        assertFalse(stillSuppressed.inEdgeZone)
        assertFalse(stillSuppressed.isPanning)

        val deepPushX = rightThreshold + zonePx * 0.55f // +0.15 > 0.12 -> releases suppression and begins dwell
        val beginDwell = panner.step(deepPushX, centerY, viewW, viewH, nowMs = 2_050L)
        assertTrue(beginDwell.inEdgeZone)
        assertFalse(beginDwell.isPanning)
        val afterDwell = panner.step(deepPushX, centerY, viewW, viewH, nowMs = 2_210L)
        assertTrue(afterDwell.isPanning)
        assertTrue(afterDwell.activeRight)
        assertTrue(afterDwell.panDx < 0f)

        // Case 3: Start near outer edge (depth 0.78) and stick to edge (depth 0.86 >= 0.85) -> releases suppression
        val nearOuterStartX = rightThreshold + zonePx * 0.78f
        panner.onDragStart(nearOuterStartX, centerY, viewW, viewH)
        val stickEdgeX = rightThreshold + zonePx * 0.86f
        val stickDwell = panner.step(stickEdgeX, centerY, viewW, viewH, nowMs = 3_000L)
        assertTrue(stickDwell.inEdgeZone)
        assertFalse(stickDwell.isPanning)
        val stickPan = panner.step(stickEdgeX, centerY, viewW, viewH, nowMs = 3_160L)
        assertTrue(stickPan.isPanning)
        assertTrue(stickPan.activeRight)

        // Case 4: Start right at extreme outer edge (depth 0.90) and drag inward through 0.86 -> stays suppressed
        val extremeStartX = rightThreshold + zonePx * 0.90f
        panner.onDragStart(extremeStartX, centerY, viewW, viewH)
        val pullBackStep = panner.step(rightThreshold + zonePx * 0.86f, centerY, viewW, viewH, nowMs = 4_000L)
        assertFalse(pullBackStep.inEdgeZone)
        assertFalse(pullBackStep.isPanning)
        val pullBackMore = panner.step(rightThreshold + zonePx * 0.70f, centerY, viewW, viewH, nowMs = 4_200L)
        assertFalse(pullBackMore.inEdgeZone)
        assertFalse(pullBackMore.isPanning)
    }

    @Test
    fun directOppositeEdgeJumpResetsDwellTimerOnBothHorizontalAndVerticalAxes() {
        val panner = RemoteEdgeAutoPanner(density = density)
        val centerY = viewH * 0.5f
        val centerX = viewW * 0.5f

        // Establish active panning on LEFT edge
        panner.step(10f, centerY, viewW, viewH, nowMs = 0L)
        panner.step(10f, centerY, viewW, viewH, nowMs = 140L)
        val leftPan = panner.step(10f, centerY, viewW, viewH, nowMs = 160L)
        assertTrue(leftPan.isPanning)
        assertTrue(leftPan.activeLeft)

        // Jump directly to opposite RIGHT edge without an intermediate center frame -> dwell MUST reset!
        val jumpToRight = panner.step(viewW - 10f, centerY, viewW, viewH, nowMs = 176L)
        assertTrue(jumpToRight.inEdgeZone)
        assertFalse("Opposite LEFT->RIGHT jump must reset dwell and not pan immediately", jumpToRight.isPanning)
        assertEquals(0f, jumpToRight.panDx, 0.0001f)

        // Still inside new 140ms dwell window at t = 176 + 139 = 315ms
        val rightStillDwelling = panner.step(viewW - 10f, centerY, viewW, viewH, nowMs = 315L)
        assertTrue(rightStillDwelling.inEdgeZone)
        assertFalse(rightStillDwelling.isPanning)
        assertEquals(0f, rightStillDwelling.panDx, 0.0001f)

        // Reaching t = 176 + 150 = 326ms starts right panning cleanly
        val rightResumed = panner.step(viewW - 10f, centerY, viewW, viewH, nowMs = 326L)
        assertTrue(rightResumed.isPanning)
        assertTrue(rightResumed.activeRight)
        assertTrue(rightResumed.panDx < 0f)

        // Same check for vertical TOP -> BOTTOM direct opposite flip
        panner.reset()
        panner.step(centerX, 10f, viewW, viewH, nowMs = 1_000L)
        panner.step(centerX, 10f, viewW, viewH, nowMs = 1_160L)
        val topPan = panner.step(centerX, 10f, viewW, viewH, nowMs = 1_180L)
        assertTrue(topPan.isPanning)
        assertTrue(topPan.activeTop)

        val jumpToBottom = panner.step(centerX, viewH - 10f, viewW, viewH, nowMs = 1_196L)
        assertTrue(jumpToBottom.inEdgeZone)
        assertFalse("Opposite TOP->BOTTOM jump must reset dwell and not pan immediately", jumpToBottom.isPanning)
        assertEquals(0f, jumpToBottom.panDy, 0.0001f)

        val bottomStillDwelling = panner.step(centerX, viewH - 10f, viewW, viewH, nowMs = 1_330L)
        assertFalse(bottomStillDwelling.isPanning)

        val bottomResumed = panner.step(centerX, viewH - 10f, viewW, viewH, nowMs = 1_356L)
        assertTrue(bottomResumed.isPanning)
        assertTrue(bottomResumed.activeBottom)
        assertTrue(bottomResumed.panDy < 0f)
    }
}
