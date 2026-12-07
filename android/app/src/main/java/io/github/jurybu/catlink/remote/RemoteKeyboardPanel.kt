package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.CheckBox
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt

/**
 * Three-tab bottom keyboard & shortcut panel:
 * 1. Phone IME tab (supports native Chinese/voice IME + persistent quick action bar)
 * 2. Shortcuts tab (includes Win+Shift+S / PrtSc screenshots + user-defined custom combos)
 * 3. Full PC Keyboard tab (Compact 68-key & Full PC with Esc/F1-F12/PrtSc/Tab/Del/Arrows + real
 *    LOCKED modifier KEY_DOWN/KEY_UP dispatch + automatic 3-button nav-bar safe padding)
 */
@SuppressLint("ViewConstructor")
class RemoteKeyboardPanel(
    context: Context,
    private val listener: Listener,
) : LinearLayout(context) {

    interface Listener {
        fun onSendKey(vkCode: Int, modifiers: Byte)
        fun onModifierHoldChanged(modBit: Byte, down: Boolean, activeMask: Byte)
        fun onSendShortcut(combo: RemoteKeyboardLayout.ShortcutCombo)
        fun onSendUtf8Text(text: String)
        fun onPastePhoneClipboard()
        fun onImeDraftActivity()
        fun onDismissPanel()
    }

    enum class TabMode {
        PHONE_IME,
        SHORTCUTS,
        FULL_PC_KEYBOARD,
    }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    private val prefs = context.applicationContext.getSharedPreferences("catlink_remote_kb_prefs", Context.MODE_PRIVATE)
    private val modifierLatch = RemoteKeyboardLayout.ModifierLatchController()
    private val modifierButtons = mutableMapOf<Byte, TextView>()
    private val heldLockedModifiers = mutableSetOf<Byte>()

    private var activeTab: TabMode = TabMode.FULL_PC_KEYBOARD
    private var pcMode: RemoteKeyboardLayout.KeyboardMode = RemoteKeyboardLayout.KeyboardMode.COMPACT_68
    private var customShortcuts: MutableList<RemoteKeyboardLayout.ShortcutCombo> =
        RemoteKeyboardLayout.parseCustomShortcuts(prefs.getString(KEY_CUSTOM_SHORTCUTS, "")).toMutableList()

    private val tabBar: LinearLayout
    private val tabImeBtn: TextView
    private val tabShortcutBtn: TextView
    private val tabPcBtn: TextView
    private val pcModeToggleBtn: TextView

    private val imeContainer: LinearLayout
    private val quickStripScroll: HorizontalScrollView
    private val quickStrip: LinearLayout
    private val imeInputField: EditText
    private val shortcutsContainer: ScrollView
    private val shortcutsGridHost: LinearLayout
    private val pcKeyboardContainer: LinearLayout

    private var suppressWatcher = false
    private var lastNavSide: RemoteAntiMisclickLayout.SystemNavSide = RemoteAntiMisclickLayout.SystemNavSide.NONE
    private var lastDeadZonePx: Int = 0
    private var lastBottomInsetPx: Int = 0
    private var imeCompactMode: Boolean = false
    private var availableHeightForImePx: Int = Int.MAX_VALUE

    init {
        orientation = VERTICAL
        background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadii = floatArrayOf(dp(20f), dp(20f), dp(20f), dp(20f), 0f, 0f, 0f, 0f)
            setColor(Color.parseColor("#EB111827"))
            setStroke(dpInt(1f), Color.parseColor("#4494A3B8"))
        }
        elevation = dp(12f)
        setPadding(dpInt(10f), dpInt(6f), dpInt(10f), dpInt(8f))
        isClickable = true
        isFocusable = true

        // Top tab bar
        tabBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dpInt(6f))
        }
        tabImeBtn = createTabChip("手机输入法") { selectTab(TabMode.PHONE_IME) }
        tabShortcutBtn = createTabChip("快捷组合") { selectTab(TabMode.SHORTCUTS) }
        tabPcBtn = createTabChip("完整电脑键盘") { selectTab(TabMode.FULL_PC_KEYBOARD) }

        val winTapBtn = createActionChip("开始(Win)", Color.parseColor("#33475569"), Color.parseColor("#E2E8F0")) {
            listener.onSendKey(RemoteKeyboardLayout.VK_LWIN, 0)
        }

        pcModeToggleBtn = TextView(context).apply {
            text = "紧凑68键"
            textSize = 11f
            gravity = Gravity.CENTER
            includeFontPadding = false
            setTextColor(Color.parseColor("#38BDF8"))
            setPadding(dpInt(8f), dpInt(4f), dpInt(8f), dpInt(4f))
            background = pillBg(Color.parseColor("#3338BDF8"), 10f)
            setOnClickListener {
                pcMode = if (pcMode == RemoteKeyboardLayout.KeyboardMode.FULL_PC) {
                    RemoteKeyboardLayout.KeyboardMode.COMPACT_68
                } else {
                    RemoteKeyboardLayout.KeyboardMode.FULL_PC
                }
                text = if (pcMode == RemoteKeyboardLayout.KeyboardMode.FULL_PC) "全键盘" else "紧凑68键"
                rebuildPcKeyboardRows()
            }
        }

        val closeBtn = TextView(context).apply {
            text = "收起 ▾"
            textSize = 11.5f
            gravity = Gravity.CENTER
            includeFontPadding = false
            setTextColor(Color.parseColor("#CBD5E1"))
            setPadding(dpInt(10f), dpInt(4f), dpInt(10f), dpInt(4f))
            background = pillBg(Color.parseColor("#33475569"), 12f)
            setOnClickListener {
                releaseModifiersAndHideIme()
                listener.onDismissPanel()
            }
        }

        tabBar.addView(tabImeBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        tabBar.addView(tabShortcutBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        tabBar.addView(tabPcBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        tabBar.addView(View(context), LayoutParams(0, 1, 1f))
        tabBar.addView(winTapBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        tabBar.addView(pcModeToggleBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        tabBar.addView(closeBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
        addView(tabBar, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        // Tab 1: Phone IME + persistent quick bar
        imeContainer = LinearLayout(context).apply {
            orientation = VERTICAL
            visibility = GONE
        }
        quickStripScroll = HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
        }
        quickStrip = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dpInt(3f))
        }
        val pasteClipChip = createActionChip("一键直贴手机剪贴板", Color.parseColor("#3322C55E"), Color.parseColor("#86EFAC")) {
            listener.onPastePhoneClipboard()
        }
        quickStrip.addView(pasteClipChip, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(6f) })
        for (sc in RemoteKeyboardLayout.imeQuickBarShortcuts()) {
            val chip = createActionChip(sc.title, Color.parseColor("#44334155"), Color.WHITE) {
                listener.onSendShortcut(sc)
            }
            quickStrip.addView(chip, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(5f) })
        }
        quickStripScroll.addView(quickStrip)
        imeContainer.addView(quickStripScroll, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        val imeRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        imeInputField = EditText(context).apply {
            hint = "输入或语音直传电脑..."
            setHintTextColor(Color.parseColor("#94A3B8"))
            setTextColor(Color.WHITE)
            textSize = 12.5f
            gravity = Gravity.CENTER_VERTICAL
            includeFontPadding = false
            isSingleLine = true
            minHeight = dpInt(34f)
            imeOptions = EditorInfo.IME_ACTION_SEND or
                EditorInfo.IME_FLAG_NO_EXTRACT_UI or
                EditorInfo.IME_FLAG_NO_FULLSCREEN
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            background = pillBg(Color.parseColor("#331E293B"), 12f)
            setPadding(dpInt(10f), dpInt(4f), dpInt(10f), dpInt(4f))
            setOnEditorActionListener { _, actionId, ev ->
                if (actionId == EditorInfo.IME_ACTION_SEND ||
                    actionId == EditorInfo.IME_ACTION_DONE ||
                    (ev != null && ev.keyCode == KeyEvent.KEYCODE_ENTER && ev.action == KeyEvent.ACTION_DOWN)
                ) {
                    flushImeInput(sendEnter = true)
                    true
                } else {
                    false
                }
            }
            setOnKeyListener { _, keyCode, ev ->
                if (keyCode == KeyEvent.KEYCODE_DEL && ev.action == KeyEvent.ACTION_DOWN && text.isNullOrEmpty()) {
                    listener.onSendKey(RemoteKeyboardLayout.VK_BACK, 0)
                    true
                } else {
                    false
                }
            }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (suppressWatcher || s == null) return
                    listener.onImeDraftActivity()
                    if (s.toString().endsWith("\n")) {
                        flushImeInput(sendEnter = true)
                    }
                }
            })
        }
        val sendTextBtn = createActionChip("发送文本", Color.parseColor("#DD0EA5E9"), Color.WHITE) {
            flushImeInput(sendEnter = false)
        }
        val backspaceBtn = createActionChip("⌫ 退格", Color.parseColor("#44475569"), Color.WHITE) {
            listener.onSendKey(RemoteKeyboardLayout.VK_BACK, 0)
        }
        imeRow.addView(imeInputField, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpInt(6f) })
        imeRow.addView(sendTextBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginEnd = dpInt(5f) })
        imeRow.addView(backspaceBtn, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
        imeContainer.addView(imeRow, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        addView(imeContainer, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        // Tab 2: Shortcuts grid
        shortcutsGridHost = LinearLayout(context).apply { orientation = VERTICAL }
        shortcutsContainer = ScrollView(context).apply {
            visibility = GONE
            addView(shortcutsGridHost, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        }
        addView(shortcutsContainer, LayoutParams(LayoutParams.MATCH_PARENT, dpInt(172f)))

        // Tab 3: Full PC Keyboard rows
        pcKeyboardContainer = LinearLayout(context).apply { orientation = VERTICAL }
        addView(pcKeyboardContainer, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))

        rebuildShortcutsGrid()
        rebuildPcKeyboardRows()
        selectTab(TabMode.FULL_PC_KEYBOARD)
    }

    /**
     * Ensures keyboard edge keys never overlap Android's 3-button navigation bar dead zone.
     */
    fun updateSafeInsets(
        navSide: RemoteAntiMisclickLayout.SystemNavSide,
        deadZonePx: Int,
        bottomInsetPx: Int,
    ) {
        lastNavSide = navSide
        lastDeadZonePx = deadZonePx
        lastBottomInsetPx = bottomInsetPx
        applyPanelPaddingAndSpacing()
    }

    /**
     * Tightens top/bottom panel padding while the landscape soft IME is visible so the
     * Phone IME input field always keeps ample vertical room and never clips hint/input text.
     */
    fun setImeCompactMode(compact: Boolean) {
        if (imeCompactMode == compact) return
        imeCompactMode = compact
        applyPanelPaddingAndSpacing()
    }

    /**
     * Auto-collapses the quick action strip when a tall landscape soft IME leaves less than 104dp
     * above the keyboard, keeping only the thin tab bar + input row (~64dp) so [imeInputField]
     * is never clipped. Restores the strip immediately when the IME closes or height is sufficient.
     */
    fun updateAvailableHeightForIme(availableHeightPx: Int) {
        val normalized = availableHeightPx.coerceAtLeast(0)
        if (availableHeightForImePx == normalized) return
        availableHeightForImePx = normalized
        applyPanelPaddingAndSpacing()
    }

    private fun applyPanelPaddingAndSpacing() {
        val basePad = dpInt(10f)
        val leftPad = if (lastNavSide == RemoteAntiMisclickLayout.SystemNavSide.LEFT) maxOf(basePad, lastDeadZonePx) else basePad
        val rightPad = if (lastNavSide == RemoteAntiMisclickLayout.SystemNavSide.RIGHT) maxOf(basePad, lastDeadZonePx) else basePad
        val topPad = if (imeCompactMode) dpInt(4f) else dpInt(6f)
        val baseBottomPad = if (imeCompactMode) dpInt(4f) else dpInt(8f)
        val bottomPad = maxOf(baseBottomPad, lastBottomInsetPx)
        setPadding(leftPad, topPad, rightPad, bottomPad)

        val tabBarBottom = when {
            activeTab == TabMode.PHONE_IME && imeCompactMode -> dpInt(3f)
            activeTab == TabMode.PHONE_IME -> dpInt(4f)
            else -> dpInt(6f)
        }
        tabBar.setPadding(0, 0, 0, tabBarBottom)
        quickStrip.setPadding(0, 0, 0, dpInt(3f))
        val collapseQuickStrip = imeCompactMode &&
            activeTab == TabMode.PHONE_IME &&
            availableHeightForImePx < dpInt(104f)
        quickStripScroll.visibility = if (collapseQuickStrip) GONE else VISIBLE
    }

    fun openTab(tab: TabMode) {
        selectTab(tab)
    }

    /**
     * Switches directly to the Phone IME tab, focuses the input field, and raises the system soft keyboard.
     * Used when auto-keyboard detects an editable Windows input area.
     */
    fun openPhoneImeDirectly() {
        selectTab(TabMode.PHONE_IME)
    }

    /**
     * Returns true if the Phone IME draft box currently holds unsent text typed by the user.
     */
    fun hasUnsentImeText(): Boolean =
        !imeInputField.text?.toString()?.trim().isNullOrEmpty()

    fun releaseModifiersAndHideIme() {
        for (bit in heldLockedModifiers.toList()) {
            heldLockedModifiers.remove(bit)
            listener.onModifierHoldChanged(bit, down = false, activeMask = 0)
        }
        modifierLatch.clearAll()
        refreshModifierVisuals()
        hideSoftIme()
    }

    private fun selectTab(tab: TabMode) {
        activeTab = tab
        updateTabVisual(tabImeBtn, tab == TabMode.PHONE_IME)
        updateTabVisual(tabShortcutBtn, tab == TabMode.SHORTCUTS)
        updateTabVisual(tabPcBtn, tab == TabMode.FULL_PC_KEYBOARD)

        pcModeToggleBtn.visibility = if (tab == TabMode.FULL_PC_KEYBOARD) VISIBLE else GONE
        imeContainer.visibility = if (tab == TabMode.PHONE_IME) VISIBLE else GONE
        shortcutsContainer.visibility = if (tab == TabMode.SHORTCUTS) VISIBLE else GONE
        pcKeyboardContainer.visibility = if (tab == TabMode.FULL_PC_KEYBOARD) VISIBLE else GONE
        applyPanelPaddingAndSpacing()

        if (tab == TabMode.PHONE_IME) {
            imeInputField.isFocusable = true
            imeInputField.isFocusableInTouchMode = true
            imeInputField.requestFocus()
            postDelayed({
                if (visibility == VISIBLE && activeTab == TabMode.PHONE_IME) {
                    imeInputField.requestFocus()
                    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                    imm?.showSoftInput(imeInputField, InputMethodManager.SHOW_IMPLICIT)
                }
            }, 80L)
        } else {
            hideSoftIme()
        }
    }

    private fun hideSoftIme() {
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(imeInputField.windowToken, 0)
    }

    private fun flushImeInput(sendEnter: Boolean) {
        val text = imeInputField.text?.toString()?.replace("\n", "").orEmpty()
        if (text.isNotEmpty()) {
            listener.onSendUtf8Text(text)
            suppressWatcher = true
            imeInputField.setText("")
            suppressWatcher = false
        }
        if (sendEnter) {
            listener.onSendKey(RemoteKeyboardLayout.VK_RETURN, 0)
        }
    }

    private fun rebuildShortcutsGrid() {
        shortcutsGridHost.removeAllViews()
        val all = RemoteKeyboardLayout.defaultShortcuts() + customShortcuts
        val cols = 4
        var idx = 0
        while (idx < all.size) {
            val row = LinearLayout(context).apply {
                orientation = HORIZONTAL
                setPadding(0, 0, 0, dpInt(6f))
            }
            for (c in 0 until cols) {
                if (idx < all.size) {
                    val item = all[idx++]
                    val card = LinearLayout(context).apply {
                        orientation = VERTICAL
                        gravity = Gravity.CENTER
                        background = pillBg(
                            if (item.isCustom) Color.parseColor("#441D4ED8") else Color.parseColor("#44334155"),
                            12f
                        )
                        setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
                        setOnClickListener { listener.onSendShortcut(item) }
                        if (item.isCustom) {
                            setOnLongClickListener {
                                confirmDeleteCustomShortcut(item)
                                true
                            }
                        }
                    }
                    card.addView(TextView(context).apply {
                        text = item.title
                        textSize = 12f
                        setTextColor(Color.WHITE)
                        gravity = Gravity.CENTER
                        maxLines = 1
                    })
                    card.addView(TextView(context).apply {
                        text = item.subtitle
                        textSize = 10f
                        setTextColor(Color.parseColor("#94A3B8"))
                        gravity = Gravity.CENTER
                        maxLines = 1
                    })
                    row.addView(card, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply {
                        if (c < cols - 1) marginEnd = dpInt(6f)
                    })
                } else {
                    row.addView(View(context), LayoutParams(0, 1, 1f).apply {
                        if (c < cols - 1) marginEnd = dpInt(6f)
                    })
                }
            }
            shortcutsGridHost.addView(row, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        }

        val addBtn = TextView(context).apply {
            text = "＋ 添加自定义快捷键（长按自定义项可删除）"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#38BDF8"))
            background = pillBg(Color.parseColor("#2638BDF8"), 12f)
            setPadding(dpInt(10f), dpInt(8f), dpInt(10f), dpInt(8f))
            setOnClickListener { openAddCustomShortcutDialog() }
        }
        shortcutsGridHost.addView(addBtn, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
    }

    private fun confirmDeleteCustomShortcut(item: RemoteKeyboardLayout.ShortcutCombo) {
        AlertDialog.Builder(context)
            .setTitle("删除自定义快捷键")
            .setMessage("确认移除「${item.title} (${item.subtitle})」？")
            .setPositiveButton("删除") { _, _ ->
                customShortcuts.removeAll { it.id == item.id }
                saveCustomShortcuts()
                rebuildShortcutsGrid()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun openAddCustomShortcutDialog() {
        val box = LinearLayout(context).apply {
            orientation = VERTICAL
            setPadding(dpInt(18f), dpInt(12f), dpInt(18f), dpInt(4f))
        }
        val titleInput = EditText(context).apply { hint = "名称（如：注释代码 / 格式化）" }
        val keyInput = EditText(context).apply { hint = "按键（A-Z / 0-9 / F1-F12 / PrtSc / Up / Back / / ; [ ] 等）" }
        val modRow = LinearLayout(context).apply { orientation = HORIZONTAL }
        val cbCtrl = CheckBox(context).apply { text = "Ctrl" }
        val cbShift = CheckBox(context).apply { text = "Shift" }
        val cbAlt = CheckBox(context).apply { text = "Alt" }
        val cbWin = CheckBox(context).apply { text = "Win" }
        modRow.addView(cbCtrl)
        modRow.addView(cbShift)
        modRow.addView(cbAlt)
        modRow.addView(cbWin)
        box.addView(titleInput)
        box.addView(modRow)
        box.addView(keyInput)

        AlertDialog.Builder(context)
            .setTitle("新增自定义快捷组合")
            .setView(box)
            .setPositiveButton("保存") { _, _ ->
                val title = titleInput.text.toString().trim()
                val rawKey = keyInput.text.toString().trim().uppercase()
                val vk = resolveUserKeyToVk(rawKey)
                if (title.isEmpty() || vk == null) {
                    Toast.makeText(context, "请输入名称并填写支持的按键名（如 S / F5 / / / PrtSc）", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                var mod = 0
                val parts = mutableListOf<String>()
                if (cbCtrl.isChecked) { mod = mod or RemoteKeyboardLayout.MOD_CTRL.toInt(); parts += "Ctrl" }
                if (cbShift.isChecked) { mod = mod or RemoteKeyboardLayout.MOD_SHIFT.toInt(); parts += "Shift" }
                if (cbAlt.isChecked) { mod = mod or RemoteKeyboardLayout.MOD_ALT.toInt(); parts += "Alt" }
                if (cbWin.isChecked) { mod = mod or RemoteKeyboardLayout.MOD_META.toInt(); parts += "Win" }
                parts += rawKey
                customShortcuts += RemoteKeyboardLayout.ShortcutCombo(
                    id = "custom_${System.currentTimeMillis()}",
                    title = title,
                    subtitle = parts.joinToString("+"),
                    vkCodes = listOf(vk),
                    modifiers = mod.toByte(),
                    isCustom = true,
                )
                saveCustomShortcuts()
                rebuildShortcutsGrid()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun resolveUserKeyToVk(raw: String): Int? {
        if (raw.length == 1) {
            val ch = raw[0]
            if (ch in 'A'..'Z' || ch in '0'..'9') return ch.code
            return when (ch) {
                '/' -> RemoteKeyboardLayout.VK_OEM_2
                ';' -> RemoteKeyboardLayout.VK_OEM_1
                '=' -> RemoteKeyboardLayout.VK_OEM_PLUS
                '-' -> RemoteKeyboardLayout.VK_OEM_MINUS
                ',' -> RemoteKeyboardLayout.VK_OEM_COMMA
                '.' -> RemoteKeyboardLayout.VK_OEM_PERIOD
                '`' -> RemoteKeyboardLayout.VK_OEM_3
                '[' -> RemoteKeyboardLayout.VK_OEM_4
                '\\' -> RemoteKeyboardLayout.VK_OEM_5
                ']' -> RemoteKeyboardLayout.VK_OEM_6
                '\'' -> RemoteKeyboardLayout.VK_OEM_7
                else -> null
            }
        }
        return when (raw) {
            "ESC", "ESCAPE" -> RemoteKeyboardLayout.VK_ESCAPE
            "TAB" -> RemoteKeyboardLayout.VK_TAB
            "ENTER", "RETURN" -> RemoteKeyboardLayout.VK_RETURN
            "SPACE" -> RemoteKeyboardLayout.VK_SPACE
            "BACK", "BACKSPACE" -> RemoteKeyboardLayout.VK_BACK
            "INS", "INSERT" -> RemoteKeyboardLayout.VK_INSERT
            "DEL", "DELETE" -> RemoteKeyboardLayout.VK_DELETE
            "PRTSC", "PRINTSCREEN" -> RemoteKeyboardLayout.VK_SNAPSHOT
            "HOME" -> RemoteKeyboardLayout.VK_HOME
            "END" -> RemoteKeyboardLayout.VK_END
            "PGUP" -> RemoteKeyboardLayout.VK_PRIOR
            "PGDN" -> RemoteKeyboardLayout.VK_NEXT
            "UP" -> RemoteKeyboardLayout.VK_UP
            "DOWN" -> RemoteKeyboardLayout.VK_DOWN
            "LEFT" -> RemoteKeyboardLayout.VK_LEFT
            "RIGHT" -> RemoteKeyboardLayout.VK_RIGHT
            "F1" -> RemoteKeyboardLayout.VK_F1
            "F2" -> RemoteKeyboardLayout.VK_F2
            "F3" -> RemoteKeyboardLayout.VK_F3
            "F4" -> RemoteKeyboardLayout.VK_F4
            "F5" -> RemoteKeyboardLayout.VK_F5
            "F6" -> RemoteKeyboardLayout.VK_F6
            "F7" -> RemoteKeyboardLayout.VK_F7
            "F8" -> RemoteKeyboardLayout.VK_F8
            "F9" -> RemoteKeyboardLayout.VK_F9
            "F10" -> RemoteKeyboardLayout.VK_F10
            "F11" -> RemoteKeyboardLayout.VK_F11
            "F12" -> RemoteKeyboardLayout.VK_F12
            else -> null
        }
    }

    private fun saveCustomShortcuts() {
        prefs.edit().putString(KEY_CUSTOM_SHORTCUTS, RemoteKeyboardLayout.serializeCustomShortcuts(customShortcuts)).apply()
    }

    private fun rebuildPcKeyboardRows() {
        pcKeyboardContainer.removeAllViews()
        modifierButtons.clear()
        val rows = RemoteKeyboardLayout.buildKeyboardRows(pcMode)
        val rowHeight = if (pcMode == RemoteKeyboardLayout.KeyboardMode.FULL_PC) dpInt(28f) else dpInt(34f)
        for ((rowIndex, keys) in rows.withIndex()) {
            val rowView = LinearLayout(context).apply {
                orientation = HORIZONTAL
                setPadding(0, 0, 0, if (rowIndex < rows.lastIndex) dpInt(3f) else 0)
            }
            for ((kIdx, cap) in keys.withIndex()) {
                val displayLabel = if (cap.subLabel.isNotEmpty() && cap.label.length <= 2) {
                    "${cap.label}${cap.subLabel}"
                } else {
                    cap.label
                }
                val btn = TextView(context).apply {
                    text = displayLabel
                    textSize = if (displayLabel.length >= 4) 9.5f else 11f
                    gravity = Gravity.CENTER
                    setTextColor(Color.WHITE)
                    maxLines = 1
                    background = pillBg(
                        if (cap.vkCode == RemoteKeyboardLayout.VK_SNAPSHOT) Color.parseColor("#550284C7")
                        else Color.parseColor("#66334155"),
                        7f
                    )
                    setOnClickListener { onPcKeyTapped(cap) }
                }
                if (cap.modifierBit.toInt() != 0) {
                    modifierButtons[cap.modifierBit] = btn
                }
                rowView.addView(
                    btn,
                    LayoutParams(0, rowHeight, cap.weight).apply {
                        if (kIdx < keys.lastIndex) marginEnd = dpInt(3f)
                    }
                )
            }
            pcKeyboardContainer.addView(rowView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        }
        refreshModifierVisuals()
    }

    private fun onPcKeyTapped(cap: RemoteKeyboardLayout.KeyCap) {
        if (cap.modifierBit.toInt() != 0) {
            val next = modifierLatch.tapModifier(cap.modifierBit)
            val mask = modifierLatch.activeModifierMask()
            if (next == RemoteKeyboardLayout.ModifierState.LOCKED) {
                heldLockedModifiers.add(cap.modifierBit)
                listener.onModifierHoldChanged(cap.modifierBit, down = true, activeMask = mask)
            } else if (next == RemoteKeyboardLayout.ModifierState.OFF && heldLockedModifiers.remove(cap.modifierBit)) {
                listener.onModifierHoldChanged(cap.modifierBit, down = false, activeMask = mask)
            }
            refreshModifierVisuals()
            return
        }
        val mods = modifierLatch.consumeForNormalKey()
        refreshModifierVisuals()
        listener.onSendKey(cap.vkCode, mods)
    }

    private fun refreshModifierVisuals() {
        for ((bit, btn) in modifierButtons) {
            when (modifierLatch.stateOf(bit)) {
                RemoteKeyboardLayout.ModifierState.OFF -> {
                    btn.background = pillBg(Color.parseColor("#66334155"), 7f)
                    btn.setTextColor(Color.WHITE)
                }
                RemoteKeyboardLayout.ModifierState.ONE_SHOT -> {
                    btn.background = pillBg(Color.parseColor("#AA0284C7"), 7f)
                    btn.setTextColor(Color.WHITE)
                }
                RemoteKeyboardLayout.ModifierState.LOCKED -> {
                    btn.background = pillBg(Color.parseColor("#FF0EA5E9"), 7f)
                    btn.setTextColor(Color.parseColor("#0F172A"))
                }
            }
        }
    }

    private fun createTabChip(label: String, onClick: () -> Unit): TextView =
        TextView(context).apply {
            text = label
            textSize = 11.5f
            gravity = Gravity.CENTER
            includeFontPadding = false
            setPadding(dpInt(10f), dpInt(4f), dpInt(10f), dpInt(4f))
            setOnClickListener { onClick() }
        }

    private fun updateTabVisual(btn: TextView, active: Boolean) {
        btn.background = pillBg(
            if (active) Color.parseColor("#DD0EA5E9") else Color.parseColor("#33334155"),
            12f
        )
        btn.setTextColor(if (active) Color.WHITE else Color.parseColor("#CBD5E1"))
    }

    private fun createActionChip(label: String, bgColor: Int, textColor: Int, onClick: () -> Unit): TextView =
        TextView(context).apply {
            text = label
            textSize = 11f
            gravity = Gravity.CENTER
            includeFontPadding = false
            setTextColor(textColor)
            background = pillBg(bgColor, 10f)
            setPadding(dpInt(9f), dpInt(4f), dpInt(9f), dpInt(4f))
            setOnClickListener { onClick() }
        }

    private fun pillBg(color: Int, radiusDp: Float): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp)
            setColor(color)
        }

    companion object {
        private const val KEY_CUSTOM_SHORTCUTS = "custom_shortcuts_v1"
    }
}
