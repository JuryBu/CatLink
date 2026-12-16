package io.github.jurybu.catlink.remote

import android.content.Context
import org.json.JSONObject

/**
 * Persistent gesture and auto-keyboard preferences for remote desktop sessions.
 *
 * Stored in SharedPreferences("catlink_remote_gesture_prefs") whenever adjusted inside the
 * remote quality drawer or synced from the Web UI via CatLinkJsBridge. Tracks `updated_at_ms`
 * so drawer changes are never rolled back by stale LaunchSpec payloads on subsequent launches.
 */
class RemoteGesturePrefs(context: Context) {

    data class GestureSettings(
        val touchMode: RemoteSessionConfig.TouchControlMode = RemoteSessionConfig.TouchControlMode.DIRECT,
        val singleFingerDragMode: RemoteSessionConfig.SingleFingerDragMode =
            RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN,
        val doubleTapDragMode: RemoteSessionConfig.DoubleTapDragMode =
            RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG,
        val autoKeyboardOnInput: Boolean = true,
        val longPressDragEnabled: Boolean = true,
        val virtualMouseSize: RemoteSessionConfig.VirtualMouseSize =
            RemoteSessionConfig.VirtualMouseSize.STANDARD,
        val idleAutoDisconnectMin: Int = RemoteIdleGuard.DEFAULT_IDLE_TIMEOUT_MIN,
        val updatedAtMs: Long = 0L,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put(KEY_TOUCH_MODE, touchMode.wireValue)
            .put(KEY_SINGLE_FINGER_DRAG_MODE, singleFingerDragMode.wireValue)
            .put(KEY_DOUBLE_TAP_DRAG_MODE, doubleTapDragMode.wireValue)
            .put(KEY_AUTO_KEYBOARD_ON_INPUT, autoKeyboardOnInput)
            .put(KEY_LONG_PRESS_DRAG_ENABLED, longPressDragEnabled)
            .put(KEY_VIRTUAL_MOUSE_SIZE, virtualMouseSize.wireValue)
            .put(KEY_IDLE_AUTO_DISCONNECT_MIN, RemoteIdleGuard.normalizeIdleTimeoutMin(idleAutoDisconnectMin))
            .put(KEY_UPDATED_AT_MS, updatedAtMs)
    }

    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): GestureSettings {
        return GestureSettings(
            touchMode = RemoteSessionConfig.TouchControlMode.fromWire(
                prefs.getString(KEY_TOUCH_MODE, RemoteSessionConfig.TouchControlMode.DIRECT.wireValue)
            ),
            singleFingerDragMode = RemoteSessionConfig.SingleFingerDragMode.fromWire(
                prefs.getString(
                    KEY_SINGLE_FINGER_DRAG_MODE,
                    RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN.wireValue,
                )
            ),
            doubleTapDragMode = RemoteSessionConfig.DoubleTapDragMode.fromWire(
                prefs.getString(
                    KEY_DOUBLE_TAP_DRAG_MODE,
                    RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG.wireValue,
                )
            ),
            autoKeyboardOnInput = prefs.getBoolean(KEY_AUTO_KEYBOARD_ON_INPUT, true),
            longPressDragEnabled = prefs.getBoolean(KEY_LONG_PRESS_DRAG_ENABLED, true),
            virtualMouseSize = RemoteSessionConfig.VirtualMouseSize.fromWire(
                prefs.getString(
                    KEY_VIRTUAL_MOUSE_SIZE,
                    RemoteSessionConfig.VirtualMouseSize.STANDARD.wireValue,
                )
            ),
            idleAutoDisconnectMin = RemoteIdleGuard.normalizeIdleTimeoutMin(
                prefs.getInt(KEY_IDLE_AUTO_DISCONNECT_MIN, RemoteIdleGuard.DEFAULT_IDLE_TIMEOUT_MIN)
            ),
            updatedAtMs = prefs.getLong(KEY_UPDATED_AT_MS, 0L).coerceAtLeast(0L),
        )
    }

    fun save(
        settings: GestureSettings,
        updatedAtMs: Long = System.currentTimeMillis(),
    ): GestureSettings {
        val effectiveTs = updatedAtMs.coerceAtLeast(0L)
        val normalizedIdleMin = RemoteIdleGuard.normalizeIdleTimeoutMin(settings.idleAutoDisconnectMin)
        prefs.edit()
            .putString(KEY_TOUCH_MODE, settings.touchMode.wireValue)
            .putString(KEY_SINGLE_FINGER_DRAG_MODE, settings.singleFingerDragMode.wireValue)
            .putString(KEY_DOUBLE_TAP_DRAG_MODE, settings.doubleTapDragMode.wireValue)
            .putBoolean(KEY_AUTO_KEYBOARD_ON_INPUT, settings.autoKeyboardOnInput)
            .putBoolean(KEY_LONG_PRESS_DRAG_ENABLED, settings.longPressDragEnabled)
            .putString(KEY_VIRTUAL_MOUSE_SIZE, settings.virtualMouseSize.wireValue)
            .putInt(KEY_IDLE_AUTO_DISCONNECT_MIN, normalizedIdleMin)
            .putLong(KEY_UPDATED_AT_MS, effectiveTs)
            .apply()
        return settings.copy(
            idleAutoDisconnectMin = normalizedIdleMin,
            updatedAtMs = effectiveTs,
        )
    }

    fun saveFromSpec(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        updatedAtMs: Long = System.currentTimeMillis(),
    ): GestureSettings {
        return save(
            GestureSettings(
                touchMode = spec.touchMode,
                singleFingerDragMode = spec.singleFingerDragMode,
                doubleTapDragMode = spec.doubleTapDragMode,
                autoKeyboardOnInput = spec.autoKeyboardOnInput,
                longPressDragEnabled = spec.longPressDragEnabled,
                virtualMouseSize = spec.virtualMouseSize,
                idleAutoDisconnectMin = RemoteIdleGuard.normalizeIdleTimeoutMin(spec.idleAutoDisconnectMin),
                updatedAtMs = updatedAtMs,
            ),
            updatedAtMs = updatedAtMs,
        )
    }

    fun saveFromJson(
        rawJson: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        val updated = parseGesturePrefsPatch(rawJson, load(), nowMs) ?: return false
        save(updated, updatedAtMs = updated.updatedAtMs)
        return true
    }

    fun resolveAndPersistForLaunch(
        rawSpecJson: String,
        parsedSpec: RemoteSessionConfig.SessionLaunchSpec,
    ): RemoteSessionConfig.SessionLaunchSpec {
        val stored = load()
        val merged = resolveLaunchGestureSettings(rawSpecJson, stored)
        if (merged != stored) {
            save(merged, updatedAtMs = merged.updatedAtMs)
        }
        return applyToSpec(parsedSpec, merged)
    }

    companion object {
        const val PREFS_NAME = "catlink_remote_gesture_prefs"

        private const val KEY_TOUCH_MODE = "touch_mode"
        private const val KEY_SINGLE_FINGER_DRAG_MODE = "single_finger_drag_mode"
        private const val KEY_DOUBLE_TAP_DRAG_MODE = "double_tap_drag_mode"
        private const val KEY_AUTO_KEYBOARD_ON_INPUT = "auto_keyboard_on_input"
        private const val KEY_LONG_PRESS_DRAG_ENABLED = "long_press_drag_enabled"
        private const val KEY_VIRTUAL_MOUSE_SIZE = "virtual_mouse_size"
        private const val KEY_IDLE_AUTO_DISCONNECT_MIN = "idle_auto_disconnect_min"
        private const val KEY_UPDATED_AT_MS = "updated_at_ms"
        private const val KEY_SPEC_GESTURE_UPDATED_AT_MS = "gesture_prefs_updated_at_ms"

        fun load(context: Context): GestureSettings = RemoteGesturePrefs(context).load()

        fun saveFromJson(context: Context, rawJson: String): Boolean =
            RemoteGesturePrefs(context).saveFromJson(rawJson)

        /**
         * Parses a JSON patch submitted by the Web UI (`saveNativeRemoteGesturePrefs`) onto [base].
         * Returns null if [rawJson] is malformed or contains no recognized gesture preference key.
         */
        fun parseGesturePrefsPatch(
            rawJson: String,
            base: GestureSettings,
            nowMs: Long = System.currentTimeMillis(),
        ): GestureSettings? {
            if (rawJson.isBlank()) return null
            val obj = try {
                JSONObject(rawJson)
            } catch (_: Exception) {
                return null
            }

            var hasAnyField = false

            val touchMode = if (obj.has(KEY_TOUCH_MODE) && !obj.isNull(KEY_TOUCH_MODE)) {
                val raw = obj.optString(KEY_TOUCH_MODE, "").trim()
                if (raw.isNotEmpty()) {
                    hasAnyField = true
                    RemoteSessionConfig.TouchControlMode.fromWire(raw)
                } else {
                    base.touchMode
                }
            } else {
                base.touchMode
            }

            val singleFingerDragMode =
                if (obj.has(KEY_SINGLE_FINGER_DRAG_MODE) && !obj.isNull(KEY_SINGLE_FINGER_DRAG_MODE)) {
                    val raw = obj.optString(KEY_SINGLE_FINGER_DRAG_MODE, "").trim()
                    if (raw.isNotEmpty()) {
                        hasAnyField = true
                        RemoteSessionConfig.SingleFingerDragMode.fromWire(raw)
                    } else {
                        base.singleFingerDragMode
                    }
                } else {
                    base.singleFingerDragMode
                }

            val doubleTapDragMode =
                if (obj.has(KEY_DOUBLE_TAP_DRAG_MODE) && !obj.isNull(KEY_DOUBLE_TAP_DRAG_MODE)) {
                    val raw = obj.optString(KEY_DOUBLE_TAP_DRAG_MODE, "").trim()
                    if (raw.isNotEmpty()) {
                        hasAnyField = true
                        RemoteSessionConfig.DoubleTapDragMode.fromWire(raw)
                    } else {
                        base.doubleTapDragMode
                    }
                } else {
                    base.doubleTapDragMode
                }

            val autoKeyboardOnInput =
                if (obj.has(KEY_AUTO_KEYBOARD_ON_INPUT) && !obj.isNull(KEY_AUTO_KEYBOARD_ON_INPUT)) {
                    hasAnyField = true
                    obj.optBoolean(KEY_AUTO_KEYBOARD_ON_INPUT, base.autoKeyboardOnInput)
                } else {
                    base.autoKeyboardOnInput
                }

            val longPressDragEnabled =
                if (obj.has(KEY_LONG_PRESS_DRAG_ENABLED) && !obj.isNull(KEY_LONG_PRESS_DRAG_ENABLED)) {
                    hasAnyField = true
                    obj.optBoolean(KEY_LONG_PRESS_DRAG_ENABLED, base.longPressDragEnabled)
                } else {
                    base.longPressDragEnabled
                }

            val virtualMouseSize =
                if (obj.has(KEY_VIRTUAL_MOUSE_SIZE) && !obj.isNull(KEY_VIRTUAL_MOUSE_SIZE)) {
                    val raw = obj.optString(KEY_VIRTUAL_MOUSE_SIZE, "").trim()
                    if (raw.isNotEmpty()) {
                        hasAnyField = true
                        RemoteSessionConfig.VirtualMouseSize.fromWire(raw)
                    } else {
                        base.virtualMouseSize
                    }
                } else {
                    base.virtualMouseSize
                }

            val parsedIdleMin = extractOptionalInt(obj, KEY_IDLE_AUTO_DISCONNECT_MIN)
            val idleAutoDisconnectMin = if (parsedIdleMin != null) {
                hasAnyField = true
                RemoteIdleGuard.normalizeIdleTimeoutMin(parsedIdleMin)
            } else {
                RemoteIdleGuard.normalizeIdleTimeoutMin(base.idleAutoDisconnectMin)
            }

            if (!hasAnyField) return null

            val explicitTs = extractPositiveTimestamp(obj)
            val effectiveTs = if (explicitTs > 0L) explicitTs else nowMs.coerceAtLeast(1L)

            return GestureSettings(
                touchMode = touchMode,
                singleFingerDragMode = singleFingerDragMode,
                doubleTapDragMode = doubleTapDragMode,
                autoKeyboardOnInput = autoKeyboardOnInput,
                longPressDragEnabled = longPressDragEnabled,
                virtualMouseSize = virtualMouseSize,
                idleAutoDisconnectMin = idleAutoDisconnectMin,
                updatedAtMs = effectiveTs,
            )
        }

        /**
         * Pure merge helper with timestamp protection:
         * - When [stored] already has a persisted timestamp (`stored.updatedAtMs > 0L`), only a
         *   LaunchSpec carrying a strictly newer timestamp (`incomingTs > stored.updatedAtMs`)
         *   may override persisted drawer/bridge preferences. Stale or un-timestamped LaunchSpec
         *   payloads never roll back drawer edits.
         * - When [stored] has no persisted timestamp (`stored.updatedAtMs == 0L`), fields explicitly
         *   present in the LaunchSpec JSON take precedence while missing/null fields inherit [stored].
         */
        fun resolveLaunchGestureSettings(
            rawSpecJson: String,
            stored: GestureSettings,
        ): GestureSettings {
            val obj = try {
                if (rawSpecJson.isBlank()) null else JSONObject(rawSpecJson)
            } catch (_: Exception) {
                null
            } ?: return stored

            val incomingTs = extractPositiveTimestamp(obj)
            if (stored.updatedAtMs > 0L && incomingTs <= stored.updatedAtMs) {
                return stored
            }

            val touchMode = if (obj.has(KEY_TOUCH_MODE) && !obj.isNull(KEY_TOUCH_MODE)) {
                val raw = obj.optString(KEY_TOUCH_MODE, "").trim()
                if (raw.isNotEmpty()) RemoteSessionConfig.TouchControlMode.fromWire(raw) else stored.touchMode
            } else {
                stored.touchMode
            }

            val singleFingerDragMode =
                if (obj.has(KEY_SINGLE_FINGER_DRAG_MODE) && !obj.isNull(KEY_SINGLE_FINGER_DRAG_MODE)) {
                    val raw = obj.optString(KEY_SINGLE_FINGER_DRAG_MODE, "").trim()
                    if (raw.isNotEmpty()) {
                        RemoteSessionConfig.SingleFingerDragMode.fromWire(raw)
                    } else {
                        stored.singleFingerDragMode
                    }
                } else {
                    stored.singleFingerDragMode
                }

            val doubleTapDragMode =
                if (obj.has(KEY_DOUBLE_TAP_DRAG_MODE) && !obj.isNull(KEY_DOUBLE_TAP_DRAG_MODE)) {
                    val raw = obj.optString(KEY_DOUBLE_TAP_DRAG_MODE, "").trim()
                    if (raw.isNotEmpty()) {
                        RemoteSessionConfig.DoubleTapDragMode.fromWire(raw)
                    } else {
                        stored.doubleTapDragMode
                    }
                } else {
                    stored.doubleTapDragMode
                }

            val autoKeyboardOnInput =
                if (obj.has(KEY_AUTO_KEYBOARD_ON_INPUT) && !obj.isNull(KEY_AUTO_KEYBOARD_ON_INPUT)) {
                    obj.optBoolean(KEY_AUTO_KEYBOARD_ON_INPUT, stored.autoKeyboardOnInput)
                } else {
                    stored.autoKeyboardOnInput
                }

            val longPressDragEnabled =
                if (obj.has(KEY_LONG_PRESS_DRAG_ENABLED) && !obj.isNull(KEY_LONG_PRESS_DRAG_ENABLED)) {
                    obj.optBoolean(KEY_LONG_PRESS_DRAG_ENABLED, stored.longPressDragEnabled)
                } else {
                    stored.longPressDragEnabled
                }

            val virtualMouseSize =
                if (obj.has(KEY_VIRTUAL_MOUSE_SIZE) && !obj.isNull(KEY_VIRTUAL_MOUSE_SIZE)) {
                    val raw = obj.optString(KEY_VIRTUAL_MOUSE_SIZE, "").trim()
                    if (raw.isNotEmpty()) {
                        RemoteSessionConfig.VirtualMouseSize.fromWire(raw)
                    } else {
                        stored.virtualMouseSize
                    }
                } else {
                    stored.virtualMouseSize
                }

            val parsedIdleMin = extractOptionalInt(obj, KEY_IDLE_AUTO_DISCONNECT_MIN)
            val idleAutoDisconnectMin = if (parsedIdleMin != null) {
                RemoteIdleGuard.normalizeIdleTimeoutMin(parsedIdleMin)
            } else {
                RemoteIdleGuard.normalizeIdleTimeoutMin(stored.idleAutoDisconnectMin)
            }

            return GestureSettings(
                touchMode = touchMode,
                singleFingerDragMode = singleFingerDragMode,
                doubleTapDragMode = doubleTapDragMode,
                autoKeyboardOnInput = autoKeyboardOnInput,
                longPressDragEnabled = longPressDragEnabled,
                virtualMouseSize = virtualMouseSize,
                idleAutoDisconnectMin = idleAutoDisconnectMin,
                updatedAtMs = if (incomingTs > 0L) incomingTs else stored.updatedAtMs,
            )
        }

        private fun extractOptionalInt(obj: JSONObject, key: String): Int? {
            if (!obj.has(key) || obj.isNull(key)) return null
            return when (val raw = obj.opt(key)) {
                is Number -> raw.toInt()
                is String -> raw.trim().toIntOrNull()
                else -> null
            }
        }

        private fun extractPositiveTimestamp(obj: JSONObject): Long {
            val fromSpec = if (obj.has(KEY_SPEC_GESTURE_UPDATED_AT_MS) && !obj.isNull(KEY_SPEC_GESTURE_UPDATED_AT_MS)) {
                obj.optLong(KEY_SPEC_GESTURE_UPDATED_AT_MS, 0L)
            } else {
                0L
            }
            if (fromSpec > 0L) return fromSpec
            val fromCommon = if (obj.has(KEY_UPDATED_AT_MS) && !obj.isNull(KEY_UPDATED_AT_MS)) {
                obj.optLong(KEY_UPDATED_AT_MS, 0L)
            } else {
                0L
            }
            return if (fromCommon > 0L) fromCommon else 0L
        }

        fun applyToSpec(
            spec: RemoteSessionConfig.SessionLaunchSpec,
            settings: GestureSettings,
        ): RemoteSessionConfig.SessionLaunchSpec = spec.copy(
            touchMode = settings.touchMode,
            singleFingerDragMode = settings.singleFingerDragMode,
            doubleTapDragMode = settings.doubleTapDragMode,
            autoKeyboardOnInput = settings.autoKeyboardOnInput,
            longPressDragEnabled = settings.longPressDragEnabled,
            virtualMouseSize = settings.virtualMouseSize,
            idleAutoDisconnectMin = RemoteIdleGuard.normalizeIdleTimeoutMin(settings.idleAutoDisconnectMin),
        )
    }
}
