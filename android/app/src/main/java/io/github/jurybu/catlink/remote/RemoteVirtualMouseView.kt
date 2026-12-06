package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Zero-drift floating virtual mouse overlay.
 *
 * Unlike commercial tools whose virtual mouse clicks drift sideways until you manually tap first,
 * this widget renders an explicit high-contrast cursor pointer tip anchored at a fixed pixel offset
 * (tipOffsetXPx, tipOffsetYPx) and continuously sends exact absolute Windows coordinates derived
 * from RemoteCoordinateMapper.computeVirtualMouseTipViewPoint(...).
 *
 * Supports:
 * - Collapsed floating pill ("小白鼠豆") vs expanded translucent hardware-mouse pad
 * - Dedicated Left / Right / Scroll-Wheel / Drag-Select-Lock buttons
 * - Automatic Copy/Paste/SelectAll selection bubble callback on releasing drag-selection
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
        fun onRequestSafeBounds(widgetW: Float, widgetH: Float): RemoteAntiMisclickLayout.SafeBounds
    }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    // Exact tip hotspot inside this FrameLayout when expanded
    private val tipHotspotX = dp(4f)
    private val tipHotspotY = dp(4f)

    private var expanded: Boolean = false
    private var dragLockActive: Boolean = false
    private var leftDragMoved: Boolean = false

    private val collapsedBean: TextView
    private val expandedContainer: FrameLayout
    private val dragLockBtn: TextView
    private val leftBtn: TextView

    private var moveDownRawX = 0f
    private var moveDownRawY = 0f
    private var startTransX = 0f
    private var startTransY = 0f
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

        // 2. Expanded mouse pad with sharp pointer tip at top-left (tipHotspotX, tipHotspotY)
        expandedContainer = FrameLayout(context).apply {
            visibility = View.GONE
            clipChildren = false
            clipToPadding = false
        }

        val pointerView = CursorTipView(context)
        expandedContainer.addView(
            pointerView,
            LayoutParams(dpInt(24f), dpInt(28f)).apply {
                leftMargin = dpInt(2f)
                topMargin = dpInt(2f)
            }
        )

        val mouseBody = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(24f)
                setColor(Color.parseColor("#C81E293B"))
                setStroke(dpInt(1.5f), Color.parseColor("#99CBD5E1"))
            }
            elevation = dp(8f)
            setPadding(dpInt(6f), dpInt(6f), dpInt(6f), dpInt(6f))
        }

        // Top row: Left button | Wheel strip | Right button
        val topRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }

        leftBtn = TextView(context).apply {
            text = "左"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
            setOnTouchListener(createLeftButtonTouchListener())
        }

        val wheelStrip = TextView(context).apply {
            text = "▲\n▼"
            textSize = 9.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#E2E8F0"))
            background = makeButtonBg(Color.parseColor("#55475569"), 10f)
            setOnTouchListener(createWheelTouchListener())
        }

        val rightBtn = TextView(context).apply {
            text = "右"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = makeButtonBg(Color.parseColor("#5564748B"), 14f)
            setOnClickListener {
                val tip = currentTipViewPoint()
                listener.onRightClick(tip.x, tip.y)
            }
        }

        topRow.addView(leftBtn, LinearLayout.LayoutParams(0, dpInt(46f), 1f).apply { marginEnd = dpInt(4f) })
        topRow.addView(wheelStrip, LinearLayout.LayoutParams(dpInt(26f), dpInt(46f)).apply { marginEnd = dpInt(4f) })
        topRow.addView(rightBtn, LinearLayout.LayoutParams(0, dpInt(46f), 1f))
        mouseBody.addView(topRow, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        // Bottom handle row: Drag-Select Lock | Palm Grip (drag to move tip) | Collapse X
        val bottomRow = LinearLayout(context).apply {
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

        val palmGrip = TextView(context).apply {
            text = "拖动瞄准"
            textSize = 10.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#CBD5E1"))
            background = makeButtonBg(Color.parseColor("#44334155"), 10f)
            setOnTouchListener(createBodyDragTouchListener())
        }

        val closeBtn = TextView(context).apply {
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

        expandedContainer.addView(
            mouseBody,
            LayoutParams(dpInt(136f), dpInt(96f)).apply {
                leftMargin = dpInt(16f)
                topMargin = dpInt(16f)
            }
        )

        addView(collapsedBean, LayoutParams(dpInt(46f), dpInt(46f)))
        addView(expandedContainer, LayoutParams(dpInt(156f), dpInt(116f)))
    }

    fun isExpanded(): Boolean = expanded

    fun setExpanded(open: Boolean) {
        if (expanded == open) return
        if (!open && dragLockActive) {
            releaseDragLock(triggerBubble = false)
        }
        expanded = open
        collapsedBean.visibility = if (open) View.GONE else View.VISIBLE
        expandedContainer.visibility = if (open) View.VISIBLE else View.GONE
        post {
            clampIntoSafeBounds()
            if (open) {
                val tip = currentTipViewPoint()
                listener.onTipMoved(tip.x, tip.y)
            }
        }
    }

    fun currentTipViewPoint(): RemoteCoordinateMapper.ViewPoint {
        return RemoteCoordinateMapper.computeVirtualMouseTipViewPoint(
            widgetLeftPx = x,
            widgetTopPx = y,
            tipOffsetXPx = if (expanded) tipHotspotX else dp(23f),
            tipOffsetYPx = if (expanded) tipHotspotY else dp(23f),
        )
    }

    fun clampIntoSafeBounds() {
        val w = if (expanded) dp(156f) else dp(46f)
        val h = if (expanded) dp(116f) else dp(46f)
        val bounds = listener.onRequestSafeBounds(w, h)
        x = x.coerceIn(bounds.minX, bounds.maxX)
        y = y.coerceIn(bounds.minY, bounds.maxY)
    }

    private fun toggleDragLock() {
        val tip = currentTipViewPoint()
        if (!dragLockActive) {
            dragLockActive = true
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
                startTransX = x
                startTransY = y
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
                    x = startTransX + dx
                    y = startTransY + dy
                    clampIntoSafeBounds()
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
                moveDownRawX = ev.rawX
                moveDownRawY = ev.rawY
                startTransX = x
                startTransY = y
                true
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = ev.rawX - moveDownRawX
                val dy = ev.rawY - moveDownRawY
                x = startTransX + dx
                y = startTransY + dy
                clampIntoSafeBounds()
                if (dragLockActive && (abs(dx) > dp(4f) || abs(dy) > dp(4f))) {
                    leftDragMoved = true
                }
                val tip = currentTipViewPoint()
                listener.onTipMoved(tip.x, tip.y)
                true
            }
            else -> true
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createLeftButtonTouchListener(): OnTouchListener = OnTouchListener { _, ev ->
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (dragLockActive) {
                    releaseDragLock(triggerBubble = leftDragMoved)
                    return@OnTouchListener true
                }
                leftBtn.background = makeButtonBg(Color.parseColor("#DD0EA5E9"), 14f)
                val tip = currentTipViewPoint()
                listener.onLeftButton(down = true, tipViewX = tip.x, tipViewY = tip.y)
                true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (!dragLockActive) {
                    leftBtn.background = makeButtonBg(Color.parseColor("#6638BDF8"), 14f)
                    val tip = currentTipViewPoint()
                    listener.onLeftButton(down = false, tipViewX = tip.x, tipViewY = tip.y)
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
                    lastY = ev.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - lastY
                    if (abs(dy) >= dp(4f)) {
                        lastY = ev.rawY
                        // Swipe down scrolls page down (negative Windows WHEEL_DELTA)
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
     * Draws a crisp white arrow with dark outline whose exact tip lies at (2dp, 2dp) of this view.
     */
    private class CursorTipView(context: Context) : View(context) {
        private val d = resources.displayMetrics.density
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
            arrowPath.reset()
            arrowPath.moveTo(2f * d, 2f * d)
            arrowPath.lineTo(2f * d, 20f * d)
            arrowPath.lineTo(7.2f * d, 15.2f * d)
            arrowPath.lineTo(11.5f * d, 23f * d)
            arrowPath.lineTo(14.5f * d, 21.4f * d)
            arrowPath.lineTo(10.2f * d, 13.8f * d)
            arrowPath.lineTo(16.8f * d, 13.5f * d)
            arrowPath.close()
            canvas.drawPath(arrowPath, fillPaint)
            canvas.drawPath(arrowPath, strokePaint)
        }
    }
}
