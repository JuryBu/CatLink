package io.github.jurybu.catlink.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class RemoteCoreHelpersTest {

    @Test
    fun coordinateMapperRemovesPillarboxOn16x10LaptopDisplayedOn20x9Phone() {
        // 16:10 laptop (2560x1600) rendered fit-center on 20:9 phone landscape (2480x1116)
        val viewW = 2480f
        val viewH = 1116f
        val streamW = 2560
        val streamH = 1600

        val rect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, streamW, streamH)
        // Expected content width = 1116 * (2560/1600) = 1785.6px, left/right black bars = 347.2px each
        assertEquals(1785.6f, rect.width, 0.2f)
        assertEquals(1116.0f, rect.height, 0.1f)
        assertEquals(347.2f, rect.left, 0.2f)
        assertEquals(0f, rect.top, 0.01f)

        // Tap exact center -> exact center of 2560x1600
        val center = RemoteCoordinateMapper.mapViewPointToStream(viewW / 2f, viewH / 2f, rect, streamW, streamH)
        assertTrue(center.insideContent)
        assertTrue(abs(center.x - 1280) <= 1)
        assertTrue(abs(center.y - 800) <= 1)

        // Tap top-left of actual desktop (just inside pillarbox edge) -> (0, 0)
        val topLeft = RemoteCoordinateMapper.mapViewPointToStream(rect.left, 0f, rect, streamW, streamH)
        assertTrue(topLeft.insideContent)
        assertEquals(0, topLeft.x)
        assertEquals(0, topLeft.y)

        // Tap inside left black bar -> flagged outside content and clamped safely to x=0
        val inBlackBar = RemoteCoordinateMapper.mapViewPointToStream(100f, 500f, rect, streamW, streamH)
        assertFalse(inBlackBar.insideContent)
        assertEquals(0, inBlackBar.x)
    }

    @Test
    fun coordinateMapperSupports16x9And20x9VirtualDisplayAndZoomPanRoundTrip() {
        val viewW = 2480f
        val viewH = 1116f

        // 1. 20:9 native virtual display fills phone with zero black bars
        val virtRect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, 2480, 1116)
        assertEquals(0f, virtRect.left, 0.1f)
        assertEquals(0f, virtRect.top, 0.1f)
        assertEquals(2480f, virtRect.width, 0.1f)
        assertEquals(1116f, virtRect.height, 0.1f)

        // 2. 16:9 (1920x1080) under 2.5x pinch-zoom + pan maintains sub-pixel round-trip accuracy
        val streamW = 1920
        val streamH = 1080
        val zoomed = RemoteCoordinateMapper.applyPinchZoom(
            prev = RemoteCoordinateMapper.ViewportTransform(scale = 1.0f, panX = 0f, panY = 0f),
            focusX = 1600f,
            focusY = 700f,
            scaleFactor = 2.5f,
            viewWidth = viewW,
            viewHeight = viewH,
            streamWidth = streamW,
            streamHeight = streamH,
        )
        assertEquals(2.5f, zoomed.scale, 0.01f)
        val zoomedRect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, streamW, streamH, zoomed)

        // Virtual mouse tip anchored at arbitrary screen location maps with 0px drift on round-trip
        val tip = RemoteCoordinateMapper.computeVirtualMouseTipViewPoint(
            widgetLeftPx = 1120f,
            widgetTopPx = 540f,
            tipOffsetXPx = 6f,
            tipOffsetYPx = 4f,
        )
        val mapped = RemoteCoordinateMapper.mapViewPointToStream(tip.x, tip.y, zoomedRect, streamW, streamH)
        assertTrue(mapped.insideContent)
        val backToView = RemoteCoordinateMapper.mapStreamPointToView(mapped.x, mapped.y, zoomedRect, streamW, streamH)
        assertTrue("Expected < 2.0px round-trip error at 2.5x zoom, got dx=${abs(backToView.x - tip.x)}", abs(backToView.x - tip.x) < 2.0f)
        assertTrue("Expected < 2.0px round-trip error at 2.5x zoom, got dy=${abs(backToView.y - tip.y)}", abs(backToView.y - tip.y) < 2.0f)
    }

    @Test
    fun antiMisclickLayoutAlwaysAvoidsSystemThreeButtonNavBar() {
        // Android landscape with 3-button nav on RIGHT edge -> auto-dock to LEFT
        val navRight = RemoteAntiMisclickLayout.detectSystemNavSide(
            navInsetLeftPx = 0,
            navInsetRightPx = 144,
            navInsetBottomPx = 0,
            isLandscape = true,
        )
        assertEquals(RemoteAntiMisclickLayout.SystemNavSide.RIGHT, navRight)
        val autoLeft = RemoteAntiMisclickLayout.resolveEffectiveRailDock(
            RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE,
            navRight,
        )
        assertEquals(RemoteAntiMisclickLayout.EffectiveRailDock.LEFT, autoLeft.dock)
        assertFalse(autoLeft.hasNavConflict)

        // Landscape rotated other way (nav on LEFT) -> auto-dock to RIGHT
        val navLeft = RemoteAntiMisclickLayout.detectSystemNavSide(144, 0, 0, isLandscape = true)
        assertEquals(RemoteAntiMisclickLayout.SystemNavSide.LEFT, navLeft)
        val autoRight = RemoteAntiMisclickLayout.resolveEffectiveRailDock(
            RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE,
            navLeft,
        )
        assertEquals(RemoteAntiMisclickLayout.EffectiveRailDock.RIGHT, autoRight.dock)
        assertFalse(autoRight.hasNavConflict)

        // Manual override onto same edge flags nav conflict
        val conflict = RemoteAntiMisclickLayout.resolveEffectiveRailDock(
            RemoteAntiMisclickLayout.RailDockPreference.RIGHT,
            navRight,
        )
        assertTrue(conflict.hasNavConflict)

        // 48dp dead zone on right edge blocks accidental placement near Back/Home/Recents
        val deadZonePx = 144f
        assertTrue(RemoteAntiMisclickLayout.isInsideNavDeadZone(2400f, 500f, 2480f, 1116f, navRight, deadZonePx))
        assertFalse(RemoteAntiMisclickLayout.isInsideNavDeadZone(2000f, 500f, 2480f, 1116f, navRight, deadZonePx))
        val safeBounds = RemoteAntiMisclickLayout.computeSafeFloatingBounds(
            viewWidthPx = 2480f,
            viewHeightPx = 1116f,
            widgetWidthPx = 120f,
            widgetHeightPx = 120f,
            navSide = navRight,
            deadZonePx = deadZonePx,
        )
        assertTrue(safeBounds.maxX <= 2480f - 120f - deadZonePx + 0.1f)
    }

    @Test
    fun fullKeyboardIncludesScreenshotAndNavKeysAndModifierLatchWorks() {
        val fullKeys = RemoteKeyboardLayout.buildKeyboardRows(RemoteKeyboardLayout.KeyboardMode.FULL_PC).flatten()
        val vks = fullKeys.map { it.vkCode }.toSet()

        // Must contain Esc, F1-F12, PrtSc, Tab, Del, Home/End/PgUp/PgDn, and all 4 arrow keys
        assertTrue(RemoteKeyboardLayout.VK_ESCAPE in vks)
        assertTrue(RemoteKeyboardLayout.VK_SNAPSHOT in vks)
        assertTrue(RemoteKeyboardLayout.VK_TAB in vks)
        assertTrue(RemoteKeyboardLayout.VK_DELETE in vks)
        assertTrue(RemoteKeyboardLayout.VK_HOME in vks)
        assertTrue(RemoteKeyboardLayout.VK_END in vks)
        assertTrue(RemoteKeyboardLayout.VK_PRIOR in vks)
        assertTrue(RemoteKeyboardLayout.VK_NEXT in vks)
        assertTrue(RemoteKeyboardLayout.VK_UP in vks)
        assertTrue(RemoteKeyboardLayout.VK_DOWN in vks)
        assertTrue(RemoteKeyboardLayout.VK_LEFT in vks)
        assertTrue(RemoteKeyboardLayout.VK_RIGHT in vks)
        for (fn in RemoteKeyboardLayout.VK_F1..RemoteKeyboardLayout.VK_F12) {
            assertTrue("Missing F-key vk=$fn", fn in vks)
        }

        // Default shortcuts must include Win+Shift+S region screenshot and PrtSc
        val shortcuts = RemoteKeyboardLayout.defaultShortcuts()
        assertTrue(shortcuts.any { it.id == "snip" && it.subtitle == "Win+Shift+S" })
        assertTrue(shortcuts.any { it.id == "prtsc" && it.vkCodes == listOf(RemoteKeyboardLayout.VK_SNAPSHOT) })

        // Modifier latch: tap once -> ONE_SHOT (auto-clears on normal key); tap twice -> LOCKED (persists)
        val latch = RemoteKeyboardLayout.ModifierLatchController()
        assertEquals(RemoteKeyboardLayout.ModifierState.ONE_SHOT, latch.tapModifier(RemoteKeyboardLayout.MOD_CTRL))
        assertEquals(RemoteKeyboardLayout.MOD_CTRL, latch.consumeForNormalKey())
        assertEquals(RemoteKeyboardLayout.ModifierState.OFF, latch.stateOf(RemoteKeyboardLayout.MOD_CTRL))

        latch.tapModifier(RemoteKeyboardLayout.MOD_SHIFT)
        assertEquals(RemoteKeyboardLayout.ModifierState.LOCKED, latch.tapModifier(RemoteKeyboardLayout.MOD_SHIFT))
        assertEquals(RemoteKeyboardLayout.MOD_SHIFT, latch.consumeForNormalKey())
        assertEquals(RemoteKeyboardLayout.ModifierState.LOCKED, latch.stateOf(RemoteKeyboardLayout.MOD_SHIFT))

        // Custom shortcut JSON round-trip
        val custom = listOf(
            RemoteKeyboardLayout.ShortcutCombo(
                id = "ide_format",
                title = "格式化",
                subtitle = "Shift+Alt+F",
                vkCodes = listOf('F'.code),
                modifiers = (RemoteKeyboardLayout.MOD_SHIFT.toInt() or RemoteKeyboardLayout.MOD_ALT.toInt()).toByte(),
                isCustom = true,
            )
        )
        val parsed = RemoteKeyboardLayout.parseCustomShortcuts(RemoteKeyboardLayout.serializeCustomShortcuts(custom))
        assertEquals(1, parsed.size)
        assertEquals("格式化", parsed[0].title)
        assertEquals(listOf('F'.code), parsed[0].vkCodes)
    }

    @Test
    fun sessionConfigUnlocksHighFpsAndProtects5gRelayBitrate() {
        assertEquals(120, RemoteSessionConfig.normalizeFps(120))
        assertEquals(144, RemoteSessionConfig.normalizeFps(144))
        assertEquals(60, RemoteSessionConfig.normalizeFps(58))

        // LAN allows up to 80 Mbps; 5G TCP 443 relay clamps at 20 Mbps soft ceiling
        assertEquals(60_000, RemoteSessionConfig.clampBitrateForTransport(60_000, RemoteSessionConfig.TransportKind.LAN))
        assertEquals(25_000, RemoteSessionConfig.clampBitrateForTransport(60_000, RemoteSessionConfig.TransportKind.P2P))
        assertEquals(20_000, RemoteSessionConfig.clampBitrateForTransport(60_000, RemoteSessionConfig.TransportKind.RELAY_443))
        assertEquals(10_000, RemoteSessionConfig.clampBitrateForTransport(10_000, RemoteSessionConfig.TransportKind.RELAY_443))

        // 8 Mbps ~ 58.6 MB/min -> rounds to 59 MB/min
        assertEquals(59, RemoteSessionConfig.estimateMbPerMinute(8_000))

        // Launch spec JSON round-trip with primary resolution preservation & 480p floor
        val spec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发机",
            hostAddress = "198.51.100.10",
            transport = RemoteSessionConfig.TransportKind.RELAY_443,
            displayMode = RemoteSessionConfig.DisplayMode.VIRTUAL_20_9,
            width = 2480,
            height = 1116,
            primaryWidth = 2560,
            primaryHeight = 1600,
            fps = 120,
            bitrateKbps = 50_000,
        )
        val restored = RemoteSessionConfig.parseLaunchSpec(spec.toJson().toString())
        assertNotNull(restored)
        assertEquals(20_000, restored!!.bitrateKbps)
        assertEquals(120, restored.fps)
        assertEquals(2560, restored.primaryWidth)
        assertEquals(1600, restored.primaryHeight)
        assertEquals(RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE, restored.railDock)

        val clampedHeight = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.10","width":1280,"height":240}"""
        )
        assertNotNull(clampedHeight)
        assertEquals(480, clampedHeight!!.height)
    }

    @Test
    fun pinchZoomSupportsSimultaneousTwoFingerPan() {
        val zoomedWithPan = RemoteCoordinateMapper.applyPinchZoom(
            prev = RemoteCoordinateMapper.ViewportTransform(scale = 2.0f, panX = 0f, panY = 0f),
            focusX = 1240f,
            focusY = 558f,
            scaleFactor = 1.0f,
            viewWidth = 2480f,
            viewHeight = 1116f,
            streamWidth = 2480,
            streamHeight = 1116,
            deltaPanX = 120f,
            deltaPanY = -80f,
        )
        assertEquals(2.0f, zoomedWithPan.scale, 0.01f)
        assertEquals(120f, zoomedWithPan.panX, 0.5f)
        assertEquals(-80f, zoomedWithPan.panY, 0.5f)
    }

    @Test
    fun adaptiveVirtualMouseReachesAllFourCornersWithZeroDeadZone() {
        val viewW = 2480f
        val viewH = 1116f
        val widgetW = 468f
        val widgetH = 348f
        val tipInset = 12f
        val safe = RemoteAntiMisclickLayout.computeSafeFloatingBounds(
            viewWidthPx = viewW,
            viewHeightPx = viewH,
            widgetWidthPx = widgetW,
            widgetHeightPx = widgetH,
            navSide = RemoteAntiMisclickLayout.SystemNavSide.RIGHT,
            deadZonePx = 144f,
            edgeMarginPx = 24f,
        )

        // 1. Top-left (0, 0)
        val tl = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            0f, 0f, viewW, viewH, widgetW, widgetH, tipInset, safe
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.TOP_LEFT, tl.corner)
        assertEquals(0f, tl.widgetLeftPx + tl.tipOffsetXPx, 0.05f)
        assertEquals(0f, tl.widgetTopPx + tl.tipOffsetYPx, 0.05f)

        // 2. Top-right (Window Close X button)
        val tr = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            viewW, 0f, viewW, viewH, widgetW, widgetH, tipInset, safe
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.TOP_RIGHT, tr.corner)
        assertEquals(viewW, tr.widgetLeftPx + tr.tipOffsetXPx, 0.05f)
        assertEquals(0f, tr.widgetTopPx + tr.tipOffsetYPx, 0.05f)

        // 3. Bottom-left (Windows Start button)
        val bl = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            0f, viewH, viewW, viewH, widgetW, widgetH, tipInset, safe
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.BOTTOM_LEFT, bl.corner)
        assertEquals(0f, bl.widgetLeftPx + bl.tipOffsetXPx, 0.05f)
        assertEquals(viewH, bl.widgetTopPx + bl.tipOffsetYPx, 0.05f)

        // 4. Bottom-right (System tray / Show desktop)
        val br = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            viewW, viewH, viewW, viewH, widgetW, widgetH, tipInset, safe
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT, br.corner)
        assertEquals(viewW, br.widgetLeftPx + br.tipOffsetXPx, 0.05f)
        assertEquals(viewH, br.widgetTopPx + br.tipOffsetYPx, 0.05f)
    }

    @Test
    fun virtualMouseLocksCornerDuringDragAndRebalancesSmoothlyOnReleaseWithHysteresis() {
        val viewW = 2480f
        val viewH = 1116f
        val widgetW = 468f
        val widgetH = 348f
        val tipInset = 12f
        val hysteresisPx = 84f
        val safe = RemoteAntiMisclickLayout.computeSafeFloatingBounds(
            viewWidthPx = viewW,
            viewHeightPx = viewH,
            widgetWidthPx = widgetW,
            widgetHeightPx = widgetH,
            navSide = RemoteAntiMisclickLayout.SystemNavSide.RIGHT,
            deadZonePx = 144f,
            edgeMarginPx = 24f,
        )

        // 1. Dragging from center toward the right/bottom edge with lockCorner=true must NEVER flip mid-drag
        var prevLeft = 0f
        var prevTop = 0f
        var lastTipX = 1200f
        var lastTipY = 500f
        val dragSteps = listOf(1200f to 500f, 1600f to 620f, 1950f to 820f, 2040f to 860f)
        for ((idx, pt) in dragSteps.withIndex()) {
            val placed = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
                desiredTipX = pt.first,
                desiredTipY = pt.second,
                viewWidth = viewW,
                viewHeight = viewH,
                widgetWidth = widgetW,
                widgetHeight = widgetH,
                tipInsetPx = tipInset,
                safeBounds = safe,
                currentCorner = RemoteCoordinateMapper.PointerCorner.TOP_LEFT,
                lockCorner = true,
                hysteresisPx = hysteresisPx,
            )
            assertEquals("Corner must stay locked during drag step $idx", RemoteCoordinateMapper.PointerCorner.TOP_LEFT, placed.corner)
            if (idx > 0) {
                // Body must move monotonically forward and never leap backward out from under the finger
                assertTrue("Widget leaped left during rightward drag: $prevLeft -> ${placed.widgetLeftPx}", placed.widgetLeftPx >= prevLeft - 0.01f)
                assertTrue("Widget leaped up during downward drag: $prevTop -> ${placed.widgetTopPx}", placed.widgetTopPx >= prevTop - 0.01f)
            }
            prevLeft = placed.widgetLeftPx
            prevTop = placed.widgetTopPx
            lastTipX = placed.widgetLeftPx + placed.tipOffsetXPx
            lastTipY = placed.widgetTopPx + placed.tipOffsetYPx
        }

        // 2. Releasing finger near right/bottom edge flips cleanly to BOTTOM_RIGHT while keeping arrow tip anchored at 0px drift
        val released = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            desiredTipX = lastTipX,
            desiredTipY = lastTipY,
            viewWidth = viewW,
            viewHeight = viewH,
            widgetWidth = widgetW,
            widgetHeight = widgetH,
            tipInsetPx = tipInset,
            safeBounds = safe,
            currentCorner = RemoteCoordinateMapper.PointerCorner.TOP_LEFT,
            lockCorner = false,
            hysteresisPx = hysteresisPx,
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT, released.corner)
        assertEquals(lastTipX, released.widgetLeftPx + released.tipOffsetXPx, 0.05f)
        assertEquals(lastTipY, released.widgetTopPx + released.tipOffsetYPx, 0.05f)

        // 3. Hysteresis prevents flip-flopping when nudging slightly back across the original edge threshold
        val slightPullBack = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            desiredTipX = 1840f,
            desiredTipY = 740f,
            viewWidth = viewW,
            viewHeight = viewH,
            widgetWidth = widgetW,
            widgetHeight = widgetH,
            tipInsetPx = tipInset,
            safeBounds = safe,
            currentCorner = RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT,
            lockCorner = false,
            hysteresisPx = hysteresisPx,
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT, slightPullBack.corner)

        // 4. Moving clearly back into the interior past hysteresis flips cleanly back to TOP_LEFT
        val backInterior = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            desiredTipX = 1400f,
            desiredTipY = 400f,
            viewWidth = viewW,
            viewHeight = viewH,
            widgetWidth = widgetW,
            widgetHeight = widgetH,
            tipInsetPx = tipInset,
            safeBounds = safe,
            currentCorner = RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT,
            lockCorner = false,
            hysteresisPx = hysteresisPx,
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.TOP_LEFT, backInterior.corner)
        assertEquals(1400f, backInterior.widgetLeftPx + backInterior.tipOffsetXPx, 0.05f)
        assertEquals(400f, backInterior.widgetTopPx + backInterior.tipOffsetYPx, 0.05f)

        // 5. VirtualMouseSize presets parse/round-trip cleanly and stay 0-dead-zone even at XLARGE (1.5x)
        assertEquals(RemoteSessionConfig.VirtualMouseSize.STANDARD, RemoteSessionConfig.VirtualMouseSize.fromWire(null))
        assertEquals(RemoteSessionConfig.VirtualMouseSize.LARGE, RemoteSessionConfig.VirtualMouseSize.fromWire("large"))
        assertEquals(RemoteSessionConfig.VirtualMouseSize.XLARGE, RemoteSessionConfig.VirtualMouseSize.fromWire("XLARGE"))
        val xlScale = RemoteSessionConfig.VirtualMouseSize.XLARGE.scale
        val xlW = widgetW * xlScale
        val xlH = widgetH * xlScale
        val xlSafe = RemoteAntiMisclickLayout.computeSafeFloatingBounds(
            viewWidthPx = viewW,
            viewHeightPx = viewH,
            widgetWidthPx = xlW,
            widgetHeightPx = xlH,
            navSide = RemoteAntiMisclickLayout.SystemNavSide.RIGHT,
            deadZonePx = 144f,
            edgeMarginPx = 24f,
        )
        val xlBottomRight = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            desiredTipX = viewW,
            desiredTipY = viewH,
            viewWidth = viewW,
            viewHeight = viewH,
            widgetWidth = xlW,
            widgetHeight = xlH,
            tipInsetPx = tipInset,
            safeBounds = xlSafe,
        )
        assertEquals(RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT, xlBottomRight.corner)
        assertEquals(viewW, xlBottomRight.widgetLeftPx + xlBottomRight.tipOffsetXPx, 0.05f)
        assertEquals(viewH, xlBottomRight.widgetTopPx + xlBottomRight.tipOffsetYPx, 0.05f)
    }

    @Test
    fun keyboardLayoutCoversCompactBacktickAndLeftModifierVks() {
        val compactKeys = RemoteKeyboardLayout.buildKeyboardRows(RemoteKeyboardLayout.KeyboardMode.COMPACT_68).flatten()
        assertTrue("Compact 68-key layout must include backtick/tilde", compactKeys.any { it.vkCode == RemoteKeyboardLayout.VK_OEM_3 })
        assertEquals((0x8000 or 0xA0).toShort(), RemoteKeyboardLayout.toMoonlightKeyCode(RemoteKeyboardLayout.VK_LSHIFT))
        assertEquals((0x8000 or 0xA2).toShort(), RemoteKeyboardLayout.toMoonlightKeyCode(RemoteKeyboardLayout.VK_LCONTROL))
        assertEquals((0x8000 or 0xA4).toShort(), RemoteKeyboardLayout.toMoonlightKeyCode(RemoteKeyboardLayout.VK_LMENU))
        assertEquals((0x8000 or 0x5B).toShort(), RemoteKeyboardLayout.toMoonlightKeyCode(RemoteKeyboardLayout.VK_LWIN))
    }

    @Test
    fun coordinateMapperCovers4x3AndFull1xTo5xZoomPanRange() {
        val viewW = 2480f
        val viewH = 1116f

        // 4:3 desktop (1600x1200) on 20:9 phone -> wide pillarboxes removed cleanly
        val rect43 = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, 1600, 1200)
        // Expected content width = 1116 * (4/3) = 1488.0px; left/right pillarbox = (2480 - 1488)/2 = 496.0px
        assertEquals(1488.0f, rect43.width, 0.2f)
        assertEquals(1116.0f, rect43.height, 0.1f)
        assertEquals(496.0f, rect43.left, 0.2f)

        val leftBar = RemoteCoordinateMapper.mapViewPointToStream(200f, 558f, rect43, 1600, 1200)
        assertFalse(leftBar.insideContent)
        assertEquals(0, leftBar.x)

        val rightEdge = RemoteCoordinateMapper.mapViewPointToStream(rect43.right, rect43.bottom, rect43, 1600, 1200)
        assertTrue(rightEdge.insideContent)
        assertEquals(1599, rightEdge.x)
        assertEquals(1199, rightEdge.y)

        // Full 1x -> 5x zoom/pan sweep across 16:10 (2560x1600) maintains sub-2px round-trip accuracy
        val scales = listOf(1.0f, 2.0f, 3.0f, 4.0f, 5.0f)
        for (targetScale in scales) {
            val tf = RemoteCoordinateMapper.clampTransform(
                scale = targetScale,
                panX = if (targetScale > 1f) 180f * targetScale else 0f,
                panY = if (targetScale > 1f) -95f * targetScale else 0f,
                viewWidth = viewW,
                viewHeight = viewH,
                streamWidth = 2560,
                streamHeight = 1600,
            )
            assertEquals(targetScale, tf.scale, 0.01f)
            val contentRect = RemoteCoordinateMapper.computeVideoContentRect(viewW, viewH, 2560, 1600, tf)
            val probeX = (contentRect.left + contentRect.width * 0.37f).coerceIn(0f, viewW)
            val probeY = (contentRect.top + contentRect.height * 0.63f).coerceIn(0f, viewH)
            val mapped = RemoteCoordinateMapper.mapViewPointToStream(probeX, probeY, contentRect, 2560, 1600)
            assertTrue("Expected probe inside content at scale=$targetScale", mapped.insideContent)
            val roundTrip = RemoteCoordinateMapper.mapStreamPointToView(mapped.x, mapped.y, contentRect, 2560, 1600)
            assertTrue(
                "Round-trip X drift too large at scale=$targetScale: dx=${abs(roundTrip.x - probeX)}",
                abs(roundTrip.x - probeX) < 3.0f,
            )
            assertTrue(
                "Round-trip Y drift too large at scale=$targetScale: dy=${abs(roundTrip.y - probeY)}",
                abs(roundTrip.y - probeY) < 3.0f,
            )
        }

        // Over-zoom (> 5x) clamps safely to MAX_ZOOM_SCALE = 5.0f
        val over = RemoteCoordinateMapper.clampTransform(8.0f, 0f, 0f, viewW, viewH, 2560, 1600)
        assertEquals(RemoteCoordinateMapper.MAX_ZOOM_SCALE, over.scale, 0.001f)
    }

    @Test
    fun imeQuickBarIncludesShiftEnterAndMultilineDraftSplitsSafely() {
        val quickBar = RemoteKeyboardLayout.imeQuickBarShortcuts()
        val newlineIdx = quickBar.indexOfFirst { it.id == "ime_newline" }
        val enterIdx = quickBar.indexOfFirst { it.id == "ime_enter" }
        assertTrue("Phone IME quick bar must expose Shift+Enter newline chip", newlineIdx >= 0)
        assertTrue("Newline chip should sit immediately before Enter", enterIdx == newlineIdx + 1)
        val newlineChip = quickBar[newlineIdx]
        assertEquals("换行", newlineChip.title)
        assertEquals("Shift+Enter", newlineChip.subtitle)
        assertEquals(listOf(RemoteKeyboardLayout.VK_RETURN), newlineChip.vkCodes)
        assertEquals(RemoteKeyboardLayout.MOD_SHIFT, newlineChip.modifiers)

        assertTrue(RemoteKeyboardLayout.splitMultilineImeSegments("").isEmpty())
        assertEquals(listOf("单行句子"), RemoteKeyboardLayout.splitMultilineImeSegments("单行句子"))
        assertEquals(listOf("第一行", "第二行"), RemoteKeyboardLayout.splitMultilineImeSegments("第一行\n第二行"))
        assertEquals(listOf("第一行", "", "第三行"), RemoteKeyboardLayout.splitMultilineImeSegments("第一行\n\n第三行"))
        assertEquals(listOf("a", "b", "c"), RemoteKeyboardLayout.splitMultilineImeSegments("a\r\nb\rc"))
        assertEquals(listOf("", ""), RemoteKeyboardLayout.splitMultilineImeSegments("\n"))
        assertEquals(listOf("结尾换行", ""), RemoteKeyboardLayout.splitMultilineImeSegments("结尾换行\n"))

        assertEquals(68L, RemoteKeyboardLayout.computeUtf8FollowupDelayMs(-10))
        assertEquals(68L, RemoteKeyboardLayout.computeUtf8FollowupDelayMs(0))
        assertEquals(76L, RemoteKeyboardLayout.computeUtf8FollowupDelayMs(32))
        assertEquals(220L, RemoteKeyboardLayout.computeUtf8FollowupDelayMs(4096))

        // Segment cap joins overflow lines cleanly so hundred-line pastes cannot stall inputExecutor
        val hugePaste = (1..60).joinToString("\n") { "L$it" }
        val capped = RemoteKeyboardLayout.splitMultilineImeSegments(hugePaste)
        assertEquals(RemoteKeyboardLayout.MAX_MULTILINE_IME_SEGMENTS, capped.size)
        assertEquals("L1", capped.first())
        assertTrue(capped.last().startsWith("L48 L49"))
        assertTrue(capped.last().endsWith("L60"))

        // Compact landscape IME height thresholds prevent tab bar / close chip clipping
        assertEquals(
            RemoteKeyboardLayout.ImePanelLayout(collapseQuickStrip = false, maxInputLines = 3),
            RemoteKeyboardLayout.resolveImePanelLayout(imeCompactMode = false, availableHeightDp = 70),
        )
        assertEquals(
            RemoteKeyboardLayout.ImePanelLayout(collapseQuickStrip = false, maxInputLines = 3),
            RemoteKeyboardLayout.resolveImePanelLayout(imeCompactMode = true, availableHeightDp = 150),
        )
        assertEquals(
            RemoteKeyboardLayout.ImePanelLayout(collapseQuickStrip = false, maxInputLines = 2),
            RemoteKeyboardLayout.resolveImePanelLayout(imeCompactMode = true, availableHeightDp = 130),
        )
        assertEquals(
            RemoteKeyboardLayout.ImePanelLayout(collapseQuickStrip = true, maxInputLines = 2),
            RemoteKeyboardLayout.resolveImePanelLayout(imeCompactMode = true, availableHeightDp = 104),
        )
        assertEquals(
            RemoteKeyboardLayout.ImePanelLayout(collapseQuickStrip = true, maxInputLines = 1),
            RemoteKeyboardLayout.resolveImePanelLayout(imeCompactMode = true, availableHeightDp = 80),
        )
    }
}
