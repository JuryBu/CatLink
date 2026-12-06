package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Modular anti-misclick dockable toolbar rail for landscape remote desktop sessions.
 *
 * - Strictly honors RemoteAntiMisclickLayout decisions (auto-docks opposite Android 3-button nav bar)
 * - Enforces a real dead-zone margin of max(48dp, actualNavInsetPx)
 * - Supports genuine draggable FLOATING mode clamped inside safe bounds
 * - Keeps TOP dock clear of the centered status pill when expanded
 */
@SuppressLint("ViewConstructor")
class RemoteAntiMisclickRail(
    context: Context,
    private val listener: Listener,
) : FrameLayout(context) {

    interface Listener {
        fun onOpenSettings()
        fun onToggleKeyboard()
        fun onToggleVirtualMouse()
        fun onPastePhoneClipboard()
        fun onScreenshot()
        fun onShowDesktop()
        fun onDisconnect()
        fun onExpandedStateChanged(expanded: Boolean, effectiveDock: RemoteAntiMisclickLayout.EffectiveRailDock)
        fun onRequestSafeBounds(widgetW: Float, widgetH: Float): RemoteAntiMisclickLayout.SafeBounds
    }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    private var dockPref = RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE
    private var navSide = RemoteAntiMisclickLayout.SystemNavSide.NONE
    private var deadZonePx = dp(RemoteAntiMisclickLayout.NAV_DEAD_ZONE_DP.toFloat())
    private var expanded = false
    private var floatingX: Float? = null
    private var floatingY: Float? = null

    private var dragDownRawX = 0f
    private var dragDownRawY = 0f
    private var dragStartX = 0f
    private var dragStartY = 0f
    private var dragMoved = false

    fun updatePlacement(
        preference: RemoteAntiMisclickLayout.RailDockPreference,
        systemNavSide: RemoteAntiMisclickLayout.SystemNavSide,
        effectiveDeadZonePx: Float,
    ) {
        dockPref = preference
        navSide = systemNavSide
        deadZonePx = maxOf(dp(RemoteAntiMisclickLayout.NAV_DEAD_ZONE_DP.toFloat()), effectiveDeadZonePx)
        rebuild()
    }

    fun isExpanded(): Boolean = expanded

    fun setExpanded(open: Boolean) {
        if (expanded == open) return
        expanded = open
        rebuild()
    }

    private fun rebuild() {
        removeAllViews()
        val decision = RemoteAntiMisclickLayout.resolveEffectiveRailDock(dockPref, navSide)
        val isTop = decision.dock == RemoteAntiMisclickLayout.EffectiveRailDock.TOP
        val isFloating = decision.dock == RemoteAntiMisclickLayout.EffectiveRailDock.FLOATING
        val isHorizontal = isTop || (isFloating && expanded)

        val container = LinearLayout(context).apply {
            orientation = if (isHorizontal) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(18f)
                setColor(Color.parseColor("#D60F172A"))
                setStroke(dpInt(1.1f), Color.parseColor("#7794A3B8"))
            }
            elevation = dp(11f)
            setPadding(dpInt(6f), dpInt(6f), dpInt(6f), dpInt(6f))
        }

        if (!expanded) {
            val handle = TextView(context).apply {
                text = when {
                    isTop -> "⋯ 操控"
                    isFloating -> "❖"
                    else -> "☰"
                }
                textSize = if (isFloating) 15f else 13f
                gravity = Gravity.CENTER
                setTextColor(Color.WHITE)
                setPadding(dpInt(9f), dpInt(8f), dpInt(9f), dpInt(8f))
                if (isFloating) {
                    setOnTouchListener(createFloatingTouchListener(container) {
                        expanded = true
                        rebuild()
                    })
                } else {
                    setOnClickListener {
                        expanded = true
                        rebuild()
                    }
                }
            }
            container.addView(handle)
        } else {
            val actions = listOf(
                "收起" to {
                    expanded = false
                    rebuild()
                },
                "操控" to { listener.onOpenSettings() },
                "键盘" to { listener.onToggleKeyboard() },
                "鼠标" to { listener.onToggleVirtualMouse() },
                "贴板" to { listener.onPastePhoneClipboard() },
                "截图" to { listener.onScreenshot() },
                "桌面" to { listener.onShowDesktop() },
                "退出" to { listener.onDisconnect() },
            )
            for ((idx, pair) in actions.withIndex()) {
                val (label, act) = pair
                val btn = TextView(context).apply {
                    text = label
                    textSize = 11f
                    gravity = Gravity.CENTER
                    setTextColor(if (label == "退出") Color.parseColor("#FCA5A5") else Color.WHITE)
                    background = GradientDrawable().apply {
                        shape = GradientDrawable.RECTANGLE
                        cornerRadius = dp(10f)
                        setColor(if (label == "退出") Color.parseColor("#44EF4444") else Color.parseColor("#44334155"))
                    }
                    setPadding(dpInt(8f), dpInt(7f), dpInt(8f), dpInt(7f))
                    if (isFloating && idx == 0) {
                        setOnTouchListener(createFloatingTouchListener(container) { act() })
                    } else {
                        setOnClickListener { act() }
                    }
                }
                val lp = LinearLayout.LayoutParams(
                    if (isHorizontal) ViewGroup.LayoutParams.WRAP_CONTENT else dpInt(46f),
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    if (idx < actions.lastIndex) {
                        if (isHorizontal) marginEnd = dpInt(5f) else bottomMargin = dpInt(5f)
                    }
                }
                container.addView(btn, lp)
            }
        }

        val edgePad = dpInt(10f)
        val safeMargin = deadZonePx.roundToInt() + dpInt(6f)
        val lp = when (decision.dock) {
            RemoteAntiMisclickLayout.EffectiveRailDock.LEFT -> LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.START or Gravity.CENTER_VERTICAL,
            ).apply {
                leftMargin = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.LEFT) safeMargin else edgePad
            }
            RemoteAntiMisclickLayout.EffectiveRailDock.RIGHT -> LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.END or Gravity.CENTER_VERTICAL,
            ).apply {
                rightMargin = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.RIGHT) safeMargin else edgePad
            }
            RemoteAntiMisclickLayout.EffectiveRailDock.TOP -> LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            ).apply {
                // Place cleanly below the centered telemetry pill so they never collide
                topMargin = dpInt(38f)
                leftMargin = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.LEFT) safeMargin else edgePad
                rightMargin = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.RIGHT) safeMargin else edgePad
            }
            RemoteAntiMisclickLayout.EffectiveRailDock.FLOATING -> LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.START,
            )
        }
        addView(container, lp)

        if (isFloating) {
            container.post {
                val w = container.width.toFloat().coerceAtLeast(dp(44f))
                val h = container.height.toFloat().coerceAtLeast(dp(44f))
                val bounds = listener.onRequestSafeBounds(w, h)
                val targetX = (floatingX ?: bounds.minX).coerceIn(bounds.minX, bounds.maxX)
                val targetY = (floatingY ?: dp(56f)).coerceIn(bounds.minY, bounds.maxY)
                container.x = targetX
                container.y = targetY
                floatingX = targetX
                floatingY = targetY
            }
        }
        listener.onExpandedStateChanged(expanded, decision.dock)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createFloatingTouchListener(targetView: View, onClick: () -> Unit): OnTouchListener =
        OnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    dragDownRawX = ev.rawX
                    dragDownRawY = ev.rawY
                    dragStartX = targetView.x
                    dragStartY = targetView.y
                    dragMoved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - dragDownRawX
                    val dy = ev.rawY - dragDownRawY
                    if (abs(dx) > dp(6f) || abs(dy) > dp(6f)) {
                        dragMoved = true
                    }
                    if (dragMoved) {
                        val bounds = listener.onRequestSafeBounds(
                            targetView.width.toFloat().coerceAtLeast(dp(44f)),
                            targetView.height.toFloat().coerceAtLeast(dp(44f)),
                        )
                        val nx = (dragStartX + dx).coerceIn(bounds.minX, bounds.maxX)
                        val ny = (dragStartY + dy).coerceIn(bounds.minY, bounds.maxY)
                        targetView.x = nx
                        targetView.y = ny
                        floatingX = nx
                        floatingY = ny
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragMoved) {
                        onClick()
                    }
                    true
                }
                else -> false
            }
        }
}
