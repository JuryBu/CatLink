package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Zero-drift, zero-dead-zone floating virtual mouse overlay.
 *
 * Key upgrades over commercial remote mice:
 * 1. Adaptive 4-corner pointer flip: when moving near the bottom (Windows Taskbar / Start menu) or
 *    right edge (Window Close X / system tray), the sharp pointer tip seamlessly flips corners so
 *    every pixel from (0,0) to (W-1, H-1) is 100% reachable with 0px offset.
 * 2. Exact integer-aligned hotspot offset (`marginPx + 2dp`) eliminating fractional-density rounding drift.
 * 3. Direct Left-button hold-and-drag selection + one-hand Drag-Select Lock: releasing after drag
 *    automatically opens the Copy / Paste / Select All / Cut / Right-Click bubble next to the cursor.
 * 4. Deterministic resetInteractionState() ensures hiding the mouse never leaves PC Left-button stuck.
 */
@SuppressLint("ViewConstructor")
class RemoteVirtualMouseView(
    context: Context,
    private val listener: Listener,
) : FrameLayout(context) {

    interface Listener {
        fun onTipMoved(tipViewX: Float, tipViewY: Float)
        fun onLeftButton(down: Boolean, tipViewX: Float, tipViewY: Float)
        fun onRightClick(tipViewX: Float, tipViewY: Float)
        fun onScrollVertical(wheelDelta: Short)
        fun onDragSelectionReleased(tipViewX: Float, tipViewY: Float)
        fun onRequestViewportSize(): Pair<Float, Float>
        fun onRequestSafeBounds(widgetW: Float, widgetH: Float): RemoteAntiMisclickLayout.SafeBounds
    }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    private var sizeScale: Float = RemoteSessionConfig.VirtualMouseSize.STANDARD.scale
    private fun sdp(v: Float): Float = dp(v * sizeScale)
    private fun sdpInt(v: Float): Int = dpInt(v * sizeScale)

    private var beanSizePx: Int = dpInt(46f)
    private var expandedWInt: Int = dpInt(156f)
    private var expandedHInt: Int = dpInt(116f)
    private val pointerMarginInt = dpInt(2f)
    private val tipInsetPx: Float = pointerMarginInt.toFloat() + 2f * density
    private val cornerHysteresisPx: Float = dp(28f)
    private val flipInterpolator = DecelerateInterpolator()

    private var expanded: Boolean = false
    private var dragLockActive: Boolean = false
    private var leftButtonPressed: Boolean = false
    private var leftDragMoved: Boolean = false

    private var activeCorner = RemoteCoordinateMapper.PointerCorner.TOP_LEFT
    private var currentTipX = dp(120f)
    private var currentTipY = dp(140f)
    private var currentTipOffX = tipInsetPx
    private var currentTipOffY = tipInsetPx

    private val collapsedBean: TextView
    private val expandedContainer: FrameLayout
    private val pointerView: CursorTipView
    private val mouseBody: LinearLayout
    private val topRow: LinearLayout
    private val bottomRow: LinearLayout
    private val dragLockBtn: TextView
    private val leftBtn: TextView
    private val wheelStrip: TextView
    private val rightBtn: TextView
    private val palmGrip: TextView
    private val closeBtn: TextView

    private var moveDownRawX = 0f
    private var moveDownRawY = 0f
    private var startTipX = 0f
    private var startTipY = 0f
    private var startBeanX = 0f
    private var startBeanY = 0f
    private var isDraggingWidget = false

    init {
        clipChildren = false
        clipToPadding = false

        // 1. Collapsed floating mouse bean
        collapsedBean = TextView(context).apply {
            text = "🖱"
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#CC161B26"))
                setStroke(dpInt(1.2f), Color.parseColor("#8894A3B8"))
            }
            elevation = dp(6f)
            setOnTouchListener(createBeanTouchListener())
        }

        // 2. Expanded translucent hardware-mouse pad with adaptive 4-corner pointer arrow
        expandedContainer = FrameLayout(context).apply {
            visibility = View.GONE
            clipChildren = false
            clipToPadding = false
        }

        pointerView = CursorTipView(context)
        mouseBody = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(24f)
                setColor(Color.parseColor("#CC1E293B"))
                setStroke(dpInt(1.5f), Color.parseColor("#99CBD5E1"))
            }
            elevation = dp(8f)
            setPadding(dpInt(6f), dpInt(6f), dpInt(6f), dpInt(6f))
        }

        topRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }

        leftBtn = TextView(context).apply {
            text = "左/拖"
            textSize = 11f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
            setOnTouchListener(createLeftButtonTouchListener())
        }

        wheelStrip = TextView(context).apply {
            text = "▲\n▼"
            textSize = 9.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#E2E8F0"))
            background = makeButtonBg(Color.parseColor("#55475569"), 10f)
            setOnTouchListener(createWheelTouchListener())
        }

        rightBtn = TextView(context).apply {
            text = "右"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = makeButtonBg(Color.parseColor("#5564748B"), 14f)
            setOnClickListener {
                finishBodyFlipAnimationImmediately()
                val tip = currentTipViewPoint()
                listener.onRightClick(tip.x, tip.y)
            }
        }

        topRow.addView(leftBtn, LinearLayout.LayoutParams(0, dpInt(46f), 1f).apply { marginEnd = dpInt(4f) })
        topRow.addView(wheelStrip, LinearLayout.LayoutParams(dpInt(26f), dpInt(46f)).apply { marginEnd = dpInt(4f) })
        topRow.addView(rightBtn, LinearLayout.LayoutParams(0, dpInt(46f), 1f))
        mouseBody.addView(topRow, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        bottomRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dpInt(5f), 0, 0)
        }

        dragLockBtn = TextView(context).apply {
            text = "划选"
            textSize = 10.5f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = makeButtonBg(Color.parseColor("#55475569"), 10f)
            setOnClickListener { toggleDragLock() }
        }

        palmGrip = TextView(context).apply {
            text = "拖动瞄准"
            textSize = 10.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#CBD5E1"))
            background = makeButtonBg(Color.parseColor("#44334155"), 10f)
            setOnTouchListener(createBodyDragTouchListener())
        }

        closeBtn = TextView(context).apply {
            text = "✕"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#F8FAFC"))
            background = makeButtonBg(Color.parseColor("#66475569"), 10f)
            setOnClickListener { setExpanded(false) }
        }

        bottomRow.addView(dragLockBtn, LinearLayout.LayoutParams(dpInt(36f), dpInt(32f)).apply { marginEnd = dpInt(4f) })
        bottomRow.addView(palmGrip, LinearLayout.LayoutParams(0, dpInt(32f), 1f).apply { marginEnd = dpInt(4f) })
        bottomRow.addView(closeBtn, LinearLayout.LayoutParams(dpInt(28f), dpInt(32f)))
        mouseBody.addView(bottomRow, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        expandedContainer.addView(mouseBody, LayoutParams(dpInt(136f), dpInt(96f)))
        expandedContainer.addView(pointerView, LayoutParams(dpInt(24f), dpInt(24f)))

        addView(collapsedBean, LayoutParams(dpInt(46f), dpInt(46f)))
        addView(expandedContainer, LayoutParams(expandedWInt, expandedHInt))
        applyCornerLayout(RemoteCoordinateMapper.PointerCorner.TOP_LEFT)
    }

    fun isExpanded(): Boolean = expanded

    /**
     * Dynamically scales the floating virtual mouse pad and collapsed bean (1.0x / 1.25x / 1.5x)
     * while keeping the active arrow tip anchored at its current screen pixel.
     */
    fun applySizeScale(size: RemoteSessionConfig.VirtualMouseSize) {
        val nextScale = size.scale.coerceIn(0.85f, 1.6f)
        if (abs(nextScale - sizeScale) < 0.005f) return
        sizeScale = nextScale
        finishBodyFlipAnimationImmediately()

        beanSizePx = dpInt(46f + (sizeScale - 1f) * 20f)
        expandedWInt = sdpInt(156f)
        expandedHInt = sdpInt(116f)

        val bodyW = sdpInt(136f)
        val bodyH = sdpInt(96f)
        val bodyPad = sdpInt(6f)
        val topBtnH = sdpInt(46f)
        val wheelW = sdpInt(26f)
        val gap = sdpInt(4f)
        val botBtnH = sdpInt(32f)
        val dragLockW = sdpInt(36f)
        val closeW = sdpInt(28f)
        val fontScale = 1f + (sizeScale - 1f) * 0.55f

        collapsedBean.textSize = 18f * fontScale
        collapsedBean.layoutParams = LayoutParams(beanSizePx, beanSizePx)
        expandedContainer.layoutParams = LayoutParams(expandedWInt, expandedHInt)

        mouseBody.setPadding(bodyPad, bodyPad, bodyPad, bodyPad)
        mouseBody.background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = sdp(24f)
            setColor(Color.parseColor("#CC1E293B"))
            setStroke(dpInt(1.5f), Color.parseColor("#99CBD5E1"))
        }
        mouseBody.layoutParams = (mouseBody.layoutParams as LayoutParams).apply {
            width = bodyW
            height = bodyH
        }

        leftBtn.textSize = 11f * fontScale
        leftBtn.layoutParams = LinearLayout.LayoutParams(0, topBtnH, 1f).apply { marginEnd = gap }
        wheelStrip.textSize = 9.5f * fontScale
        wheelStrip.layoutParams = LinearLayout.LayoutParams(wheelW, topBtnH).apply { marginEnd = gap }
        rightBtn.textSize = 11.5f * fontScale
        rightBtn.layoutParams = LinearLayout.LayoutParams(0, topBtnH, 1f)

        bottomRow.setPadding(0, sdpInt(5f), 0, 0)
        dragLockBtn.textSize = 10.5f * fontScale
        dragLockBtn.layoutParams = LinearLayout.LayoutParams(dragLockW, botBtnH).apply { marginEnd = gap }
        palmGrip.textSize = 10.5f * fontScale
        palmGrip.layoutParams = LinearLayout.LayoutParams(0, botBtnH, 1f).apply { marginEnd = gap }
        closeBtn.textSize = 11.5f * fontScale
        closeBtn.layoutParams = LinearLayout.LayoutParams(closeW, botBtnH)

        applyCornerLayout(activeCorner)
        post {
            if (expanded) {
                moveExpandedTipTo(
                    desiredTipX = currentTipX,
                    desiredTipY = currentTipY,
                    notifyMove = false,
                    lockCorner = false,
                    preserveCornerWithHysteresis = true,
                    animateCornerFlip = false,
                )
            } else {
                clampCollapsedBean()
            }
        }
    }

    fun setExpanded(open: Boolean) {
        if (expanded == open) return
        if (!open) {
            resetInteractionState()
        }
        expanded = open
        collapsedBean.visibility = if (open) View.GONE else View.VISIBLE
        expandedContainer.visibility = if (open) View.VISIBLE else View.GONE
        post {
            if (open) {
                finishBodyFlipAnimationImmediately()
                val halfBean = beanSizePx * 0.5f
                moveExpandedTipTo(
                    desiredTipX = x + halfBean,
                    desiredTipY = y + halfBean,
                    notifyMove = true,
                    lockCorner = false,
                    preserveCornerWithHysteresis = false,
                    animateCornerFlip = false,
                )
            } else {
                clampCollapsedBean()
            }
        }
    }

    /**
     * Deterministically releases any held left mouse button / drag lock before hiding or closing.
     */
    fun resetInteractionState() {
        finishBodyFlipAnimationImmediately()
        val hadPressed = dragLockActive || leftButtonPressed
        dragLockActive = false
        leftButtonPressed = false
        leftDragMoved = false
        dragLockBtn.background = makeButtonBg(Color.parseColor("#55475569"), 10f)
        dragLockBtn.text = "划选"
        leftBtn.background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
        if (hadPressed) {
            val tip = currentTipViewPoint()
            listener.onLeftButton(down = false, tipViewX = tip.x, tipViewY = tip.y)
        }
    }

    fun currentTipViewPoint(): RemoteCoordinateMapper.ViewPoint {
        return if (expanded) {
            RemoteCoordinateMapper.computeVirtualMouseTipViewPoint(
                widgetLeftPx = x,
                widgetTopPx = y,
                tipOffsetXPx = currentTipOffX,
                tipOffsetYPx = currentTipOffY,
            )
        } else {
            val halfBean = beanSizePx * 0.5f
            RemoteCoordinateMapper.ViewPoint(x + halfBean, y + halfBean)
        }
    }

    fun clampIntoSafeBounds() {
        if (expanded) {
            finishBodyFlipAnimationImmediately()
            moveExpandedTipTo(
                desiredTipX = currentTipX,
                desiredTipY = currentTipY,
                notifyMove = false,
                lockCorner = false,
                preserveCornerWithHysteresis = true,
                animateCornerFlip = false,
            )
        } else {
            clampCollapsedBean()
        }
    }

    private fun finishBodyFlipAnimationImmediately() {
        mouseBody.animate().cancel()
        mouseBody.translationX = 0f
        mouseBody.translationY = 0f
    }

    private fun bodyMarginsForCorner(corner: RemoteCoordinateMapper.PointerCorner): Pair<Int, Int> {
        val bodyShift = sdpInt(16f)
        val edgePad = sdpInt(4f)
        return when (corner) {
            RemoteCoordinateMapper.PointerCorner.TOP_LEFT -> bodyShift to bodyShift
            RemoteCoordinateMapper.PointerCorner.TOP_RIGHT -> edgePad to bodyShift
            RemoteCoordinateMapper.PointerCorner.BOTTOM_LEFT -> bodyShift to edgePad
            RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT -> edgePad to edgePad
        }
    }

    private fun rebalanceCornerAfterDrag(animated: Boolean = true) {
        if (!expanded) return
        moveExpandedTipTo(
            desiredTipX = currentTipX,
            desiredTipY = currentTipY,
            notifyMove = false,
            lockCorner = false,
            preserveCornerWithHysteresis = true,
            animateCornerFlip = animated,
        )
    }

    private fun clampCollapsedBean() {
        val sz = beanSizePx.toFloat()
        val b = listener.onRequestSafeBounds(sz, sz)
        x = x.coerceIn(b.minX, b.maxX)
        y = y.coerceIn(b.minY, b.maxY)
    }

    private fun moveExpandedTipTo(
        desiredTipX: Float,
        desiredTipY: Float,
        notifyMove: Boolean,
        lockCorner: Boolean = false,
        preserveCornerWithHysteresis: Boolean = true,
        animateCornerFlip: Boolean = false,
    ) {
        val (viewW, viewH) = listener.onRequestViewportSize()
        val safe = listener.onRequestSafeBounds(expandedWInt.toFloat(), expandedHInt.toFloat())
        val prevCorner = activeCorner
        val prevWidgetX = x
        val prevWidgetY = y
        val (oldBodyMarginX, oldBodyMarginY) = bodyMarginsForCorner(prevCorner)
        val oldBodyScreenX = prevWidgetX + oldBodyMarginX + mouseBody.translationX
        val oldBodyScreenY = prevWidgetY + oldBodyMarginY + mouseBody.translationY

        val placement = RemoteCoordinateMapper.computeAdaptiveVirtualMousePlacement(
            desiredTipX = desiredTipX,
            desiredTipY = desiredTipY,
            viewWidth = viewW,
            viewHeight = viewH,
            widgetWidth = expandedWInt.toFloat(),
            widgetHeight = expandedHInt.toFloat(),
            tipInsetPx = tipInsetPx,
            safeBounds = safe,
            currentCorner = if (lockCorner || preserveCornerWithHysteresis) prevCorner else null,
            lockCorner = lockCorner,
            hysteresisPx = if (preserveCornerWithHysteresis) cornerHysteresisPx else 0f,
        )
        val cornerChanged = placement.corner != prevCorner
        if (cornerChanged) {
            applyCornerLayout(placement.corner)
        }
        currentTipOffX = placement.tipOffsetXPx
        currentTipOffY = placement.tipOffsetYPx
        x = placement.widgetLeftPx
        y = placement.widgetTopPx
        currentTipX = x + currentTipOffX
        currentTipY = y + currentTipOffY

        if (cornerChanged && animateCornerFlip) {
            val (newBodyMarginX, newBodyMarginY) = bodyMarginsForCorner(placement.corner)
            val newBodyScreenX = x + newBodyMarginX
            val newBodyScreenY = y + newBodyMarginY
            mouseBody.animate().cancel()
            mouseBody.translationX = oldBodyScreenX - newBodyScreenX
            mouseBody.translationY = oldBodyScreenY - newBodyScreenY
            mouseBody.animate()
                .translationX(0f)
                .translationY(0f)
                .setDuration(150L)
                .setInterpolator(flipInterpolator)
                .start()
        } else if (cornerChanged) {
            finishBodyFlipAnimationImmediately()
        }

        if (notifyMove) {
            listener.onTipMoved(currentTipX, currentTipY)
        }
    }

    private fun applyCornerLayout(corner: RemoteCoordinateMapper.PointerCorner) {
        activeCorner = corner
        pointerView.corner = corner
        pointerView.invalidate()

        val ptrLp = pointerView.layoutParams as LayoutParams
        val bodyLp = mouseBody.layoutParams as LayoutParams
        val ptrSize = dpInt(24f)
        val (bodyLeft, bodyTop) = bodyMarginsForCorner(corner)

        when (corner) {
            RemoteCoordinateMapper.PointerCorner.TOP_LEFT -> {
                ptrLp.leftMargin = pointerMarginInt
                ptrLp.topMargin = pointerMarginInt
            }
            RemoteCoordinateMapper.PointerCorner.TOP_RIGHT -> {
                ptrLp.leftMargin = expandedWInt - ptrSize - pointerMarginInt
                ptrLp.topMargin = pointerMarginInt
            }
            RemoteCoordinateMapper.PointerCorner.BOTTOM_LEFT -> {
                ptrLp.leftMargin = pointerMarginInt
                ptrLp.topMargin = expandedHInt - ptrSize - pointerMarginInt
            }
            RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT -> {
                ptrLp.leftMargin = expandedWInt - ptrSize - pointerMarginInt
                ptrLp.topMargin = expandedHInt - ptrSize - pointerMarginInt
            }
        }
        bodyLp.leftMargin = bodyLeft
        bodyLp.topMargin = bodyTop
        pointerView.layoutParams = ptrLp
        mouseBody.layoutParams = bodyLp
    }

    private fun toggleDragLock() {
        val tip = currentTipViewPoint()
        if (!dragLockActive) {
            dragLockActive = true
            leftButtonPressed = true
            leftDragMoved = false
            dragLockBtn.background = makeButtonBg(Color.parseColor("#DD0EA5E9"), 10f)
            dragLockBtn.text = "锁定"
            leftBtn.background = makeButtonBg(Color.parseColor("#DD0284C7"), 14f)
            listener.onLeftButton(down = true, tipViewX = tip.x, tipViewY = tip.y)
        } else {
            releaseDragLock(triggerBubble = leftDragMoved)
        }
    }

    private fun releaseDragLock(triggerBubble: Boolean) {
        val tip = currentTipViewPoint()
        dragLockActive = false
        leftButtonPressed = false
        dragLockBtn.background = makeButtonBg(Color.parseColor("#55475569"), 10f)
        dragLockBtn.text = "划选"
        leftBtn.background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
        listener.onLeftButton(down = false, tipViewX = tip.x, tipViewY = tip.y)
        if (triggerBubble) {
            listener.onDragSelectionReleased(tip.x, tip.y)
        }
        leftDragMoved = false
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createBeanTouchListener(): OnTouchListener = OnTouchListener { _, ev ->
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                moveDownRawX = ev.rawX
                moveDownRawY = ev.rawY
                startBeanX = x
                startBeanY = y
                isDraggingWidget = false
                true
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = ev.rawX - moveDownRawX
                val dy = ev.rawY - moveDownRawY
                if (abs(dx) > dp(6f) || abs(dy) > dp(6f)) {
                    isDraggingWidget = true
                }
                if (isDraggingWidget) {
                    x = startBeanX + dx
                    y = startBeanY + dy
                    clampCollapsedBean()
                }
                true
            }
            MotionEvent.ACTION_UP -> {
                if (!isDraggingWidget) {
                    setExpanded(true)
                }
                true
            }
            else -> false
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createBodyDragTouchListener(): OnTouchListener = OnTouchListener { _, ev ->
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                finishBodyFlipAnimationImmediately()
                moveDownRawX = ev.rawX
                moveDownRawY = ev.rawY
                startTipX = currentTipX
                startTipY = currentTipY
                true
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = ev.rawX - moveDownRawX
                val dy = ev.rawY - moveDownRawY
                if (dragLockActive && (abs(dx) > dp(4f) || abs(dy) > dp(4f))) {
                    leftDragMoved = true
                }
                // Lock active pointer corner during drag so the body never jumps away under the finger
                moveExpandedTipTo(
                    desiredTipX = startTipX + dx,
                    desiredTipY = startTipY + dy,
                    notifyMove = true,
                    lockCorner = true,
                    preserveCornerWithHysteresis = true,
                    animateCornerFlip = false,
                )
                true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                rebalanceCornerAfterDrag(animated = true)
                true
            }
            else -> true
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createLeftButtonTouchListener(): OnTouchListener = OnTouchListener { _, ev ->
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                finishBodyFlipAnimationImmediately()
                if (dragLockActive) {
                    releaseDragLock(triggerBubble = leftDragMoved)
                    return@OnTouchListener true
                }
                moveDownRawX = ev.rawX
                moveDownRawY = ev.rawY
                startTipX = currentTipX
                startTipY = currentTipY
                leftDragMoved = false
                leftButtonPressed = true
                leftBtn.background = makeButtonBg(Color.parseColor("#DD0EA5E9"), 14f)
                val tip = currentTipViewPoint()
                listener.onLeftButton(down = true, tipViewX = tip.x, tipViewY = tip.y)
                true
            }
            MotionEvent.ACTION_MOVE -> {
                if (!dragLockActive && leftButtonPressed) {
                    val dx = ev.rawX - moveDownRawX
                    val dy = ev.rawY - moveDownRawY
                    if (abs(dx) > dp(5f) || abs(dy) > dp(5f)) {
                        leftDragMoved = true
                        moveExpandedTipTo(
                            desiredTipX = startTipX + dx,
                            desiredTipY = startTipY + dy,
                            notifyMove = true,
                            lockCorner = true,
                            preserveCornerWithHysteresis = true,
                            animateCornerFlip = false,
                        )
                    }
                }
                true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (!dragLockActive && leftButtonPressed) {
                    leftButtonPressed = false
                    leftBtn.background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
                    val tip = currentTipViewPoint()
                    listener.onLeftButton(down = false, tipViewX = tip.x, tipViewY = tip.y)
                    if (leftDragMoved && ev.actionMasked == MotionEvent.ACTION_UP) {
                        listener.onDragSelectionReleased(tip.x, tip.y)
                    }
                    if (leftDragMoved) {
                        rebalanceCornerAfterDrag(animated = true)
                    }
                    leftDragMoved = false
                }
                true
            }
            else -> true
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createWheelTouchListener(): OnTouchListener {
        var lastY = 0f
        return OnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    finishBodyFlipAnimationImmediately()
                    lastY = ev.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - lastY
                    if (abs(dy) >= dp(4f)) {
                        lastY = ev.rawY
                        val delta = (-dy * 2.4f).roundToInt().coerceIn(-360, 360).toShort()
                        listener.onScrollVertical(delta)
                    }
                    true
                }
                else -> true
            }
        }
    }

    private fun makeButtonBg(color: Int, radiusDp: Float): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp)
            setColor(color)
        }

    /**
     * Crisp white pointer arrow with dark outline that flips cleanly across all 4 corners while
     * keeping the exact arrow tip at `2dp` inset from the active corner edge.
     */
    private class CursorTipView(context: Context) : View(context) {
        private val d = resources.displayMetrics.density
        var corner: RemoteCoordinateMapper.PointerCorner = RemoteCoordinateMapper.PointerCorner.TOP_LEFT

        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            style = Paint.Style.FILL
        }
        private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#E60F172A")
            style = Paint.Style.STROKE
            strokeWidth = 2.0f * d
            strokeJoin = Paint.Join.ROUND
        }
        private val arrowPath = Path()

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            canvas.save()
            val w = width.toFloat()
            val h = height.toFloat()
            when (corner) {
                RemoteCoordinateMapper.PointerCorner.TOP_LEFT -> {}
                RemoteCoordinateMapper.PointerCorner.TOP_RIGHT -> {
                    canvas.scale(-1f, 1f, w * 0.5f, h * 0.5f)
                }
                RemoteCoordinateMapper.PointerCorner.BOTTOM_LEFT -> {
                    canvas.scale(1f, -1f, w * 0.5f, h * 0.5f)
                }
                RemoteCoordinateMapper.PointerCorner.BOTTOM_RIGHT -> {
                    canvas.scale(-1f, -1f, w * 0.5f, h * 0.5f)
                }
            }
            arrowPath.reset()
            arrowPath.moveTo(2f * d, 2f * d)
            arrowPath.lineTo(2f * d, 19f * d)
            arrowPath.lineTo(7f * d, 14.5f * d)
            arrowPath.lineTo(11f * d, 21.5f * d)
            arrowPath.lineTo(14f * d, 20f * d)
            arrowPath.lineTo(9.8f * d, 13.2f * d)
            arrowPath.lineTo(16.2f * d, 12.8f * d)
            arrowPath.close()
            canvas.drawPath(arrowPath, fillPaint)
            canvas.drawPath(arrowPath, strokePaint)
            canvas.restore()
        }
    }
}
