package io.github.jurybu.catlink.remote

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Pure Kotlin three-layer coordinate mapper for remote desktop sessions.
 *
 * Eliminates cross-aspect-ratio click drift (16:10, 16:9, 20:9, 4:3) and virtual mouse offset
 * by strictly removing letterbox/pillarbox black bars before applying inverse pinch-zoom/pan
 * transforms into exact remote stream pixel coordinates.
 */
object RemoteCoordinateMapper {

    const val MIN_ZOOM_SCALE = 1.0f
    const val MAX_ZOOM_SCALE = 5.0f

    data class ContentRect(
        val left: Float,
        val top: Float,
        val width: Float,
        val height: Float,
    ) {
        val right: Float get() = left + width
        val bottom: Float get() = top + height
    }

    data class ViewportTransform(
        val scale: Float = 1.0f,
        val panX: Float = 0.0f,
        val panY: Float = 0.0f,
    )

    data class PanViewportResult(
        val transform: ViewportTransform,
        val moved: Boolean,
        val hasAnyPanRoom: Boolean,
    )

    data class StreamPoint(
        val x: Int,
        val y: Int,
        val refWidth: Int,
        val refHeight: Int,
        val insideContent: Boolean,
    )

    data class ViewPoint(
        val x: Float,
        val y: Float,
    )

    /**
     * Computes the exact fit-center base content rectangle inside the SurfaceView (scale = 1, pan = 0),
     * excluding pillarbox/letterbox black bars.
     */
    fun computeBaseFitRect(
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
    ): ContentRect {
        if (viewWidth <= 0f || viewHeight <= 0f || streamWidth <= 0 || streamHeight <= 0) {
            return ContentRect(0f, 0f, max(0f, viewWidth), max(0f, viewHeight))
        }
        val streamAspect = streamWidth.toFloat() / streamHeight.toFloat()
        val viewAspect = viewWidth / viewHeight
        return if (viewAspect > streamAspect) {
            // Pillarbox: left/right black bars (e.g. 16:10 laptop on 20:9 phone)
            val contentH = viewHeight
            val contentW = contentH * streamAspect
            val left = (viewWidth - contentW) * 0.5f
            ContentRect(left = left, top = 0f, width = contentW, height = contentH)
        } else {
            // Letterbox: top/bottom black bars (e.g. ultrawide on 16:10 tablet)
            val contentW = viewWidth
            val contentH = contentW / streamAspect
            val top = (viewHeight - contentH) * 0.5f
            ContentRect(left = 0f, top = top, width = contentW, height = contentH)
        }
    }

    /**
     * Computes maximum allowable pan magnitude along X and Y axes.
     * - When scaled content exceeds the viewport, allows panning all the way to content edges with no black bars.
     * - When scaled content is narrower/shorter than the viewport (e.g. 16:10 laptop on 20:9 phone at 1.0x~1.35x),
     *   allows panning within the available letterbox/pillarbox slack without clipping content off-screen.
     */
    fun maxPanBounds(
        scale: Float,
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
    ): Pair<Float, Float> {
        val safeScale = scale.coerceIn(MIN_ZOOM_SCALE, MAX_ZOOM_SCALE)
        val base = computeBaseFitRect(viewWidth, viewHeight, streamWidth, streamHeight)
        val scaledW = base.width * safeScale
        val scaledH = base.height * safeScale
        val maxPanX = abs(scaledW - viewWidth) * 0.5f
        val maxPanY = abs(scaledH - viewHeight) * 0.5f
        return maxPanX to maxPanY
    }

    /**
     * Clamps scale and pan so the video content never clips out of bounds while allowing full
     * edge-to-edge panning (including letterbox/pillarbox slack at 1.0x when aspect ratios differ).
     */
    fun clampTransform(
        scale: Float,
        panX: Float,
        panY: Float,
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
    ): ViewportTransform {
        val safeScale = scale.coerceIn(MIN_ZOOM_SCALE, MAX_ZOOM_SCALE)
        val normalizedScale = if (safeScale <= 1.0001f) 1.0f else safeScale
        val (maxPanX, maxPanY) = maxPanBounds(normalizedScale, viewWidth, viewHeight, streamWidth, streamHeight)
        val safePanX = if (panX.isFinite()) panX.coerceIn(-maxPanX, maxPanX) else 0f
        val safePanY = if (panY.isFinite()) panY.coerceIn(-maxPanY, maxPanY) else 0f
        return ViewportTransform(
            scale = normalizedScale,
            panX = if (abs(safePanX) < 0.001f) 0f else safePanX,
            panY = if (abs(safePanY) < 0.001f) 0f else safePanY,
        )
    }

    /**
     * Pans the viewport smoothly by (dx, dy) in view pixels and clamps strictly within valid bounds.
     * Works seamlessly both when zoomed in (scale > 1.02f) and at 1.0x when aspect-ratio slack exists.
     */
    fun panViewportBy(
        transform: ViewportTransform,
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
        dx: Float,
        dy: Float,
    ): PanViewportResult {
        val prevClamped = clampTransform(
            scale = transform.scale,
            panX = transform.panX,
            panY = transform.panY,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val (maxPanX, maxPanY) = maxPanBounds(prevClamped.scale, viewWidth, viewHeight, streamWidth, streamHeight)
        val hasRoom = maxPanX > 1f || maxPanY > 1f
        if (!hasRoom || !dx.isFinite() || !dy.isFinite()) {
            return PanViewportResult(transform = prevClamped, moved = false, hasAnyPanRoom = hasRoom)
        }
        val next = clampTransform(
            scale = prevClamped.scale,
            panX = prevClamped.panX + dx,
            panY = prevClamped.panY + dy,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val moved = abs(next.panX - prevClamped.panX) > 0.05f || abs(next.panY - prevClamped.panY) > 0.05f
        return PanViewportResult(transform = next, moved = moved, hasAnyPanRoom = true)
    }

    /**
     * Applies a quick zoom preset (e.g. 1.0x / 1.5x / 2.0x) centered on the viewport.
     * Returning to 1.0x cleanly re-centers the content.
     */
    fun applyQuickZoomPreset(
        prev: ViewportTransform,
        targetScale: Float,
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
    ): ViewportTransform {
        val clampedScale = targetScale.coerceIn(MIN_ZOOM_SCALE, MAX_ZOOM_SCALE)
        if (clampedScale <= 1.0001f) {
            return ViewportTransform(scale = 1.0f, panX = 0f, panY = 0f)
        }
        val prevScale = prev.scale.coerceIn(MIN_ZOOM_SCALE, MAX_ZOOM_SCALE)
        val ratio = clampedScale / prevScale
        return clampTransform(
            scale = clampedScale,
            panX = prev.panX * ratio,
            panY = prev.panY * ratio,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
    }

    /**
     * Computes the live displayed video content rectangle after applying zoom and pan around view center.
     */
    fun computeVideoContentRect(
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
        transform: ViewportTransform = ViewportTransform(),
    ): ContentRect {
        val clamped = clampTransform(
            scale = transform.scale,
            panX = transform.panX,
            panY = transform.panY,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val base = computeBaseFitRect(viewWidth, viewHeight, streamWidth, streamHeight)
        val scaledW = base.width * clamped.scale
        val scaledH = base.height * clamped.scale
        val cx = viewWidth * 0.5f + clamped.panX
        val cy = viewHeight * 0.5f + clamped.panY
        return ContentRect(
            left = cx - scaledW * 0.5f,
            top = cy - scaledH * 0.5f,
            width = scaledW,
            height = scaledH,
        )
    }

    /**
     * Inverse transform from SurfaceView pixel point (touch or virtual mouse tip) to exact remote
     * desktop absolute coordinates suitable for LiSendMousePositionEvent(x, y, refWidth, refHeight).
     */
    fun mapViewPointToStream(
        viewX: Float,
        viewY: Float,
        contentRect: ContentRect,
        streamWidth: Int,
        streamHeight: Int,
    ): StreamPoint {
        val safeW = max(1, streamWidth)
        val safeH = max(1, streamHeight)
        if (contentRect.width <= 0f || contentRect.height <= 0f) {
            return StreamPoint(0, 0, safeW, safeH, insideContent = false)
        }
        val rawNormX = (viewX - contentRect.left) / contentRect.width
        val rawNormY = (viewY - contentRect.top) / contentRect.height
        val inside = rawNormX in 0f..1f && rawNormY in 0f..1f
        val normX = rawNormX.coerceIn(0f, 1f)
        val normY = rawNormY.coerceIn(0f, 1f)
        val px = (normX * (safeW - 1)).roundToInt().coerceIn(0, safeW - 1)
        val py = (normY * (safeH - 1)).roundToInt().coerceIn(0, safeH - 1)
        return StreamPoint(
            x = px,
            y = py,
            refWidth = safeW,
            refHeight = safeH,
            insideContent = inside,
        )
    }

    /**
     * Forward transform from remote stream pixel coordinate back into SurfaceView pixel space.
     * Used to place floating copy/paste action bubbles right above the remote cursor.
     */
    fun mapStreamPointToView(
        streamX: Int,
        streamY: Int,
        contentRect: ContentRect,
        streamWidth: Int,
        streamHeight: Int,
    ): ViewPoint {
        val safeW = max(2, streamWidth)
        val safeH = max(2, streamHeight)
        val normX = streamX.coerceIn(0, safeW - 1).toFloat() / (safeW - 1).toFloat()
        val normY = streamY.coerceIn(0, safeH - 1).toFloat() / (safeH - 1).toFloat()
        return ViewPoint(
            x = contentRect.left + normX * contentRect.width,
            y = contentRect.top + normY * contentRect.height,
        )
    }

    /**
     * Focal-point anchored pinch-to-zoom + simultaneous two-finger pan update: keeps the remote
     * desktop pixel under (focusX, focusY) locked under the user's fingers while allowing smooth
     * pan translation during a pinch gesture.
     */
    fun applyPinchZoom(
        prev: ViewportTransform,
        focusX: Float,
        focusY: Float,
        scaleFactor: Float,
        viewWidth: Float,
        viewHeight: Float,
        streamWidth: Int,
        streamHeight: Int,
        deltaPanX: Float = 0f,
        deltaPanY: Float = 0f,
    ): ViewportTransform {
        if (scaleFactor <= 0f || !scaleFactor.isFinite()) return prev
        val prevClamped = clampTransform(
            scale = prev.scale,
            panX = prev.panX,
            panY = prev.panY,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val nextScale = (prevClamped.scale * scaleFactor).coerceIn(MIN_ZOOM_SCALE, MAX_ZOOM_SCALE)
        if (nextScale <= 1.0001f) {
            return ViewportTransform(1.0f, 0f, 0f)
        }
        val ratio = nextScale / prevClamped.scale
        val cx = viewWidth * 0.5f
        val cy = viewHeight * 0.5f
        val nextPanX = (focusX - cx) - ((focusX - cx) - prevClamped.panX) * ratio + deltaPanX
        val nextPanY = (focusY - cy) - ((focusY - cy) - prevClamped.panY) * ratio + deltaPanY
        return clampTransform(
            scale = nextScale,
            panX = nextPanX,
            panY = nextPanY,
            viewWidth = viewWidth,
            viewHeight = viewHeight,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
    }

    enum class PointerCorner {
        TOP_LEFT,
        TOP_RIGHT,
        BOTTOM_LEFT,
        BOTTOM_RIGHT,
    }

    data class AdaptiveMousePlacement(
        val widgetLeftPx: Float,
        val widgetTopPx: Float,
        val tipOffsetXPx: Float,
        val tipOffsetYPx: Float,
        val corner: PointerCorner,
    )

    /**
     * Computes adaptive virtual mouse overlay placement for ANY desired cursor tip across the entire
     * viewport (0..viewWidth, 0..viewHeight), automatically flipping the pointer corner near the
     * right/bottom edges so Windows Taskbar, Start button, and top-right Close (X) have 0px dead zone.
     *
     * When [lockCorner] is true and [currentCorner] is provided (i.e. while the user's finger is
     * actively dragging the mouse body), the pointer corner stays locked so the overlay never leaps
     * out from underneath the user's finger mid-drag. Re-calling with [lockCorner] = false and a
     * non-zero [hysteresisPx] on finger release smoothly rebalances the corner without edge chatter
     * while keeping the arrow tip anchored at the exact same screen pixel.
     */
    fun computeAdaptiveVirtualMousePlacement(
        desiredTipX: Float,
        desiredTipY: Float,
        viewWidth: Float,
        viewHeight: Float,
        widgetWidth: Float,
        widgetHeight: Float,
        tipInsetPx: Float,
        safeBounds: RemoteAntiMisclickLayout.SafeBounds,
        currentCorner: PointerCorner? = null,
        lockCorner: Boolean = false,
        hysteresisPx: Float = 0f,
    ): AdaptiveMousePlacement {
        val tipX = desiredTipX.coerceIn(0f, max(0f, viewWidth))
        val tipY = desiredTipY.coerceIn(0f, max(0f, viewHeight))
        val spanX = max(0f, widgetWidth - tipInsetPx)
        val spanY = max(0f, widgetHeight - tipInsetPx)
        val rightSafeEdge = safeBounds.maxX + widgetWidth
        val bottomSafeEdge = safeBounds.maxY + widgetHeight
        val safeHyst = max(0f, hysteresisPx)

        val corner = if (lockCorner && currentCorner != null) {
            currentCorner
        } else {
            val flipRight = when (currentCorner) {
                PointerCorner.TOP_RIGHT, PointerCorner.BOTTOM_RIGHT -> {
                    val hitsLeftEdge = tipX - spanX < safeBounds.minX
                    val wellClearOfRight = tipX + spanX < rightSafeEdge - safeHyst
                    if (hitsLeftEdge && !wellClearOfRight) {
                        tipX > viewWidth * 0.5f
                    } else {
                        !wellClearOfRight && !hitsLeftEdge
                    }
                }
                PointerCorner.TOP_LEFT, PointerCorner.BOTTOM_LEFT -> {
                    tipX + spanX > rightSafeEdge
                }
                null -> tipX + spanX > rightSafeEdge
            }

            val flipBottom = when (currentCorner) {
                PointerCorner.BOTTOM_LEFT, PointerCorner.BOTTOM_RIGHT -> {
                    val hitsTopEdge = tipY - spanY < safeBounds.minY
                    val wellClearOfBottom = tipY + spanY < bottomSafeEdge - safeHyst
                    if (hitsTopEdge && !wellClearOfBottom) {
                        tipY > viewHeight * 0.5f
                    } else {
                        !wellClearOfBottom && !hitsTopEdge
                    }
                }
                PointerCorner.TOP_LEFT, PointerCorner.TOP_RIGHT -> {
                    tipY + spanY > bottomSafeEdge
                }
                null -> tipY + spanY > bottomSafeEdge
            }

            when {
                !flipRight && !flipBottom -> PointerCorner.TOP_LEFT
                flipRight && !flipBottom -> PointerCorner.TOP_RIGHT
                !flipRight && flipBottom -> PointerCorner.BOTTOM_LEFT
                else -> PointerCorner.BOTTOM_RIGHT
            }
        }

        val flipRight = corner == PointerCorner.TOP_RIGHT || corner == PointerCorner.BOTTOM_RIGHT
        val flipBottom = corner == PointerCorner.BOTTOM_LEFT || corner == PointerCorner.BOTTOM_RIGHT
        val tipOffX = if (flipRight) widgetWidth - tipInsetPx else tipInsetPx
        val tipOffY = if (flipBottom) widgetHeight - tipInsetPx else tipInsetPx
        val rawLeft = tipX - tipOffX
        val rawTop = tipY - tipOffY
        // Allow pointer corner to reach true screen edge while keeping body draggable
        val minLeft = -tipInsetPx
        val maxLeft = max(minLeft, viewWidth - widgetWidth + tipInsetPx)
        val minTop = -tipInsetPx
        val maxTop = max(minTop, viewHeight - widgetHeight + tipInsetPx)
        return AdaptiveMousePlacement(
            widgetLeftPx = rawLeft.coerceIn(minLeft, maxLeft),
            widgetTopPx = rawTop.coerceIn(minTop, maxTop),
            tipOffsetXPx = tipOffX,
            tipOffsetYPx = tipOffY,
            corner = corner,
        )
    }

    /**
     * Computes exact SurfaceView pixel coordinates of the virtual mouse pointer tip.
     * The tip sits at a fixed visual offset relative to the mouse overlay widget and directly drives
     * absolute Windows cursor coordinates via mapViewPointToStream, guaranteeing 0px click drift.
     */
    fun computeVirtualMouseTipViewPoint(
        widgetLeftPx: Float,
        widgetTopPx: Float,
        tipOffsetXPx: Float,
        tipOffsetYPx: Float,
    ): ViewPoint = ViewPoint(
        x = widgetLeftPx + tipOffsetXPx,
        y = widgetTopPx + tipOffsetYPx,
    )

    /**
     * Computes a non-clipped screen position for the floating Copy/Paste/SelectAll bubble near the cursor.
     */
    fun computeSelectionBubblePosition(
        anchorViewX: Float,
        anchorViewY: Float,
        bubbleWidthPx: Float,
        bubbleHeightPx: Float,
        viewWidth: Float,
        viewHeight: Float,
        marginPx: Float,
    ): ViewPoint {
        val safeMinX = marginPx
        val safeMaxX = max(safeMinX, viewWidth - bubbleWidthPx - marginPx)
        val desiredX = (anchorViewX - bubbleWidthPx * 0.5f).coerceIn(safeMinX, safeMaxX)
        val aboveY = anchorViewY - bubbleHeightPx - marginPx
        val belowY = anchorViewY + marginPx * 1.5f
        val safeMaxY = max(marginPx, viewHeight - bubbleHeightPx - marginPx)
        val desiredY = if (aboveY >= marginPx) {
            min(aboveY, safeMaxY)
        } else {
            belowY.coerceIn(marginPx, safeMaxY)
        }
        return ViewPoint(x = desiredX, y = desiredY)
    }
}
