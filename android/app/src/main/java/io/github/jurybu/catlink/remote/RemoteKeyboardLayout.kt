package io.github.jurybu.catlink.remote

import org.json.JSONArray
import org.json.JSONObject

/**
 * Full PC keyboard layout, custom shortcut presets (including Win+Shift+S / PrtSc screenshots),
 * modifier one-shot/lock state machine, IME quick-bar actions, and selection copy/paste bubble specs.
 *
 * Uses standard Windows Virtual-Key (VK) codes compatible with Moonlight LiSendKeyboardEvent
 * (Moonlight expects 0x8000 | VK_CODE for keyboard events).
 */
object RemoteKeyboardLayout {

    // Moonlight modifier flags (Limelight.h)
    const val MOD_SHIFT: Byte = 0x01
    const val MOD_CTRL: Byte = 0x02
    const val MOD_ALT: Byte = 0x04
    const val MOD_META: Byte = 0x08

    // Windows Virtual-Key constants
    const val VK_BACK = 0x08
    const val VK_TAB = 0x09
    const val VK_RETURN = 0x0D
    const val VK_SHIFT = 0x10
    const val VK_CONTROL = 0x11
    const val VK_MENU = 0x12 // Alt
    const val VK_CAPITAL = 0x14
    const val VK_ESCAPE = 0x1B
    const val VK_SPACE = 0x20
    const val VK_PRIOR = 0x21 // PgUp
    const val VK_NEXT = 0x22  // PgDn
    const val VK_END = 0x23
    const val VK_HOME = 0x24
    const val VK_LEFT = 0x25
    const val VK_UP = 0x26
    const val VK_RIGHT = 0x27
    const val VK_DOWN = 0x28
    const val VK_SNAPSHOT = 0x2C // PrtSc
    const val VK_INSERT = 0x2D
    const val VK_DELETE = 0x2E
    const val VK_LWIN = 0x5B
    const val VK_LSHIFT = 0xA0
    const val VK_LCONTROL = 0xA2
    const val VK_LMENU = 0xA4
    const val VK_F1 = 0x70
    const val VK_F2 = 0x71
    const val VK_F3 = 0x72
    const val VK_F4 = 0x73
    const val VK_F5 = 0x74
    const val VK_F6 = 0x75
    const val VK_F7 = 0x76
    const val VK_F8 = 0x77
    const val VK_F9 = 0x78
    const val VK_F10 = 0x79
    const val VK_F11 = 0x7A
    const val VK_F12 = 0x7B
    const val VK_OEM_1 = 0xBA      // ;:
    const val VK_OEM_PLUS = 0xBB   // =+
    const val VK_OEM_COMMA = 0xBC  // ,<
    const val VK_OEM_MINUS = 0xBD  // -_
    const val VK_OEM_PERIOD = 0xBE // .>
    const val VK_OEM_2 = 0xBF      // /?
    const val VK_OEM_3 = 0xC0      // `~
    const val VK_OEM_4 = 0xDB      // [{
    const val VK_OEM_5 = 0xDC      // \|
    const val VK_OEM_6 = 0xDD      // ]}
    const val VK_OEM_7 = 0xDE      // '"

    fun toMoonlightKeyCode(vkCode: Int): Short = (0x8000 or (vkCode and 0xFF)).toShort()

    enum class KeyboardMode {
        COMPACT_68,
        FULL_PC,
    }

    enum class ModifierState {
        OFF,
        ONE_SHOT,
        LOCKED,
    }

    data class KeyCap(
        val label: String,
        val vkCode: Int,
        val weight: Float = 1.0f,
        val modifierBit: Byte = 0,
        val subLabel: String = "",
    )

    data class ShortcutCombo(
        val id: String,
        val title: String,
        val subtitle: String,
        val vkCodes: List<Int>,
        val modifiers: Byte = 0,
        val isCustom: Boolean = false,
    )

    enum class SelectionBubbleAction(val label: String) {
        COPY("复制"),
        PASTE("粘贴"),
        SELECT_ALL("全选"),
        CUT("剪切"),
        RIGHT_CLICK("右键"),
    }

    /**
     * Stateful one-shot & double-tap-lock modifier controller (Ctrl / Shift / Alt / Win).
     */
    class ModifierLatchController {
        private val states = mutableMapOf(
            MOD_CTRL to ModifierState.OFF,
            MOD_SHIFT to ModifierState.OFF,
            MOD_ALT to ModifierState.OFF,
            MOD_META to ModifierState.OFF,
        )

        fun stateOf(modBit: Byte): ModifierState = states[modBit] ?: ModifierState.OFF

        fun tapModifier(modBit: Byte): ModifierState {
            val next = when (stateOf(modBit)) {
                ModifierState.OFF -> ModifierState.ONE_SHOT
                ModifierState.ONE_SHOT -> ModifierState.LOCKED
                ModifierState.LOCKED -> ModifierState.OFF
            }
            states[modBit] = next
            return next
        }

        fun activeModifierMask(): Byte {
            var mask = 0
            for ((bit, st) in states) {
                if (st != ModifierState.OFF) {
                    mask = mask or bit.toInt()
                }
            }
            return mask.toByte()
        }

        /**
         * Returns the active modifier mask for a normal key press, then automatically releases
         * ONE_SHOT modifiers while keeping LOCKED modifiers active.
         */
        fun consumeForNormalKey(): Byte {
            val mask = activeModifierMask()
            for ((bit, st) in states) {
                if (st == ModifierState.ONE_SHOT) {
                    states[bit] = ModifierState.OFF
                }
            }
            return mask
        }

        fun clearAll() {
            for (k in states.keys) {
                states[k] = ModifierState.OFF
            }
        }
    }

    fun buildKeyboardRows(mode: KeyboardMode): List<List<KeyCap>> {
        val rows = mutableListOf<List<KeyCap>>()
        if (mode == KeyboardMode.FULL_PC) {
            rows += listOf(
                KeyCap("Esc", VK_ESCAPE, 1.15f),
                KeyCap("F1", VK_F1),
                KeyCap("F2", VK_F2),
                KeyCap("F3", VK_F3),
                KeyCap("F4", VK_F4),
                KeyCap("F5", VK_F5),
                KeyCap("F6", VK_F6),
                KeyCap("F7", VK_F7),
                KeyCap("F8", VK_F8),
                KeyCap("F9", VK_F9),
                KeyCap("F10", VK_F10),
                KeyCap("F11", VK_F11),
                KeyCap("F12", VK_F12),
                KeyCap("PrtSc", VK_SNAPSHOT, 1.35f, subLabel = "截图"),
                KeyCap("Del", VK_DELETE, 1.15f),
            )
            rows += listOf(
                KeyCap("`", VK_OEM_3, subLabel = "~"),
                KeyCap("1", '1'.code),
                KeyCap("2", '2'.code),
                KeyCap("3", '3'.code),
                KeyCap("4", '4'.code),
                KeyCap("5", '5'.code),
                KeyCap("6", '6'.code),
                KeyCap("7", '7'.code),
                KeyCap("8", '8'.code),
                KeyCap("9", '9'.code),
                KeyCap("0", '0'.code),
                KeyCap("-", VK_OEM_MINUS, subLabel = "_"),
                KeyCap("=", VK_OEM_PLUS, subLabel = "+"),
                KeyCap("⌫", VK_BACK, 1.45f),
                KeyCap("Home", VK_HOME, 1.15f),
            )
        } else {
            rows += listOf(
                KeyCap("Esc", VK_ESCAPE, 1.1f),
                KeyCap("`", VK_OEM_3, 0.9f, subLabel = "~"),
                KeyCap("1", '1'.code),
                KeyCap("2", '2'.code),
                KeyCap("3", '3'.code),
                KeyCap("4", '4'.code),
                KeyCap("5", '5'.code),
                KeyCap("6", '6'.code),
                KeyCap("7", '7'.code),
                KeyCap("8", '8'.code),
                KeyCap("9", '9'.code),
                KeyCap("0", '0'.code),
                KeyCap("-", VK_OEM_MINUS),
                KeyCap("=", VK_OEM_PLUS),
                KeyCap("PrtSc", VK_SNAPSHOT, 1.25f),
                KeyCap("Del", VK_DELETE, 1.05f),
            )
        }

        rows += listOf(
            KeyCap("Tab", VK_TAB, 1.35f),
            KeyCap("Q", 'Q'.code),
            KeyCap("W", 'W'.code),
            KeyCap("E", 'E'.code),
            KeyCap("R", 'R'.code),
            KeyCap("T", 'T'.code),
            KeyCap("Y", 'Y'.code),
            KeyCap("U", 'U'.code),
            KeyCap("I", 'I'.code),
            KeyCap("O", 'O'.code),
            KeyCap("P", 'P'.code),
            KeyCap("[", VK_OEM_4),
            KeyCap("]", VK_OEM_6),
            KeyCap("\\", VK_OEM_5),
            KeyCap(if (mode == KeyboardMode.FULL_PC) "End" else "⌫", if (mode == KeyboardMode.FULL_PC) VK_END else VK_BACK, 1.2f),
        )

        rows += listOf(
            KeyCap("Caps", VK_CAPITAL, 1.45f),
            KeyCap("A", 'A'.code),
            KeyCap("S", 'S'.code),
            KeyCap("D", 'D'.code),
            KeyCap("F", 'F'.code),
            KeyCap("G", 'G'.code),
            KeyCap("H", 'H'.code),
            KeyCap("J", 'J'.code),
            KeyCap("K", 'K'.code),
            KeyCap("L", 'L'.code),
            KeyCap(";", VK_OEM_1),
            KeyCap("'", VK_OEM_7),
            KeyCap("Enter", VK_RETURN, 1.8f),
            KeyCap("PgUp", VK_PRIOR, 1.15f),
        )

        rows += listOf(
            KeyCap("Shift", VK_SHIFT, 1.7f, modifierBit = MOD_SHIFT),
            KeyCap("Z", 'Z'.code),
            KeyCap("X", 'X'.code),
            KeyCap("C", 'C'.code),
            KeyCap("V", 'V'.code),
            KeyCap("B", 'B'.code),
            KeyCap("N", 'N'.code),
            KeyCap("M", 'M'.code),
            KeyCap(",", VK_OEM_COMMA),
            KeyCap(".", VK_OEM_PERIOD),
            KeyCap("/", VK_OEM_2),
            KeyCap("↑", VK_UP, 1.1f),
            KeyCap("PgDn", VK_NEXT, 1.15f),
        )

        rows += listOf(
            KeyCap("Ctrl", VK_CONTROL, 1.35f, modifierBit = MOD_CTRL),
            KeyCap("Win", VK_LWIN, 1.2f, modifierBit = MOD_META),
            KeyCap("Alt", VK_MENU, 1.25f, modifierBit = MOD_ALT),
            KeyCap("Space", VK_SPACE, 4.4f),
            KeyCap("Ins", VK_INSERT, 1.0f),
            KeyCap("←", VK_LEFT, 1.1f),
            KeyCap("↓", VK_DOWN, 1.1f),
            KeyCap("→", VK_RIGHT, 1.1f),
        )

        return rows
    }

    fun defaultShortcuts(): List<ShortcutCombo> = listOf(
        ShortcutCombo("snip", "区域截图", "Win+Shift+S", listOf('S'.code), (MOD_META.toInt() or MOD_SHIFT.toInt()).toByte()),
        ShortcutCombo("prtsc", "全屏截图", "PrtSc", listOf(VK_SNAPSHOT), 0),
        ShortcutCombo("copy", "复制", "Ctrl+C", listOf('C'.code), MOD_CTRL),
        ShortcutCombo("paste", "粘贴", "Ctrl+V", listOf('V'.code), MOD_CTRL),
        ShortcutCombo("cut", "剪切", "Ctrl+X", listOf('X'.code), MOD_CTRL),
        ShortcutCombo("select_all", "全选", "Ctrl+A", listOf('A'.code), MOD_CTRL),
        ShortcutCombo("undo", "撤销", "Ctrl+Z", listOf('Z'.code), MOD_CTRL),
        ShortcutCombo("redo", "重做", "Ctrl+Y", listOf('Y'.code), MOD_CTRL),
        ShortcutCombo("save", "保存", "Ctrl+S", listOf('S'.code), MOD_CTRL),
        ShortcutCombo("find", "查找", "Ctrl+F", listOf('F'.code), MOD_CTRL),
        ShortcutCombo("alt_tab", "切窗口", "Alt+Tab", listOf(VK_TAB), MOD_ALT),
        ShortcutCombo("win_d", "显示桌面", "Win+D", listOf('D'.code), MOD_META),
        ShortcutCombo("win_tab", "所有窗口", "Win+Tab", listOf(VK_TAB), MOD_META),
        ShortcutCombo("task_mgr", "任务管理器", "Ctrl+Shift+Esc", listOf(VK_ESCAPE), (MOD_CTRL.toInt() or MOD_SHIFT.toInt()).toByte()),
        ShortcutCombo("close_win", "关闭窗口", "Alt+F4", listOf(VK_F4), MOD_ALT),
    )

    fun imeQuickBarShortcuts(): List<ShortcutCombo> = listOf(
        ShortcutCombo("ime_paste", "粘贴", "Ctrl+V", listOf('V'.code), MOD_CTRL),
        ShortcutCombo("ime_copy", "复制", "Ctrl+C", listOf('C'.code), MOD_CTRL),
        ShortcutCombo("ime_all", "全选", "Ctrl+A", listOf('A'.code), MOD_CTRL),
        ShortcutCombo("ime_undo", "撤销", "Ctrl+Z", listOf('Z'.code), MOD_CTRL),
        ShortcutCombo("ime_snip", "截图", "Win+Shift+S", listOf('S'.code), (MOD_META.toInt() or MOD_SHIFT.toInt()).toByte()),
        ShortcutCombo("ime_newline", "换行", "Shift+Enter", listOf(VK_RETURN), MOD_SHIFT),
        ShortcutCombo("ime_enter", "Enter", "Enter", listOf(VK_RETURN), 0),
        ShortcutCombo("ime_esc", "Esc", "Esc", listOf(VK_ESCAPE), 0),
        ShortcutCombo("ime_tab", "Tab", "Tab", listOf(VK_TAB), 0),
    )

    data class ImePanelLayout(
        val collapseQuickStrip: Boolean,
        val maxInputLines: Int,
    )

    const val MAX_MULTILINE_IME_SEGMENTS = 48

    /**
     * Resolves Phone IME quick-strip visibility and multi-line draft line ceiling from the
     * remaining vertical height above the soft keyboard (in dp), preventing top tab-bar clipping
     * on compact landscape screens while allowing up to 3 visible draft lines when space permits.
     */
    fun resolveImePanelLayout(imeCompactMode: Boolean, availableHeightDp: Int): ImePanelLayout {
        if (!imeCompactMode) {
            return ImePanelLayout(collapseQuickStrip = false, maxInputLines = 3)
        }
        return when {
            availableHeightDp >= 146 -> ImePanelLayout(collapseQuickStrip = false, maxInputLines = 3)
            availableHeightDp >= 122 -> ImePanelLayout(collapseQuickStrip = false, maxInputLines = 2)
            availableHeightDp >= 92 -> ImePanelLayout(collapseQuickStrip = true, maxInputLines = 2)
            else -> ImePanelLayout(collapseQuickStrip = true, maxInputLines = 1)
        }
    }

    /**
     * Splits a multi-line Phone IME draft into ordered segments separated by normalized `\n`.
     * Preserves intentional blank lines (e.g. "a\n\nb" -> ["a", "", "b"]) and normalizes
     * CRLF/CR so Windows inputs never double-break or trigger accidental bare-Enter submission.
     * Caps segments at [MAX_MULTILINE_IME_SEGMENTS] by joining overflow lines with spaces so
     * accidental hundred-line pastes cannot stall the single-threaded input queue.
     */
    fun splitMultilineImeSegments(rawText: String): List<String> {
        if (rawText.isEmpty()) return emptyList()
        val normalized = rawText.replace("\r\n", "\n").replace('\r', '\n')
        val all = normalized.split('\n')
        if (all.size <= MAX_MULTILINE_IME_SEGMENTS) return all
        val head = all.take(MAX_MULTILINE_IME_SEGMENTS - 1)
        val tail = all.drop(MAX_MULTILINE_IME_SEGMENTS - 1).joinToString(" ")
        return head + tail
    }

    /**
     * Computes safe pacing delay (ms) between a `LiSendUtf8TextEvent` (CTRL_CHANNEL_UTF8) and a
     * follow-up key chord such as `Shift+Enter` or `Enter` (CTRL_CHANNEL_KEYBOARD).
     * Strictly exceeds moonlight-common-c's 50ms pre-UTF8 flush wait (`InputStream.c`) and scales
     * with UTF-8 byte length so cross-channel ENet traffic never reorders on 5G TCP 443 links.
     */
    fun computeUtf8FollowupDelayMs(utf8ByteLength: Int): Long {
        val safeBytes = utf8ByteLength.coerceAtLeast(0)
        return (68L + (safeBytes / 16) * 4L).coerceIn(68L, 220L)
    }

    fun serializeCustomShortcuts(combos: List<ShortcutCombo>): String {
        val arr = JSONArray()
        for (c in combos.take(32)) {
            if (c.id.isBlank() || c.title.isBlank() || c.vkCodes.isEmpty()) continue
            val vks = JSONArray()
            c.vkCodes.take(4).forEach { vks.put(it) }
            arr.put(
                JSONObject()
                    .put("id", c.id.take(48))
                    .put("title", c.title.take(24))
                    .put("subtitle", c.subtitle.take(32))
                    .put("vk_codes", vks)
                    .put("modifiers", c.modifiers.toInt() and 0xFF)
                    .put("is_custom", true)
            )
        }
        return arr.toString()
    }

    fun parseCustomShortcuts(rawJson: String?): List<ShortcutCombo> {
        if (rawJson.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(rawJson)
            val out = mutableListOf<ShortcutCombo>()
            for (i in 0 until minOf(arr.length(), 32)) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim()
                val title = obj.optString("title", "").trim()
                val vksJson = obj.optJSONArray("vk_codes") ?: continue
                val vks = mutableListOf<Int>()
                for (j in 0 until minOf(vksJson.length(), 4)) {
                    val vk = vksJson.optInt(j, 0)
                    if (vk in 1..254) vks.add(vk)
                }
                if (id.isNotEmpty() && title.isNotEmpty() && vks.isNotEmpty()) {
                    out += ShortcutCombo(
                        id = id,
                        title = title,
                        subtitle = obj.optString("subtitle", title).trim().ifEmpty { title },
                        vkCodes = vks,
                        modifiers = (obj.optInt("modifiers", 0) and 0x0F).toByte(),
                        isCustom = true,
                    )
                }
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }
}
