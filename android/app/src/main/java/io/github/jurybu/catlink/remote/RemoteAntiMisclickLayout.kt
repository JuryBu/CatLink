package io.github.jurybu.catlink.remote

/**
 * Anti-misclick layout engine for Android landscape remote control.
 *
 * Detects which physical edge hosts the Android 3-button navigation bar (Back / Home / Recents)
 * via WindowInsets and automatically docks the remote toolbar on the OPPOSITE side (or top),
 * enforcing a 48dp zero-button dead zone next to the system nav bar.
 */
object RemoteAntiMisclickLayout {

    const val NAV_DEAD_ZONE_DP = 48

    enum class SystemNavSide {
        LEFT,
        RIGHT,
        BOTTOM,
        NONE,
    }

    enum class RailDockPreference(val wireValue: String) {
        AUTO_OPPOSITE("auto_opposite"),
        LEFT("left"),
        RIGHT("right"),
        TOP("top"),
        FLOATING("floating");

        companion object {
            fun fromWire(raw: String?): RailDockPreference =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: AUTO_OPPOSITE
        }
    }

    enum class EffectiveRailDock {
        LEFT,
        RIGHT,
        TOP,
        FLOATING,
    }

    data class RailPlacementDecision(
        val dock: EffectiveRailDock,
        val systemNavSide: SystemNavSide,
        val hasNavConflict: Boolean,
    )

    data class SafeBounds(
        val minX: Float,
        val minY: Float,
        val maxX: Float,
        val maxY: Float,
    )

    fun detectSystemNavSide(
        navInsetLeftPx: Int,
        navInsetRightPx: Int,
        navInsetBottomPx: Int,
        isLandscape: Boolean,
    ): SystemNavSide {
        if (isLandscape) {
            if (navInsetRightPx > 0 && navInsetRightPx >= navInsetLeftPx) return SystemNavSide.RIGHT
            if (navInsetLeftPx > 0) return SystemNavSide.LEFT
            if (navInsetBottomPx > 0) return SystemNavSide.BOTTOM
            return SystemNavSide.NONE
        }
        return when {
            navInsetBottomPx > 0 -> SystemNavSide.BOTTOM
            navInsetRightPx > 0 -> SystemNavSide.RIGHT
            navInsetLeftPx > 0 -> SystemNavSide.LEFT
            else -> SystemNavSide.NONE
        }
    }

    fun resolveEffectiveRailDock(
        preference: RailDockPreference,
        navSide: SystemNavSide,
    ): RailPlacementDecision {
        return when (preference) {
            RailDockPreference.AUTO_OPPOSITE -> {
                val opposite = when (navSide) {
                    SystemNavSide.RIGHT -> EffectiveRailDock.LEFT
                    SystemNavSide.LEFT -> EffectiveRailDock.RIGHT
                    SystemNavSide.BOTTOM, SystemNavSide.NONE -> EffectiveRailDock.TOP
                }
                RailPlacementDecision(dock = opposite, systemNavSide = navSide, hasNavConflict = false)
            }
            RailDockPreference.LEFT -> RailPlacementDecision(
                dock = EffectiveRailDock.LEFT,
                systemNavSide = navSide,
                hasNavConflict = (navSide == SystemNavSide.LEFT),
            )
            RailDockPreference.RIGHT -> RailPlacementDecision(
                dock = EffectiveRailDock.RIGHT,
                systemNavSide = navSide,
                hasNavConflict = (navSide == SystemNavSide.RIGHT),
            )
            RailDockPreference.TOP -> RailPlacementDecision(
                dock = EffectiveRailDock.TOP,
                systemNavSide = navSide,
                hasNavConflict = false,
            )
            RailDockPreference.FLOATING -> RailPlacementDecision(
                dock = EffectiveRailDock.FLOATING,
                systemNavSide = navSide,
                hasNavConflict = false,
            )
        }
    }

    fun isInsideNavDeadZone(
        xPx: Float,
        yPx: Float,
        viewWidthPx: Float,
        viewHeightPx: Float,
        navSide: SystemNavSide,
        deadZonePx: Float,
    ): Boolean {
        if (deadZonePx <= 0f || viewWidthPx <= 0f || viewHeightPx <= 0f) return false
        return when (navSide) {
            SystemNavSide.RIGHT -> xPx >= (viewWidthPx - deadZonePx)
            SystemNavSide.LEFT -> xPx <= deadZonePx
            SystemNavSide.BOTTOM -> yPx >= (viewHeightPx - deadZonePx)
            SystemNavSide.NONE -> false
        }
    }

    /**
     * Computes safe placement bounds for floating widgets (floating rail pill / virtual mouse dock)
     * so they can never rest inside the system navigation bar dead zone.
     */
    fun computeSafeFloatingBounds(
        viewWidthPx: Float,
        viewHeightPx: Float,
        widgetWidthPx: Float,
        widgetHeightPx: Float,
        navSide: SystemNavSide,
        deadZonePx: Float,
        edgeMarginPx: Float = 8f,
    ): SafeBounds {
        val leftPad = if (navSide == SystemNavSide.LEFT) maxOf(edgeMarginPx, deadZonePx) else edgeMarginPx
        val rightPad = if (navSide == SystemNavSide.RIGHT) maxOf(edgeMarginPx, deadZonePx) else edgeMarginPx
        val bottomPad = if (navSide == SystemNavSide.BOTTOM) maxOf(edgeMarginPx, deadZonePx) else edgeMarginPx
        val minX = leftPad
        val minY = edgeMarginPx
        val maxX = maxOf(minX, viewWidthPx - widgetWidthPx - rightPad)
        val maxY = maxOf(minY, viewHeightPx - widgetHeightPx - bottomPad)
        return SafeBounds(minX = minX, minY = minY, maxX = maxX, maxY = maxY)
    }
}
