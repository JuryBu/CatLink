use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::watch;

pub const REMOTE_TOOLBAR_LABEL: &str = "remote-toolbar";
pub const DESKTOP_REMOTE_TOOLBAR_STATE_EVENT: &str = "desktop-remote-toolbar-state";

#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_COLLAPSED_LOGICAL_W: f64 = 144.0;
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_COLLAPSED_LOGICAL_H: f64 = 20.0;
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_EXPANDED_LOGICAL_W: f64 = 480.0;
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_EXPANDED_LOGICAL_H: f64 = 50.0;
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_TOP_OFFSET_COLLAPSED_LOGICAL: f64 = 2.0;
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOOLBAR_TOP_OFFSET_EXPANDED_LOGICAL: f64 = 6.0;

#[cfg_attr(not(windows), allow(dead_code))]
pub const MIN_CANDIDATE_WINDOW_W: i32 = 200;
#[cfg_attr(not(windows), allow(dead_code))]
pub const MIN_CANDIDATE_WINDOW_H: i32 = 120;

// Win32 window style bitflags exposed cross-platform so pure logic & unit tests run on every OS.
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_POPUP: u32 = 0x8000_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_VISIBLE: u32 = 0x1000_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_CLIPCHILDREN: u32 = 0x0200_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_CAPTION: u32 = 0x00C0_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_BORDER: u32 = 0x0080_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_DLGFRAME: u32 = 0x0040_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_SYSMENU: u32 = 0x0008_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_THICKFRAME: u32 = 0x0004_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_MINIMIZEBOX: u32 = 0x0002_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WS_MAXIMIZEBOX: u32 = 0x0001_0000;

/// Bits removed to eliminate the native Win10/Win11 title bar and 6px top white border.
#[cfg_attr(not(windows), allow(dead_code))]
pub const STRIP_CHROME_STYLE_MASK: u32 = WS_CAPTION | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME;

/// Bits preserved/enabled for a clean borderless popup window that still supports taskbar minimize/maximize.
#[cfg_attr(not(windows), allow(dead_code))]
pub const KEEP_CHROME_STYLE_BITS: u32 = WS_POPUP
    | WS_MINIMIZEBOX
    | WS_MAXIMIZEBOX
    | WS_SYSMENU
    | WS_VISIBLE
    | WS_CLIPCHILDREN
    | WS_CLIPSIBLINGS;

fn default_privacy_mode() -> String {
    "none".to_string()
}

pub fn normalize_toolbar_privacy_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "virtual_exclusive" => "virtual_exclusive".to_string(),
        "capture_exempt_curtain" => "capture_exempt_curtain".to_string(),
        _ => "none".to_string(),
    }
}

fn emit_toolbar_state<R: Runtime>(app: &AppHandle<R>, state: &DesktopRemoteToolbarState) {
    let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, state);
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopRemoteToolbarState {
    pub device_id: String,
    pub device_name: String,
    pub transport: String,
    pub theme_mode: String,
    pub maximized: bool,
    pub fullscreen: bool,
    pub pinned: bool,
    #[serde(default)]
    pub privacy_supported: bool,
    #[serde(default)]
    pub privacy_active: bool,
    #[serde(default = "default_privacy_mode")]
    pub privacy_mode: String,
    #[serde(default)]
    pub privacy_warning: Option<String>,
}

impl Default for DesktopRemoteToolbarState {
    fn default() -> Self {
        Self {
            device_id: String::new(),
            device_name: String::new(),
            transport: "lan".to_string(),
            theme_mode: "midnight-blue".to_string(),
            maximized: false,
            fullscreen: false,
            pinned: false,
            privacy_supported: false,
            privacy_active: false,
            privacy_mode: default_privacy_mode(),
            privacy_warning: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolbarSessionSeed {
    pub device_id: String,
    pub device_name: String,
    pub transport: String,
    pub theme_mode: Option<String>,
    pub initial_fullscreen: bool,
    pub privacy_supported: bool,
    pub privacy_active: bool,
    pub privacy_mode: String,
    pub privacy_warning: Option<String>,
}

pub(crate) fn build_initial_toolbar_state(seed: ToolbarSessionSeed) -> DesktopRemoteToolbarState {
    let initial_privacy_mode = if seed.privacy_active {
        let norm = normalize_toolbar_privacy_mode(&seed.privacy_mode);
        if norm == "none" {
            "capture_exempt_curtain".to_string()
        } else {
            norm
        }
    } else {
        "none".to_string()
    };
    let initial_privacy_warning = seed
        .privacy_warning
        .map(|w| w.trim().to_string())
        .filter(|w| !w.is_empty());
    DesktopRemoteToolbarState {
        device_id: seed.device_id,
        device_name: seed.device_name,
        transport: seed.transport,
        theme_mode: normalize_theme_mode(seed.theme_mode.as_deref()).to_string(),
        maximized: false,
        fullscreen: seed.initial_fullscreen,
        pinned: false,
        privacy_supported: seed.privacy_supported || seed.privacy_active,
        privacy_active: seed.privacy_active,
        privacy_mode: initial_privacy_mode,
        privacy_warning: initial_privacy_warning,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ScreenRect {
    pub const fn width(&self) -> i32 {
        self.right.saturating_sub(self.left)
    }

    pub const fn height(&self) -> i32 {
        self.bottom.saturating_sub(self.top)
    }

    pub const fn is_valid(&self) -> bool {
        self.right > self.left && self.bottom > self.top
    }

    pub const fn contains_point_with_margin(&self, x: i32, y: i32, margin: i32) -> bool {
        x >= self.left.saturating_sub(margin)
            && x <= self.right.saturating_add(margin)
            && y >= self.top.saturating_sub(margin)
            && y <= self.bottom.saturating_add(margin)
    }
}

/// Formats the branded window title shown on the Windows taskbar and Alt+Tab switcher.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn format_remote_window_title(device_name: &str) -> String {
    let trimmed = device_name.trim();
    let label = if trimmed.is_empty() {
        "远程主机"
    } else {
        trimmed
    };
    format!("猫猫连线 · 远程桌面 — {label}")
}

/// Normalizes any incoming CatLink theme identifier to one of the three resolved themes.
pub fn normalize_theme_mode(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("light") => "light",
        Some("warm-dark") | Some("warm_dark") => "warm-dark",
        Some("midnight-blue") | Some("midnight_blue") | Some("dark") => "midnight-blue",
        _ => "midnight-blue",
    }
}

/// Returns a Win32 `COLORREF` (`0x00BBGGRR`) matching CatLink's day/night subtle accent border.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn theme_border_colorref(theme_mode: &str) -> u32 {
    match normalize_theme_mode(Some(theme_mode)) {
        "light" => 0x00F4_9B2F,     // #2F9BF4 sky mist blue
        "warm-dark" => 0x005E_B0EB, // #EBB05E warm amber
        _ => 0x00FA_C85A,           // #5AC8FA midnight starlight blue
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn theme_uses_dark_mode(theme_mode: &str) -> bool {
    normalize_theme_mode(Some(theme_mode)) != "light"
}

/// Strips `WS_CAPTION | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME` while keeping popup/system-menu/min/max bits.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn strip_native_chrome_style(orig_style: u32) -> u32 {
    (orig_style & !STRIP_CHROME_STYLE_MASK) | KEEP_CHROME_STYLE_BITS
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn has_native_chrome_style(style: u32) -> bool {
    (style & STRIP_CHROME_STYLE_MASK) != 0
}

/// Returns `true` when `window` covers `target` (such as `rcMonitor` for fullscreen or `rcWork` for maximized).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_rect_covering(window: ScreenRect, target: ScreenRect, tolerance_px: i32) -> bool {
    if !window.is_valid() || !target.is_valid() {
        return false;
    }
    let tol = tolerance_px.max(0);
    window.left <= target.left.saturating_add(tol)
        && window.top <= target.top.saturating_add(tol)
        && window.right >= target.right.saturating_sub(tol)
        && window.bottom >= target.bottom.saturating_sub(tol)
}

/// Returns `true` when all four edges of `a` and `b` are within `tolerance_px` of each other.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn rects_nearly_equal(a: ScreenRect, b: ScreenRect, tolerance_px: i32) -> bool {
    if !a.is_valid() || !b.is_valid() {
        return false;
    }
    let tol = tolerance_px.max(0);
    a.left.saturating_sub(b.left).abs() <= tol
        && a.top.saturating_sub(b.top).abs() <= tol
        && a.right.saturating_sub(b.right).abs() <= tol
        && a.bottom.saturating_sub(b.bottom).abs() <= tol
}

/// Detects `(is_fullscreen, is_maximized)` while avoiding false fullscreen transitions when an
/// auto-hidden Windows taskbar makes `rcWork` nearly equal to `rcMonitor` on an explicit maximize.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn detect_window_fullscreen_and_maximized(
    win_rect: ScreenRect,
    mon_rect: ScreenRect,
    work_rect: ScreenRect,
    cur_fs: bool,
    cur_max: bool,
) -> (bool, bool) {
    let covers_mon = is_rect_covering(win_rect, mon_rect, 4);
    let covers_work = is_rect_covering(win_rect, work_rect, 4);
    let auto_hide_taskbar = rects_nearly_equal(work_rect, mon_rect, 4);

    if covers_mon && auto_hide_taskbar && cur_max && !cur_fs {
        (false, true)
    } else {
        let is_fs = covers_mon;
        let is_max = !is_fs && covers_work;
        (is_fs, is_max)
    }
}

/// Resolves `(is_fullscreen, is_maximized)` for the tracking loop without locking a freely-resized
/// window into maximized state merely because its edges approach `work_rect`.
///
/// A window is treated as maximized only when it covers `work_rect` and either CatLink explicitly
/// maximized it (`cur_max`) or Win32 reports native maximized state (`is_zoomed`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn resolve_tracked_fullscreen_and_maximized(
    win_rect: ScreenRect,
    mon_rect: ScreenRect,
    work_rect: ScreenRect,
    cur_fs: bool,
    cur_max: bool,
    is_zoomed: bool,
) -> (bool, bool) {
    let (is_fs, raw_max) =
        detect_window_fullscreen_and_maximized(win_rect, mon_rect, work_rect, cur_fs, cur_max);
    if is_fs {
        (true, false)
    } else {
        (false, raw_max && (cur_max || is_zoomed))
    }
}

/// Computes a centered windowed rectangle occupying `ratio_num / ratio_den` (e.g. 82%) of `work_area`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_centered_window_rect(
    work_area: ScreenRect,
    ratio_num: i32,
    ratio_den: i32,
) -> ScreenRect {
    let work_w = work_area.width().max(320);
    let work_h = work_area.height().max(240);
    let den = ratio_den.max(1);
    let num = ratio_num.clamp(20, den);

    let min_w = work_w.min(960);
    let min_h = work_h.min(540);
    let target_w = ((i64::from(work_w) * i64::from(num)) / i64::from(den)) as i32;
    let target_h = ((i64::from(work_h) * i64::from(num)) / i64::from(den)) as i32;
    let w = target_w.clamp(min_w, work_w);
    let h = target_h.clamp(min_h, work_h);

    let left = work_area.left + (work_w - w) / 2;
    let top = work_area.top + (work_h - h) / 2;
    ScreenRect {
        left,
        top,
        right: left + w,
        bottom: top + h,
    }
}

/// Computes the post-chrome-strip outer window rectangle matching the pre-strip client area `(client_w, client_h)`
/// so removing the ~31px title bar never stretches the viewport or creates black letterbox bars.
/// Clamps proportionally within `work_area` and gently centers inside `work_area`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_stripped_client_window_rect(
    client_w: i32,
    client_h: i32,
    work_area: ScreenRect,
) -> ScreenRect {
    let work_w = work_area.width().max(MIN_CANDIDATE_WINDOW_W);
    let work_h = work_area.height().max(MIN_CANDIDATE_WINDOW_H);
    let min_w = MIN_CANDIDATE_WINDOW_W.min(work_w);
    let min_h = MIN_CANDIDATE_WINDOW_H.min(work_h);

    let cw = client_w.max(min_w);
    let ch = client_h.max(min_h);

    let (w, h) = if cw <= work_w && ch <= work_h {
        (cw, ch)
    } else {
        let sx = f64::from(work_w) / f64::from(cw);
        let sy = f64::from(work_h) / f64::from(ch);
        let ratio = sx.min(sy).min(1.0);
        (
            ((f64::from(cw) * ratio).floor() as i32).clamp(min_w, work_w),
            ((f64::from(ch) * ratio).floor() as i32).clamp(min_h, work_h),
        )
    };

    let left = work_area.left + (work_w - w) / 2;
    let top = work_area.top + (work_h - h) / 2;
    ScreenRect {
        left,
        top,
        right: left + w,
        bottom: top + h,
    }
}

/// Clamps dragged window coordinates so the top grab bar can never be lost above the screen
/// and at least a usable handle remains reachable on multi-monitor virtual desktops.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn clamp_moved_window_origin(
    current: ScreenRect,
    dx: i32,
    dy: i32,
    virtual_bounds: ScreenRect,
    monitor_work_top: i32,
) -> (i32, i32) {
    let win_w = current.width().max(MIN_CANDIDATE_WINDOW_W);
    let cand_x = current.left.saturating_add(dx);
    let cand_y = current.top.saturating_add(dy);

    let min_visible_x = 120.min(win_w);
    let min_x = virtual_bounds.left.saturating_sub(win_w - min_visible_x);
    let max_x = virtual_bounds.right.saturating_sub(min_visible_x);
    let clamped_x = if min_x <= max_x {
        cand_x.clamp(min_x, max_x)
    } else {
        virtual_bounds.left
    };

    let min_y = virtual_bounds.top.min(monitor_work_top);
    let max_y = virtual_bounds.bottom.saturating_sub(72).max(min_y);
    let clamped_y = cand_y.clamp(min_y, max_y);

    (clamped_x, clamped_y)
}

/// Computes the physical-pixel bounding box of the floating capsule toolbar centered below the
/// top edge of `target_window`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_toolbar_rect(
    target_window: ScreenRect,
    expanded: bool,
    scale_factor: f64,
) -> ScreenRect {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor.clamp(0.5, 4.0)
    } else {
        1.0
    };
    let (logical_w, logical_h, logical_top_offset) = if expanded {
        (
            TOOLBAR_EXPANDED_LOGICAL_W,
            TOOLBAR_EXPANDED_LOGICAL_H,
            TOOLBAR_TOP_OFFSET_EXPANDED_LOGICAL,
        )
    } else {
        (
            TOOLBAR_COLLAPSED_LOGICAL_W,
            TOOLBAR_COLLAPSED_LOGICAL_H,
            TOOLBAR_TOP_OFFSET_COLLAPSED_LOGICAL,
        )
    };
    let desired_w = (logical_w * scale).round().max(1.0) as i32;
    let h = (logical_h * scale).round().max(1.0) as i32;
    let max_w = target_window.width().max(64);
    let w = desired_w.min(max_w);
    let top_offset = (logical_top_offset * scale).round() as i32;

    let left = target_window.left + (target_window.width() - w) / 2;
    let top = target_window.top + top_offset;
    ScreenRect {
        left,
        top,
        right: left + w,
        bottom: top + h,
    }
}

/// Computes the rounded-corner ellipse diameter for Win10 `CreateRoundRectRgn` (20px at 100% DPI).
#[allow(dead_code)]
pub fn compute_win10_round_diameter(scale_factor: f64) -> i32 {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor.clamp(0.5, 4.0)
    } else {
        1.0
    };
    ((20.0 * scale).round() as i32).clamp(12, 48)
}

/// Returns `true` when the cursor is near the outer perimeter of `win_rect` (within ~22 logical px
/// of any edge or corner). Showing the 8 transparent WS_EX_LAYERED resize handles only on border
/// proximity keeps 0 layered overlays over Moonlight's D3D11 surface during normal remote desktop
/// use so Windows DWM MPO / Direct Flip stays intact.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_cursor_near_resize_border(
    cx: i32,
    cy: i32,
    win_rect: ScreenRect,
    scale: f64,
) -> bool {
    if !win_rect.is_valid() {
        return false;
    }
    let s = if scale.is_finite() && scale > 0.25 {
        scale.clamp(0.5, 4.0)
    } else {
        1.0
    };
    let margin = (22.0 * s).round().clamp(14.0, 72.0) as i32;
    if !win_rect.contains_point_with_margin(cx, cy, margin) {
        return false;
    }
    if win_rect.width() <= margin.saturating_mul(2)
        || win_rect.height() <= margin.saturating_mul(2)
    {
        return true;
    }
    let inner_left = win_rect.left.saturating_add(margin);
    let inner_right = win_rect.right.saturating_sub(margin);
    let inner_top = win_rect.top.saturating_add(margin);
    let inner_bottom = win_rect.bottom.saturating_sub(margin);
    !(cx > inner_left && cx < inner_right && cy > inner_top && cy < inner_bottom)
}

/// Selects tracking-loop poll interval: responsive (60ms) while discovering or interacting with
/// the remote window, and relaxed (200ms) while minimized or unfocused.
#[cfg_attr(not(windows), allow(dead_code))]
pub const fn select_tracking_interval_ms(
    active_window_ready: bool,
    is_foreground_or_interactive: bool,
) -> u64 {
    if !active_window_ready || is_foreground_or_interactive {
        60
    } else {
        200
    }
}

/// Deterministically hides and destroys the floating `remote-toolbar` WebView window if it exists.
pub fn destroy_remote_toolbar<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window(REMOTE_TOOLBAR_LABEL) {
        let _ = win.hide();
        let _ = win.destroy();
    }
}

/// Brings CatLink's main desktop window to the foreground.
pub fn focus_main_window<R: Runtime>(app: &AppHandle<R>) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        true
    } else {
        false
    }
}

#[derive(Default)]
struct ChromeInner {
    generation: u64,
    tracking_epoch: u64,
    toolbar_state: DesktopRemoteToolbarState,
    #[cfg_attr(not(windows), allow(dead_code))]
    expanded: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    toolbar_ready: bool,
    stop_tx: Option<watch::Sender<bool>>,
    destroy_cb: Option<Box<dyn FnOnce() + Send + 'static>>,
    #[cfg(windows)]
    moonlight_hwnd: isize,
    #[cfg(windows)]
    orig_style: Option<(isize, u32)>,
    #[cfg(windows)]
    toolbar_hwnd: isize,
    #[cfg(windows)]
    restore_rect: Option<ScreenRect>,
    #[cfg(windows)]
    was_maximized_before_fullscreen: bool,
    #[cfg(windows)]
    dragging: bool,
    #[cfg(windows)]
    drag_start_cursor: Option<(i32, i32)>,
    #[cfg(windows)]
    drag_start_win_rect: Option<ScreenRect>,
    #[cfg(windows)]
    last_drag_instant: Option<std::time::Instant>,
    #[cfg(windows)]
    resizing: bool,
    #[cfg(windows)]
    last_resize_instant: Option<std::time::Instant>,
    #[cfg(windows)]
    resize_handles: Option<super::resize_handles::ResizeHandlesController>,
    #[cfg(windows)]
    win11_dwm_supported: Option<bool>,
}

/// Thread-safe manager controlling the borderless Moonlight window chrome and the floating toolbar overlay.
#[derive(Default)]
pub struct RemoteChromeManager {
    inner: Arc<StdMutex<ChromeInner>>,
}

impl RemoteChromeManager {
    pub fn toolbar_state(&self) -> DesktopRemoteToolbarState {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.toolbar_state.clone()
    }

    /// Reads the current toolbar state and marks the overlay WebView as mounted/ready so
    /// the Windows tracking loop can safely reveal it without a white initial flash.
    pub fn toolbar_state_and_mark_ready(&self) -> DesktopRemoteToolbarState {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.stop_tx.is_some() {
            guard.toolbar_ready = true;
        }
        guard.toolbar_state.clone()
    }

    /// Starts tracking the newly spawned Moonlight process for `generation`.
    pub fn start_session<R: Runtime>(
        &self,
        app: AppHandle<R>,
        generation: u64,
        child_pid: Option<u32>,
        seed: ToolbarSessionSeed,
    ) {
        // Reject stale-generation takeover attempts before touching active state or toolbar windows.
        {
            let guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if generation < guard.generation {
                return;
            }
        }

        // Cancel any lingering previous session before replacing state
        self.stop_and_destroy_sync();
        destroy_remote_toolbar(&app);

        let (stop_tx, stop_rx) = watch::channel(false);
        let initial_state = build_initial_toolbar_state(seed);

        let destroy_app = app.clone();
        let tracking_epoch = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if generation < guard.generation {
                return;
            }
            guard.generation = generation;
            guard.tracking_epoch = guard.tracking_epoch.wrapping_add(1).max(1);
            let epoch = guard.tracking_epoch;
            guard.toolbar_state = initial_state.clone();
            guard.expanded = true;
            guard.toolbar_ready = false;
            guard.stop_tx = Some(stop_tx);
            guard.destroy_cb = Some(Box::new(move || {
                destroy_remote_toolbar(&destroy_app);
            }));
            #[cfg(windows)]
            {
                guard.moonlight_hwnd = 0;
                guard.orig_style = None;
                guard.toolbar_hwnd = 0;
                guard.restore_rect = None;
                guard.was_maximized_before_fullscreen = false;
                guard.dragging = false;
                guard.drag_start_cursor = None;
                guard.drag_start_win_rect = None;
                guard.last_drag_instant = None;
                guard.resizing = false;
                guard.last_resize_instant = None;
                guard.resize_handles = None;
                guard.win11_dwm_supported = None;
            }
            epoch
        };

        emit_toolbar_state(&app, &initial_state);

        #[cfg(windows)]
        {
            if let Some(pid) = child_pid.filter(|p| *p != 0) {
                let shared = Arc::clone(&self.inner);
                tokio::spawn(async move {
                    win32::run_tracking_loop(app, shared, generation, tracking_epoch, pid, stop_rx).await;
                });
            } else {
                drop(stop_rx);
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (child_pid, stop_rx, tracking_epoch);
        }
    }

    /// Stops tracking and destroys the toolbar only if `generation` is still the active session.
    pub fn stop_session_for_generation<R: Runtime>(&self, generation: u64, app: &AppHandle<R>) {
        let (stop_tx, destroy_cb, resize_handles) = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.generation != generation {
                return;
            }
            // Bump tracking_epoch so any delayed Win32 tracking loop from this generation
            // cannot clobber a subsequent retry spawned with the same generation.
            guard.tracking_epoch = guard.tracking_epoch.wrapping_add(1).max(1);
            let stop_tx = guard.stop_tx.take();
            let destroy_cb = guard.destroy_cb.take();
            guard.expanded = false;
            guard.toolbar_ready = false;
            guard.toolbar_state = DesktopRemoteToolbarState::default();
            #[cfg(windows)]
            let resize_handles = {
                if guard.toolbar_hwnd != 0 {
                    win32::hide_toolbar(guard.toolbar_hwnd);
                }
                guard.moonlight_hwnd = 0;
                guard.orig_style = None;
                guard.toolbar_hwnd = 0;
                guard.restore_rect = None;
                guard.was_maximized_before_fullscreen = false;
                guard.dragging = false;
                guard.drag_start_cursor = None;
                guard.drag_start_win_rect = None;
                guard.last_drag_instant = None;
                guard.resizing = false;
                guard.last_resize_instant = None;
                guard.resize_handles.take()
            };
            #[cfg(not(windows))]
            let resize_handles: Option<()> = None;
            (stop_tx, destroy_cb, resize_handles)
        };

        if let Some(tx) = stop_tx {
            let _ = tx.send(true);
        }
        #[cfg(windows)]
        if let Some(ctrl) = resize_handles {
            ctrl.shutdown();
        }
        #[cfg(not(windows))]
        let _ = resize_handles;
        if let Some(cb) = destroy_cb {
            cb();
        }
        destroy_remote_toolbar(app);
    }

    /// Unconditionally stops tracking and destroys the floating toolbar (for stop_active & app exit).
    pub fn stop_and_destroy_sync(&self) {
        let (stop_tx, destroy_cb, resize_handles) = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let stop_tx = guard.stop_tx.take();
            let destroy_cb = guard.destroy_cb.take();
            guard.expanded = false;
            guard.toolbar_ready = false;
            guard.toolbar_state = DesktopRemoteToolbarState::default();
            #[cfg(windows)]
            let resize_handles = {
                if guard.toolbar_hwnd != 0 {
                    win32::hide_toolbar(guard.toolbar_hwnd);
                }
                guard.moonlight_hwnd = 0;
                guard.orig_style = None;
                guard.toolbar_hwnd = 0;
                guard.restore_rect = None;
                guard.was_maximized_before_fullscreen = false;
                guard.dragging = false;
                guard.drag_start_cursor = None;
                guard.drag_start_win_rect = None;
                guard.last_drag_instant = None;
                guard.resizing = false;
                guard.last_resize_instant = None;
                guard.resize_handles.take()
            };
            #[cfg(not(windows))]
            let resize_handles: Option<()> = None;
            (stop_tx, destroy_cb, resize_handles)
        };

        if let Some(tx) = stop_tx {
            let _ = tx.send(true);
        }
        #[cfg(windows)]
        if let Some(ctrl) = resize_handles {
            ctrl.shutdown();
        }
        #[cfg(not(windows))]
        let _ = resize_handles;
        if let Some(cb) = destroy_cb {
            cb();
        }
    }

    /// Syncs a resolved theme update from the main CatLink window onto the active remote window border & toolbar.
    pub fn sync_theme_mode<R: Runtime>(&self, app: &AppHandle<R>, raw_theme_mode: &str) {
        let lower = raw_theme_mode.trim().to_ascii_lowercase();
        let resolved = match lower.as_str() {
            "light" => "light",
            "warm-dark" | "warm_dark" => "warm-dark",
            "midnight-blue" | "midnight_blue" => "midnight-blue",
            _ => return,
        };

        let (updated_state, active_hwnd_and_round) = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.stop_tx.is_none() || guard.toolbar_state.theme_mode == resolved {
                return;
            }
            guard.toolbar_state.theme_mode = resolved.to_string();
            let snapshot = guard.toolbar_state.clone();
            #[cfg(windows)]
            let info = Some((
                guard.moonlight_hwnd,
                !guard.toolbar_state.fullscreen && !guard.toolbar_state.maximized,
                guard.win11_dwm_supported,
            ));
            #[cfg(not(windows))]
            let info: Option<()> = None;
            (snapshot, info)
        };

        #[cfg(windows)]
        if let Some((hwnd, want_rounded, Some(true))) = active_hwnd_and_round {
            if hwnd != 0 && win32::is_window_valid(hwnd) {
                win32::apply_win11_dwm_chrome(hwnd, resolved, want_rounded);
            }
        }
        #[cfg(not(windows))]
        let _ = active_hwnd_and_round;

        emit_toolbar_state(app, &updated_state);
    }

    /// Atomically updates privacy screen state on the active floating toolbar and pushes
    /// the updated snapshot immediately to the overlay WebView.
    pub fn update_privacy_state<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        privacy_active: bool,
        privacy_mode: &str,
        privacy_warning: Option<String>,
        privacy_supported: Option<bool>,
    ) -> DesktopRemoteToolbarState {
        let clean_warning = privacy_warning
            .map(|w| w.trim().to_string())
            .filter(|w| !w.is_empty());
        let clean_mode = if privacy_active {
            let normalized = normalize_toolbar_privacy_mode(privacy_mode);
            if normalized == "none" {
                "capture_exempt_curtain".to_string()
            } else {
                normalized
            }
        } else {
            "none".to_string()
        };
        let next = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(supported) = privacy_supported {
                guard.toolbar_state.privacy_supported = supported;
            } else if privacy_active {
                guard.toolbar_state.privacy_supported = true;
            }
            guard.toolbar_state.privacy_active = privacy_active;
            guard.toolbar_state.privacy_mode = clean_mode;
            guard.toolbar_state.privacy_warning = clean_warning;
            guard.toolbar_state.clone()
        };
        emit_toolbar_state(app, &next);
        next
    }

    pub fn move_window(&self, dx: i32, dy: i32) -> Result<bool, String> {
        #[cfg(windows)]
        {
            if dx == 0 && dy == 0 {
                return Ok(true);
            }
            let (hwnd, tb_hwnd, expanded, can_move) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let can_move = !guard.toolbar_state.fullscreen && !guard.toolbar_state.maximized;
                if can_move {
                    guard.last_drag_instant = Some(std::time::Instant::now());
                }
                (
                    guard.moonlight_hwnd,
                    guard.toolbar_hwnd,
                    guard.expanded || guard.toolbar_state.pinned,
                    can_move,
                )
            };
            if !can_move || hwnd == 0 || !win32::is_window_valid(hwnd) {
                return Ok(false);
            }
            let Some(current_rect) = win32::get_window_rect(hwnd) else {
                return Ok(false);
            };
            let virtual_bounds = win32::get_virtual_screen_rect();
            let (_, work_rect) = win32::get_monitor_rects(hwnd).unwrap_or((virtual_bounds, virtual_bounds));
            let (new_x, new_y) =
                clamp_moved_window_origin(current_rect, dx, dy, virtual_bounds, work_rect.top);
            win32::move_window_origin(hwnd, new_x, new_y);

            if tb_hwnd != 0 && win32::is_window_valid(tb_hwnd) {
                let moved_rect = ScreenRect {
                    left: new_x,
                    top: new_y,
                    right: new_x + current_rect.width(),
                    bottom: new_y + current_rect.height(),
                };
                let scale = win32::get_window_scale_factor(hwnd);
                let tb_rect = compute_toolbar_rect(moved_rect, expanded, scale);
                win32::position_toolbar_noactivate(tb_hwnd, tb_rect, false);
            }
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            let _ = (dx, dy);
            Ok(false)
        }
    }

    /// Starts a physical-pixel drag anchored to `GetCursorPos` so moving across mixed-DPI
    /// monitors never drifts and never steals foreground focus mid-drag.
    pub fn begin_drag(&self) -> Result<bool, String> {
        #[cfg(windows)]
        {
            let (hwnd, can_move) = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let can_move = !guard.toolbar_state.fullscreen && !guard.toolbar_state.maximized;
                (guard.moonlight_hwnd, can_move)
            };
            if !can_move || hwnd == 0 || !win32::is_window_valid(hwnd) {
                return Ok(false);
            }
            let Some(cursor) = win32::get_cursor_point() else {
                return Ok(false);
            };
            let Some(win_rect) = win32::get_window_rect(hwnd) else {
                return Ok(false);
            };
            let resize_ctrl = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.moonlight_hwnd != hwnd
                    || guard.toolbar_state.fullscreen
                    || guard.toolbar_state.maximized
                {
                    return Ok(false);
                }
                guard.dragging = true;
                guard.drag_start_cursor = Some(cursor);
                guard.drag_start_win_rect = Some(win_rect);
                guard.last_drag_instant = Some(std::time::Instant::now());
                guard.resize_handles.clone()
            };
            if let Some(ctrl) = resize_ctrl {
                ctrl.hide();
            }
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            Ok(false)
        }
    }

    /// Moves Moonlight and its floating capsule using physical cursor delta from `begin_drag`.
    /// Never calls `SetForegroundWindow` mid-drag so pointer capture stays uninterrupted.
    pub fn drag_tick(&self) -> Result<bool, String> {
        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd, expanded, start_cursor, start_win_rect) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let can_move = guard.dragging
                    && !guard.toolbar_state.fullscreen
                    && !guard.toolbar_state.maximized;
                if !can_move {
                    return Ok(false);
                }
                let (Some(sc), Some(sw)) = (guard.drag_start_cursor, guard.drag_start_win_rect) else {
                    return Ok(false);
                };
                guard.last_drag_instant = Some(std::time::Instant::now());
                (
                    guard.moonlight_hwnd,
                    guard.toolbar_hwnd,
                    guard.expanded || guard.toolbar_state.pinned,
                    sc,
                    sw,
                )
            };
            if hwnd == 0 || !win32::is_window_valid(hwnd) {
                return Ok(false);
            }
            let Some((cur_x, cur_y)) = win32::get_cursor_point() else {
                return Ok(false);
            };
            let dx = cur_x.saturating_sub(start_cursor.0);
            let dy = cur_y.saturating_sub(start_cursor.1);

            let virtual_bounds = win32::get_virtual_screen_rect();
            let (_, work_rect) =
                win32::get_monitor_rects(hwnd).unwrap_or((virtual_bounds, virtual_bounds));
            let (new_x, new_y) =
                clamp_moved_window_origin(start_win_rect, dx, dy, virtual_bounds, work_rect.top);
            win32::move_window_origin(hwnd, new_x, new_y);

            if tb_hwnd != 0 && win32::is_window_valid(tb_hwnd) {
                let moved_rect = ScreenRect {
                    left: new_x,
                    top: new_y,
                    right: new_x + start_win_rect.width(),
                    bottom: new_y + start_win_rect.height(),
                };
                let scale = win32::get_window_scale_factor(hwnd);
                let tb_rect = compute_toolbar_rect(moved_rect, expanded, scale);
                win32::position_toolbar_noactivate(tb_hwnd, tb_rect, false);
            }
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            Ok(false)
        }
    }

    /// Finishes dragging and returns keyboard focus to Moonlight if the toolbar briefly took it.
    pub fn end_drag(&self) -> Result<bool, String> {
        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd, was_dragging) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let was_dragging = guard.dragging;
                guard.dragging = false;
                guard.drag_start_cursor = None;
                guard.drag_start_win_rect = None;
                if was_dragging {
                    guard.last_drag_instant = Some(std::time::Instant::now());
                }
                (guard.moonlight_hwnd, guard.toolbar_hwnd, was_dragging)
            };
            if hwnd != 0 && tb_hwnd != 0 {
                win32::return_focus_to_moonlight_if_toolbar_focused(hwnd, tb_hwnd);
            }
            Ok(was_dragging)
        }
        #[cfg(not(windows))]
        {
            Ok(false)
        }
    }

    pub fn toggle_maximize<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<DesktopRemoteToolbarState, String> {
        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd, expanded, was_max, was_fs, restore_rect, theme_mode, win11_hint) = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (
                    guard.moonlight_hwnd,
                    guard.toolbar_hwnd,
                    guard.expanded || guard.toolbar_state.pinned,
                    guard.toolbar_state.maximized,
                    guard.toolbar_state.fullscreen,
                    guard.restore_rect,
                    guard.toolbar_state.theme_mode.clone(),
                    guard.win11_dwm_supported,
                )
            };

            if hwnd == 0 || !win32::is_window_valid(hwnd) {
                return Ok(self.toolbar_state());
            }

            let current_rect = win32::get_window_rect(hwnd);
            let (_, work_rect) = win32::get_monitor_rects(hwnd).unwrap_or_else(|| {
                let vb = win32::get_virtual_screen_rect();
                (vb, vb)
            });

            let (target_rect, next_maximized, next_restore) = if was_max || was_fs {
                let target = restore_rect
                    .filter(|r| r.width() >= 320 && r.height() >= 200)
                    .unwrap_or_else(|| compute_centered_window_rect(work_rect, 82, 100));
                (target, false, restore_rect)
            } else {
                let saved = current_rect.filter(|r| r.width() >= 320 && r.height() >= 200);
                (work_rect, true, saved.or(restore_rect))
            };

            win32::set_window_bounds(hwnd, target_rect, false);
            let want_rounded = !next_maximized;
            let scale = win32::get_window_scale_factor(hwnd);
            let win11 = win32::apply_corner_style(hwnd, &theme_mode, want_rounded, win11_hint);

            if tb_hwnd != 0 && win32::is_window_valid(tb_hwnd) {
                let tb_rect = compute_toolbar_rect(target_rect, expanded, scale);
                win32::position_toolbar_noactivate(tb_hwnd, tb_rect, false);
                win32::return_focus_to_moonlight_if_toolbar_focused(hwnd, tb_hwnd);
            }

            let (next_state, resize_ctrl) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.toolbar_state.maximized = next_maximized;
                guard.toolbar_state.fullscreen = false;
                guard.restore_rect = next_restore;
                guard.was_maximized_before_fullscreen = false;
                guard.win11_dwm_supported = Some(win11);
                (guard.toolbar_state.clone(), guard.resize_handles.clone())
            };
            if let Some(ctrl) = resize_ctrl {
                let cursor_near_border = win32::get_cursor_point()
                    .is_some_and(|(cx, cy)| is_cursor_near_resize_border(cx, cy, target_rect, scale));
                if next_maximized || !cursor_near_border {
                    ctrl.hide();
                } else {
                    ctrl.sync_visible(hwnd, tb_hwnd, target_rect, scale);
                }
            }

            let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &next_state);
            Ok(next_state)
        }
        #[cfg(not(windows))]
        {
            let next_state = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.toolbar_state.maximized = !guard.toolbar_state.maximized;
                guard.toolbar_state.fullscreen = false;
                guard.toolbar_state.clone()
            };
            let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &next_state);
            Ok(next_state)
        }
    }

    pub fn toggle_fullscreen<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<DesktopRemoteToolbarState, String> {
        #[cfg(windows)]
        {
            let (
                hwnd,
                tb_hwnd,
                expanded,
                was_max,
                was_fs,
                was_max_before_fs,
                restore_rect,
                theme_mode,
                win11_hint,
            ) = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (
                    guard.moonlight_hwnd,
                    guard.toolbar_hwnd,
                    guard.expanded || guard.toolbar_state.pinned,
                    guard.toolbar_state.maximized,
                    guard.toolbar_state.fullscreen,
                    guard.was_maximized_before_fullscreen,
                    guard.restore_rect,
                    guard.toolbar_state.theme_mode.clone(),
                    guard.win11_dwm_supported,
                )
            };

            if hwnd == 0 || !win32::is_window_valid(hwnd) {
                return Ok(self.toolbar_state());
            }

            let current_rect = win32::get_window_rect(hwnd);
            let (monitor_rect, work_rect) = win32::get_monitor_rects(hwnd).unwrap_or_else(|| {
                let vb = win32::get_virtual_screen_rect();
                (vb, vb)
            });

            let (target_rect, next_fs, next_max, next_restore, next_was_max_before_fs) = if was_fs {
                if was_max_before_fs {
                    (work_rect, false, true, restore_rect, false)
                } else {
                    let target = restore_rect
                        .filter(|r| r.width() >= 320 && r.height() >= 200)
                        .unwrap_or_else(|| compute_centered_window_rect(work_rect, 82, 100));
                    (target, false, false, restore_rect, false)
                }
            } else {
                let saved = if !was_max {
                    current_rect
                        .filter(|r| r.width() >= 320 && r.height() >= 200)
                        .or(restore_rect)
                } else {
                    restore_rect
                };
                (monitor_rect, true, false, saved, was_max)
            };

            // Ensure borderless chrome is present before restoring from native fullscreen
            if !next_fs {
                let cur_style = win32::get_window_style(hwnd);
                if has_native_chrome_style(cur_style) {
                    win32::set_window_style(hwnd, strip_native_chrome_style(cur_style));
                }
            }

            win32::set_window_bounds(hwnd, target_rect, next_fs);
            let want_rounded = !next_fs && !next_max;
            let scale = win32::get_window_scale_factor(hwnd);
            let win11 = win32::apply_corner_style(hwnd, &theme_mode, want_rounded, win11_hint);

            if tb_hwnd != 0 && win32::is_window_valid(tb_hwnd) {
                let tb_rect = compute_toolbar_rect(target_rect, expanded, scale);
                win32::position_toolbar_noactivate(tb_hwnd, tb_rect, false);
                win32::return_focus_to_moonlight_if_toolbar_focused(hwnd, tb_hwnd);
            }

            let (next_state, resize_ctrl) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.toolbar_state.fullscreen = next_fs;
                guard.toolbar_state.maximized = next_max;
                guard.restore_rect = next_restore;
                guard.was_maximized_before_fullscreen = next_was_max_before_fs;
                guard.win11_dwm_supported = Some(win11);
                (guard.toolbar_state.clone(), guard.resize_handles.clone())
            };
            if let Some(ctrl) = resize_ctrl {
                let cursor_near_border = win32::get_cursor_point()
                    .is_some_and(|(cx, cy)| is_cursor_near_resize_border(cx, cy, target_rect, scale));
                if next_fs || next_max || !cursor_near_border {
                    ctrl.hide();
                } else {
                    ctrl.sync_visible(hwnd, tb_hwnd, target_rect, scale);
                }
            }

            let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &next_state);
            Ok(next_state)
        }
        #[cfg(not(windows))]
        {
            let next_state = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.toolbar_state.fullscreen = !guard.toolbar_state.fullscreen;
                if guard.toolbar_state.fullscreen {
                    guard.toolbar_state.maximized = false;
                }
                guard.toolbar_state.clone()
            };
            let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &next_state);
            Ok(next_state)
        }
    }

    pub fn minimize_window(&self) -> Result<bool, String> {
        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd, resize_ctrl) = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (
                    guard.moonlight_hwnd,
                    guard.toolbar_hwnd,
                    guard.resize_handles.clone(),
                )
            };
            if let Some(ctrl) = resize_ctrl {
                ctrl.hide();
            }
            if tb_hwnd != 0 && win32::is_window_valid(tb_hwnd) {
                win32::hide_toolbar(tb_hwnd);
            }
            if hwnd != 0 && win32::is_window_valid(hwnd) {
                win32::minimize_window(hwnd);
                Ok(true)
            } else {
                Ok(false)
            }
        }
        #[cfg(not(windows))]
        {
            Ok(false)
        }
    }

    pub fn set_toolbar_pinned<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        pinned: bool,
    ) -> Result<DesktopRemoteToolbarState, String> {
        let next_state = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.toolbar_state.pinned = pinned;
            if pinned {
                guard.expanded = true;
            }
            guard.toolbar_state.clone()
        };

        if pinned {
            let _ = self.set_toolbar_expanded(true);
        }

        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd) = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (guard.moonlight_hwnd, guard.toolbar_hwnd)
            };
            if hwnd != 0 && tb_hwnd != 0 {
                win32::return_focus_to_moonlight_if_toolbar_focused(hwnd, tb_hwnd);
            }
        }

        let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &next_state);
        Ok(next_state)
    }

    pub fn set_toolbar_expanded(&self, expanded: bool) -> Result<bool, String> {
        #[cfg(windows)]
        {
            let (hwnd, tb_hwnd, effective_expanded) = {
                let mut guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let effective = expanded || guard.toolbar_state.pinned;
                guard.expanded = effective;
                (guard.moonlight_hwnd, guard.toolbar_hwnd, effective)
            };
            if hwnd != 0
                && tb_hwnd != 0
                && win32::is_window_valid(hwnd)
                && win32::is_window_valid(tb_hwnd)
            {
                if let Some(win_rect) = win32::get_window_rect(hwnd) {
                    let scale = win32::get_window_scale_factor(hwnd);
                    let tb_rect = compute_toolbar_rect(win_rect, effective_expanded, scale);
                    win32::position_toolbar_noactivate(tb_hwnd, tb_rect, false);
                }
                win32::return_focus_to_moonlight_if_toolbar_focused(hwnd, tb_hwnd);
            }
            Ok(effective_expanded)
        }
        #[cfg(not(windows))]
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let effective = expanded || guard.toolbar_state.pinned;
            guard.expanded = effective;
            Ok(effective)
        }
    }

    /// Restores the saved native Win32 style on the active Moonlight window when needed.
    #[allow(dead_code)]
    pub fn restore_original_window_style(&self) -> bool {
        #[cfg(windows)]
        {
            let saved = {
                let guard = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.orig_style
            };
            if let Some((hwnd, orig_style)) = saved {
                if hwnd != 0 && win32::is_window_valid(hwnd) {
                    win32::set_window_style(hwnd, orig_style);
                    win32::apply_frame_changed(hwnd);
                    return true;
                }
            }
            false
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::time::Duration;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    pub type HWND = isize;
    type HICON = isize;
    type HMONITOR = isize;
    type HMODULE = isize;
    type BOOL = i32;
    type LPARAM = isize;
    type WPARAM = usize;
    type LRESULT = isize;

    const GWL_STYLE: i32 = -16;
    const GWL_EXSTYLE: i32 = -20;
    const GW_OWNER: u32 = 4;
    const GCLP_HICON: i32 = -14;
    const GCLP_HICONSM: i32 = -34;

    const WS_CHILD: u32 = 0x4000_0000;
    const WS_EX_TOPMOST: u32 = 0x0000_0008;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;

    const HWND_TOP: HWND = 0;
    const HWND_TOPMOST: HWND = -1;

    const SW_HIDE: i32 = 0;
    const SW_MINIMIZE: i32 = 6;

    const WM_GETICON: u32 = 0x007F;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: WPARAM = 0;
    const ICON_BIG: WPARAM = 1;
    const ICON_SMALL2: WPARAM = 2;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;
    const WM_SETICON_TIMEOUT_MS: u32 = 200;

    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const SM_XVIRTUALSCREEN: i32 = 76;
    const SM_YVIRTUALSCREEN: i32 = 77;
    const SM_CXVIRTUALSCREEN: i32 = 78;
    const SM_CYVIRTUALSCREEN: i32 = 79;

    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWCP_ROUND: u32 = 2;
    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

    const IMAGE_ICON: u32 = 1;
    const LR_DEFAULTSIZE: u32 = 0x0040;
    const LR_SHARED: u32 = 0x8000;
    const IDI_APPLICATION_RES_ID: usize = 32512;

    const DRAG_VISIBILITY_GRACE_MS: u64 = 450;
    const TOOLBAR_READY_FALLBACK_MS: u64 = 350;

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    impl From<RECT> for ScreenRect {
        fn from(r: RECT) -> Self {
            Self {
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
            }
        }
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[allow(dead_code)]
    #[repr(C)]
    #[derive(Debug, Clone, Copy)]
    struct MONITORINFO {
        cb_size: u32,
        rc_monitor: RECT,
        rc_work: RECT,
        _dw_flags: u32,
    }

    impl Default for MONITORINFO {
        fn default() -> Self {
            Self {
                cb_size: std::mem::size_of::<MONITORINFO>() as u32,
                rc_monitor: RECT::default(),
                rc_work: RECT::default(),
                _dw_flags: 0,
            }
        }
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumWindows(
            lp_enum_func: unsafe extern "system" fn(HWND, LPARAM) -> BOOL,
            l_param: LPARAM,
        ) -> BOOL;
        fn GetWindowThreadProcessId(h_wnd: HWND, lpdw_process_id: *mut u32) -> u32;
        fn IsWindow(h_wnd: HWND) -> BOOL;
        fn IsWindowVisible(h_wnd: HWND) -> BOOL;
        fn IsIconic(h_wnd: HWND) -> BOOL;
        fn IsZoomed(h_wnd: HWND) -> BOOL;
        fn GetWindow(h_wnd: HWND, u_cmd: u32) -> HWND;
        fn GetWindowRect(h_wnd: HWND, lp_rect: *mut RECT) -> BOOL;
        fn GetClientRect(h_wnd: HWND, lp_rect: *mut RECT) -> BOOL;
        fn SetWindowPos(
            h_wnd: HWND,
            h_wnd_insert_after: HWND,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> BOOL;
        fn ShowWindow(h_wnd: HWND, n_cmd_show: i32) -> BOOL;
        fn ShowWindowAsync(h_wnd: HWND, n_cmd_show: i32) -> BOOL;
        fn SetWindowTextW(h_wnd: HWND, lp_string: *const u16) -> BOOL;
        fn SendMessageW(h_wnd: HWND, msg: u32, w_param: WPARAM, l_param: LPARAM) -> LRESULT;
        fn SendMessageTimeoutW(
            h_wnd: HWND,
            msg: u32,
            w_param: WPARAM,
            l_param: LPARAM,
            fu_flags: u32,
            u_timeout: u32,
            lpdw_result: *mut usize,
        ) -> LRESULT;
        fn GetForegroundWindow() -> HWND;
        fn SetForegroundWindow(h_wnd: HWND) -> BOOL;
        fn GetCursorPos(lp_point: *mut POINT) -> BOOL;
        fn WindowFromPoint(point: POINT) -> HWND;
        fn MonitorFromWindow(h_wnd: HWND, dw_flags: u32) -> HMONITOR;
        fn GetMonitorInfoW(h_monitor: HMONITOR, lpmi: *mut MONITORINFO) -> BOOL;
        fn GetSystemMetrics(n_index: i32) -> i32;
        fn GetClassNameW(h_wnd: HWND, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn LoadImageW(
            h_inst: HMODULE,
            name: *const u16,
            img_type: u32,
            cx: i32,
            cy: i32,
            fu_load: u32,
        ) -> isize;
    }

    #[cfg(target_pointer_width = "64")]
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetWindowLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
        fn SetWindowLongPtrW(h_wnd: HWND, n_index: i32, dw_new_long: isize) -> isize;
        fn GetClassLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
    }

    #[cfg(target_pointer_width = "32")]
    #[link(name = "user32")]
    unsafe extern "system" {
        #[link_name = "GetWindowLongW"]
        fn GetWindowLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
        #[link_name = "SetWindowLongW"]
        fn SetWindowLongPtrW(h_wnd: HWND, n_index: i32, dw_new_long: isize) -> isize;
        #[link_name = "GetClassLongW"]
        fn GetClassLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
    }

    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            h_wnd: HWND,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> HMODULE;
        fn GetProcAddress(h_module: HMODULE, lp_proc_name: *const u8) -> *const c_void;
    }

    pub fn is_window_valid(hwnd: HWND) -> bool {
        hwnd != 0 && unsafe { IsWindow(hwnd) != 0 }
    }

    fn is_window_visible(hwnd: HWND) -> bool {
        hwnd != 0 && unsafe { IsWindowVisible(hwnd) != 0 }
    }

    fn is_iconic(hwnd: HWND) -> bool {
        hwnd != 0 && unsafe { IsIconic(hwnd) != 0 }
    }

    fn is_zoomed(hwnd: HWND) -> bool {
        hwnd != 0 && unsafe { IsZoomed(hwnd) != 0 }
    }

    pub fn get_window_style(hwnd: HWND) -> u32 {
        unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) as u32 }
    }

    pub fn set_window_style(hwnd: HWND, style: u32) {
        unsafe {
            let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, (style as i32) as isize);
        }
    }

    pub fn apply_frame_changed(hwnd: HWND) {
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                0,
                0,
                0,
                0,
                0,
                SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOZORDER
                    | SWP_FRAMECHANGED
                    | SWP_NOACTIVATE
                    | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    pub fn get_window_rect(hwnd: HWND) -> Option<ScreenRect> {
        let mut rect = RECT::default();
        let ok = unsafe { GetWindowRect(hwnd, &mut rect) };
        if ok != 0 {
            let sr = ScreenRect::from(rect);
            if sr.is_valid() {
                return Some(sr);
            }
        }
        None
    }

    fn get_client_size(hwnd: HWND) -> Option<(i32, i32)> {
        let mut rect = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut rect) } != 0 {
            let w = rect.right.saturating_sub(rect.left);
            let h = rect.bottom.saturating_sub(rect.top);
            if w >= MIN_CANDIDATE_WINDOW_W && h >= MIN_CANDIDATE_WINDOW_H {
                return Some((w, h));
            }
        }
        None
    }

    pub fn get_monitor_rects(hwnd: HWND) -> Option<(ScreenRect, ScreenRect)> {
        unsafe {
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if monitor == 0 {
                return None;
            }
            let mut info = MONITORINFO::default();
            if GetMonitorInfoW(monitor, &mut info) != 0 {
                return Some((
                    ScreenRect::from(info.rc_monitor),
                    ScreenRect::from(info.rc_work),
                ));
            }
        }
        None
    }

    pub fn get_virtual_screen_rect() -> ScreenRect {
        unsafe {
            let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let w = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1280);
            let h = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(720);
            ScreenRect {
                left: x,
                top: y,
                right: x + w,
                bottom: y + h,
            }
        }
    }

    pub fn get_window_scale_factor(hwnd: HWND) -> f64 {
        type GetDpiForWindowFn = unsafe extern "system" fn(HWND) -> u32;
        static GET_DPI_FOR_WINDOW: OnceLock<Option<GetDpiForWindowFn>> = OnceLock::new();
        let func_opt = *GET_DPI_FOR_WINDOW.get_or_init(|| {
            const USER32_W: [u16; 11] = [
                b'u' as u16,
                b's' as u16,
                b'e' as u16,
                b'r' as u16,
                b'3' as u16,
                b'2' as u16,
                b'.' as u16,
                b'd' as u16,
                b'l' as u16,
                b'l' as u16,
                0,
            ];
            unsafe {
                let module = GetModuleHandleW(USER32_W.as_ptr());
                if module == 0 {
                    return None;
                }
                let proc_addr = GetProcAddress(module, b"GetDpiForWindow\0".as_ptr());
                if proc_addr.is_null() {
                    return None;
                }
                Some(std::mem::transmute::<*const c_void, GetDpiForWindowFn>(
                    proc_addr,
                ))
            }
        });
        let Some(func) = func_opt else {
            return 1.0;
        };
        let dpi = unsafe { func(hwnd) };
        if dpi >= 48 {
            (dpi as f64) / 96.0
        } else {
            1.0
        }
    }

    pub fn move_window_origin(hwnd: HWND, x: i32, y: i32) {
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                0,
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    pub fn set_window_bounds(hwnd: HWND, rect: ScreenRect, bring_top: bool) {
        let mut flags = SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_ASYNCWINDOWPOS;
        let insert_after = if bring_top {
            HWND_TOP
        } else {
            flags |= SWP_NOZORDER;
            0
        };
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                insert_after,
                rect.left,
                rect.top,
                rect.width().max(1),
                rect.height().max(1),
                flags,
            );
        }
    }

    pub fn minimize_window(hwnd: HWND) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
        }
    }

    pub fn hide_toolbar(tb_hwnd: HWND) {
        if tb_hwnd != 0 {
            unsafe {
                let _ = ShowWindowAsync(tb_hwnd, SW_HIDE);
            }
        }
    }

    /// Ensures the Moonlight streaming window keeps keyboard focus (so `--capture-system-keys always`
    /// keeps forwarding system shortcuts) if WebView2 ever briefly took foreground on click.
    pub fn return_focus_to_moonlight_if_toolbar_focused(moonlight_hwnd: HWND, tb_hwnd: HWND) {
        if moonlight_hwnd == 0 || tb_hwnd == 0 {
            return;
        }
        unsafe {
            if GetForegroundWindow() == tb_hwnd && IsWindow(moonlight_hwnd) != 0 {
                let _ = SetForegroundWindow(moonlight_hwnd);
            }
        }
    }

    pub fn position_toolbar_noactivate(tb_hwnd: HWND, rect: ScreenRect, show: bool) {
        let mut flags = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS;
        if show {
            flags |= SWP_SHOWWINDOW;
        }
        unsafe {
            let _ = SetWindowPos(
                tb_hwnd,
                HWND_TOPMOST,
                rect.left,
                rect.top,
                rect.width().max(1),
                rect.height().max(1),
                flags,
            );
        }
    }

    fn apply_toolbar_noactivate_exstyle(tb_hwnd: HWND) {
        unsafe {
            let ex = GetWindowLongPtrW(tb_hwnd, GWL_EXSTYLE) as u32;
            let next_ex = ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
            let _ = SetWindowLongPtrW(tb_hwnd, GWL_EXSTYLE, (next_ex as i32) as isize);
            let _ = SetWindowPos(
                tb_hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOACTIVATE
                    | SWP_FRAMECHANGED
                    | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    fn set_window_title(hwnd: HWND, title: &str) {
        let wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let _ = SetWindowTextW(hwnd, wide.as_ptr());
        }
    }

    fn sync_catlink_icons(target_hwnd: HWND, main_hwnd: Option<HWND>) {
        let mut big_icon: HICON = 0;
        let mut small_icon: HICON = 0;

        unsafe {
            if let Some(mh) = main_hwnd.filter(|h| *h != 0) {
                big_icon = SendMessageW(mh, WM_GETICON, ICON_BIG, 0);
                if big_icon == 0 {
                    big_icon = GetClassLongPtrW(mh, GCLP_HICON);
                }
                small_icon = SendMessageW(mh, WM_GETICON, ICON_SMALL, 0);
                if small_icon == 0 {
                    small_icon = SendMessageW(mh, WM_GETICON, ICON_SMALL2, 0);
                }
                if small_icon == 0 {
                    small_icon = GetClassLongPtrW(mh, GCLP_HICONSM);
                }
            }

            if big_icon == 0 || small_icon == 0 {
                let exe_module = GetModuleHandleW(std::ptr::null());
                if exe_module != 0 {
                    let loaded = LoadImageW(
                        exe_module,
                        IDI_APPLICATION_RES_ID as *const u16,
                        IMAGE_ICON,
                        0,
                        0,
                        LR_DEFAULTSIZE | LR_SHARED,
                    );
                    if loaded != 0 {
                        if big_icon == 0 {
                            big_icon = loaded;
                        }
                        if small_icon == 0 {
                            small_icon = loaded;
                        }
                    }
                }
            }

            if big_icon == 0 {
                big_icon = small_icon;
            }
            if small_icon == 0 {
                small_icon = big_icon;
            }

            if big_icon != 0 {
                let mut result: usize = 0;
                let _ = SendMessageTimeoutW(
                    target_hwnd,
                    WM_SETICON,
                    ICON_BIG,
                    big_icon,
                    SMTO_ABORTIFHUNG,
                    WM_SETICON_TIMEOUT_MS,
                    &mut result,
                );
            }
            if small_icon != 0 {
                let mut result: usize = 0;
                let _ = SendMessageTimeoutW(
                    target_hwnd,
                    WM_SETICON,
                    ICON_SMALL,
                    small_icon,
                    SMTO_ABORTIFHUNG,
                    WM_SETICON_TIMEOUT_MS,
                    &mut result,
                );
            }
        }
    }

    /// Applies Win11 DWM rounded corners, theme accent border color, and immersive dark mode.
    /// Returns `true` when `DWMWA_WINDOW_CORNER_PREFERENCE` succeeded (Windows 11+).
    pub fn apply_win11_dwm_chrome(hwnd: HWND, theme_mode: &str, want_rounded: bool) -> bool {
        let dark_val: BOOL = if theme_uses_dark_mode(theme_mode) {
            1
        } else {
            0
        };
        let corner_pref: u32 = if want_rounded {
            DWMWCP_ROUND
        } else {
            DWMWCP_DONOTROUND
        };
        let border_color: u32 = if want_rounded {
            theme_border_colorref(theme_mode)
        } else {
            DWMWA_COLOR_NONE
        };

        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&dark_val as *const BOOL).cast::<c_void>(),
                std::mem::size_of::<BOOL>() as u32,
            );
            let hr = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&corner_pref as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
            if hr == 0 {
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_BORDER_COLOR,
                    (&border_color as *const u32).cast::<c_void>(),
                    std::mem::size_of::<u32>() as u32,
                );
                true
            } else {
                false
            }
        }
    }

    /// Applies zero-overhead native Win11 DWM rounded corners; on Win10 intentionally skips
    /// GDI `SetWindowRgn` clipping so Moonlight's D3D11 SwapChain keeps hardware MPO / Direct Flip.
    pub fn apply_corner_style(
        hwnd: HWND,
        theme_mode: &str,
        want_rounded: bool,
        win11_hint: Option<bool>,
    ) -> bool {
        match win11_hint {
            Some(true) => {
                apply_win11_dwm_chrome(hwnd, theme_mode, want_rounded);
                true
            }
            Some(false) => false,
            None => apply_win11_dwm_chrome(hwnd, theme_mode, want_rounded),
        }
    }

    struct EnumSearchCtx {
        target_pid: u32,
        foreground: HWND,
        best_hwnd: HWND,
        best_score: (bool, i64),
    }

    unsafe extern "system" fn enum_moonlight_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if lparam == 0 {
            return 0;
        }
        unsafe {
            let ctx = &mut *(lparam as *mut EnumSearchCtx);
            let mut pid: u32 = 0;
            let _ = GetWindowThreadProcessId(hwnd, &mut pid);
            if pid != ctx.target_pid {
                return 1;
            }
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            if GetWindow(hwnd, GW_OWNER) != 0 {
                return 1;
            }
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            if (style & WS_CHILD) != 0 {
                return 1;
            }
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if (ex_style & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) != 0 {
                return 1;
            }

            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return 1;
            }
            let w = rect.right.saturating_sub(rect.left);
            let h = rect.bottom.saturating_sub(rect.top);
            if w < MIN_CANDIDATE_WINDOW_W || h < MIN_CANDIDATE_WINDOW_H {
                return 1;
            }

            let mut cls_buf = [0u16; 96];
            let cls_len = GetClassNameW(hwnd, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
            if cls_len > 0 {
                let cls_lower =
                    String::from_utf16_lossy(&cls_buf[..(cls_len as usize)]).to_ascii_lowercase();
                if cls_lower.contains("tooltip")
                    || cls_lower.contains("popup")
                    || cls_lower.contains("ime")
                {
                    return 1;
                }
            }

            let area = i64::from(w) * i64::from(h);
            let score = (hwnd == ctx.foreground, area);
            if ctx.best_hwnd == 0 || score > ctx.best_score {
                ctx.best_hwnd = hwnd;
                ctx.best_score = score;
            }
            1
        }
    }

    fn find_moonlight_main_window(child_pid: u32) -> Option<HWND> {
        let mut ctx = EnumSearchCtx {
            target_pid: child_pid,
            foreground: unsafe { GetForegroundWindow() },
            best_hwnd: 0,
            best_score: (false, 0),
        };
        unsafe {
            let _ = EnumWindows(
                enum_moonlight_windows_proc,
                (&mut ctx as *mut EnumSearchCtx) as LPARAM,
            );
        }
        if ctx.best_hwnd != 0 {
            Some(ctx.best_hwnd)
        } else {
            None
        }
    }

    pub fn get_cursor_point() -> Option<(i32, i32)> {
        let mut pt = POINT::default();
        if unsafe { GetCursorPos(&mut pt) } != 0 {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }

    /// Returns true when the cursor sits inside the top grab zone of an unobstructed Moonlight
    /// window, so users can grab and move the remote window directly without first clicking
    /// inside the remote desktop canvas.
    fn is_cursor_hovering_unobstructed_top_strip(
        cx: i32,
        cy: i32,
        win_rect: ScreenRect,
        scale: f64,
        moonlight_hwnd: HWND,
        toolbar_hwnd: HWND,
    ) -> bool {
        let strip_h = (36.0 * scale.clamp(0.5, 4.0)).round() as i32;
        let in_strip = cx >= win_rect.left
            && cx <= win_rect.right
            && cy >= win_rect.top.saturating_sub(4)
            && cy <= win_rect.top.saturating_add(strip_h);
        if !in_strip {
            return false;
        }
        let hit = unsafe { WindowFromPoint(POINT { x: cx, y: cy }) };
        hit == moonlight_hwnd || (toolbar_hwnd != 0 && hit == toolbar_hwnd)
    }

    fn get_main_window_hwnd<R: Runtime>(app: &AppHandle<R>) -> Option<HWND> {
        app.get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .filter(|h| *h != 0)
    }

    fn create_or_reuse_toolbar_window<R: Runtime>(app: &AppHandle<R>) -> Option<HWND> {
        if let Some(existing) = app.get_webview_window(REMOTE_TOOLBAR_LABEL) {
            if let Ok(raw) = existing.hwnd() {
                let tb_hwnd = raw.0 as isize;
                if tb_hwnd != 0 {
                    apply_toolbar_noactivate_exstyle(tb_hwnd);
                    return Some(tb_hwnd);
                }
            }
            let _ = existing.destroy();
        }

        let built = WebviewWindowBuilder::new(
            app,
            REMOTE_TOOLBAR_LABEL,
            WebviewUrl::App("index.html".into()),
        )
        .title("CatLink Remote Toolbar")
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .no_redirection_bitmap(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .inner_size(TOOLBAR_EXPANDED_LOGICAL_W, TOOLBAR_EXPANDED_LOGICAL_H)
        .initialization_script(
            "try{document.documentElement.dataset.transparentOverlay='true';}catch(e){}window.__CATLINK_VIEW__='remote-toolbar';document.addEventListener('DOMContentLoaded',function(){try{document.documentElement.dataset.transparentOverlay='true';}catch(e){}});",
        )
        .build()
        .ok()?;

        let tb_hwnd = built.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0);
        if tb_hwnd != 0 {
            apply_toolbar_noactivate_exstyle(tb_hwnd);
            Some(tb_hwnd)
        } else {
            let _ = built.destroy();
            None
        }
    }

    async fn wait_stop_true(rx: &mut watch::Receiver<bool>) {
        loop {
            if *rx.borrow_and_update() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    pub async fn run_tracking_loop<R: Runtime>(
        app: AppHandle<R>,
        shared: Arc<StdMutex<ChromeInner>>,
        generation: u64,
        tracking_epoch: u64,
        child_pid: u32,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        let mut first_tick = true;
        let mut next_interval_ms: u64 = select_tracking_interval_ms(false, false);

        let mut active_hwnd: HWND = 0;
        let mut toolbar_hwnd: HWND = 0;
        let mut toolbar_created_at: Option<std::time::Instant> = None;
        let mut toolbar_creation_failed = false;
        let mut toolbar_visible = false;
        let mut last_toolbar_rect: Option<ScreenRect> = None;
        let mut resize_ctrl: Option<crate::desktop_remote::resize_handles::ResizeHandlesController> = None;
        let mut resize_spawn_failed = false;
        let mut styled_hwnd: HWND = 0;
        let mut last_applied_rounded: Option<bool> = None;
        let mut last_applied_theme = String::new();

        loop {
            if first_tick {
                first_tick = false;
            } else {
                tokio::select! {
                    biased;
                    _ = wait_stop_true(&mut stop_rx) => break,
                    _ = tokio::time::sleep(Duration::from_millis(next_interval_ms)) => {}
                }
            }

            if *stop_rx.borrow() {
                break;
            }

            // Confirm we are still the active generation before touching any window
            let (
                device_name,
                theme_mode,
                expanded,
                toolbar_ready,
                cur_fs,
                cur_max,
                win11_hint,
                is_dragging,
                recently_dragged,
                is_resizing,
                recently_resized,
            ) = {
                let guard = shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                    break;
                }
                let dragged = guard.dragging
                    || guard
                        .last_drag_instant
                        .is_some_and(|t| t.elapsed() < Duration::from_millis(DRAG_VISIBILITY_GRACE_MS));
                let resized = guard.resizing
                    || guard
                        .last_resize_instant
                        .is_some_and(|t| t.elapsed() < Duration::from_millis(DRAG_VISIBILITY_GRACE_MS));
                (
                    guard.toolbar_state.device_name.clone(),
                    guard.toolbar_state.theme_mode.clone(),
                    guard.expanded || guard.toolbar_state.pinned,
                    guard.toolbar_ready,
                    guard.toolbar_state.fullscreen,
                    guard.toolbar_state.maximized,
                    guard.win11_dwm_supported,
                    guard.dragging,
                    dragged,
                    guard.resizing,
                    resized,
                )
            };

            // 1. Discover the top-level Moonlight window when missing, invalid, hidden/replaced,
            //    or when another visible top-level window of `child_pid` becomes foreground
            //    (e.g. Moonlight transitioning from its Qt launcher window to the SDL2 stream window).
            let fg_probe = unsafe { GetForegroundWindow() };
            let fg_belongs_to_child = if fg_probe != 0
                && fg_probe != active_hwnd
                && fg_probe != toolbar_hwnd
                && is_window_visible(fg_probe)
            {
                let mut fg_pid: u32 = 0;
                unsafe {
                    let _ = GetWindowThreadProcessId(fg_probe, &mut fg_pid);
                }
                fg_pid == child_pid
            } else {
                false
            };

            let need_discover = active_hwnd == 0
                || !is_window_valid(active_hwnd)
                || (!is_window_visible(active_hwnd) && !is_iconic(active_hwnd))
                || fg_belongs_to_child;

            if need_discover {
                if let Some(found) = find_moonlight_main_window(child_pid) {
                    if found != active_hwnd {
                        active_hwnd = found;
                        styled_hwnd = 0;
                        last_applied_rounded = None;
                        last_toolbar_rect = None;
                        let mut guard = shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                            break;
                        }
                        guard.moonlight_hwnd = active_hwnd;
                    }
                } else if active_hwnd != 0 && !is_window_valid(active_hwnd) {
                    active_hwnd = 0;
                    styled_hwnd = 0;
                    last_applied_rounded = None;
                    if let Some(ctrl) = resize_ctrl.as_ref() {
                        ctrl.hide();
                    }
                    if toolbar_visible && toolbar_hwnd != 0 {
                        hide_toolbar(toolbar_hwnd);
                        toolbar_visible = false;
                    }
                    let mut guard = shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.generation == generation && guard.tracking_epoch == tracking_epoch {
                        guard.moonlight_hwnd = 0;
                    }
                    next_interval_ms = select_tracking_interval_ms(false, false);
                    continue;
                }
            }

            if active_hwnd == 0 || !is_window_valid(active_hwnd) {
                next_interval_ms = select_tracking_interval_ms(false, false);
                continue;
            }

            // Hide toolbar and resize handles immediately when Moonlight is minimized or hidden
            if is_iconic(active_hwnd) || !is_window_visible(active_hwnd) {
                if let Some(ctrl) = resize_ctrl.as_ref() {
                    ctrl.hide();
                }
                if toolbar_visible && toolbar_hwnd != 0 {
                    hide_toolbar(toolbar_hwnd);
                    toolbar_visible = false;
                }
                next_interval_ms = select_tracking_interval_ms(true, false);
                continue;
            }

            let Some(mut win_rect) = get_window_rect(active_hwnd) else {
                continue;
            };
            let (mon_rect, work_rect) = get_monitor_rects(active_hwnd).unwrap_or((win_rect, win_rect));
            let (mut is_fs, mut is_max) = resolve_tracked_fullscreen_and_maximized(
                win_rect,
                mon_rect,
                work_rect,
                cur_fs,
                cur_max,
                is_zoomed(active_hwnd),
            );
            let mut want_rounded = !is_fs && !is_max;
            let scale = get_window_scale_factor(active_hwnd);

            // 2. Strip native title bar/thick frame (when windowed), preserve exact client aspect,
            //    brand title & sync CatLink icon
            let cur_style = get_window_style(active_hwnd);
            if styled_hwnd != active_hwnd || (!is_fs && has_native_chrome_style(cur_style)) {
                if !is_fs && has_native_chrome_style(cur_style) {
                    let measured_client = if !is_max {
                        get_client_size(active_hwnd)
                    } else {
                        None
                    };
                    {
                        let mut guard = shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.generation == generation
                            && guard.tracking_epoch == tracking_epoch
                            && guard.orig_style.is_none_or(|(h, _)| h != active_hwnd)
                        {
                            guard.orig_style = Some((active_hwnd, cur_style));
                        }
                    }
                    set_window_style(active_hwnd, strip_native_chrome_style(cur_style));
                    if let Some((cw, ch)) = measured_client {
                        let adjusted = compute_stripped_client_window_rect(cw, ch, work_rect);
                        set_window_bounds(active_hwnd, adjusted, false);
                        win_rect = adjusted;
                        let (next_fs, next_max) = resolve_tracked_fullscreen_and_maximized(
                            win_rect,
                            mon_rect,
                            work_rect,
                            cur_fs,
                            cur_max,
                            is_zoomed(active_hwnd),
                        );
                        is_fs = next_fs;
                        is_max = next_max;
                        want_rounded = !is_fs && !is_max;
                    } else {
                        apply_frame_changed(active_hwnd);
                    }
                }
                set_window_title(active_hwnd, &format_remote_window_title(&device_name));
                sync_catlink_icons(active_hwnd, get_main_window_hwnd(&app));
                styled_hwnd = active_hwnd;
                last_applied_rounded = None;
            }

            // 3. Apply native Win11 DWM rounded corners + theme border (skip GDI clipping on Win10 to preserve MPO)
            let need_corner_update = match win11_hint {
                Some(true) => {
                    last_applied_rounded != Some(want_rounded) || last_applied_theme != theme_mode
                }
                Some(false) => false,
                None => true,
            };

            if need_corner_update {
                let win11 = apply_corner_style(active_hwnd, &theme_mode, want_rounded, win11_hint);
                last_applied_rounded = Some(want_rounded);
                last_applied_theme = theme_mode.clone();

                let mut guard = shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                    break;
                }
                guard.win11_dwm_supported = Some(win11);
            }

            // Emit state update if detected maximized/fullscreen geometry changed externally
            if is_fs != cur_fs || is_max != cur_max {
                let emitted_state = {
                    let mut guard = shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                        break;
                    }
                    guard.toolbar_state.fullscreen = is_fs;
                    guard.toolbar_state.maximized = is_max;
                    guard.toolbar_state.clone()
                };
                let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &emitted_state);
            }

            // 4a. Lazily spawn the dedicated Win32 transparent 8-edge resize handles controller
            if resize_ctrl.is_none() && !resize_spawn_failed {
                let shared_start = Arc::clone(&shared);
                let shared_end = Arc::clone(&shared);
                let callbacks = crate::desktop_remote::resize_handles::ResizeCallbacks {
                    on_resize_start: Arc::new(move || {
                        let mut guard = shared_start
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.generation == generation && guard.tracking_epoch == tracking_epoch {
                            guard.resizing = true;
                            guard.last_resize_instant = Some(std::time::Instant::now());
                        }
                    }),
                    on_resize_end: Arc::new(move |final_rect| {
                        let snap = {
                            let mut guard = shared_end
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                                return;
                            }
                            guard.resizing = false;
                            guard.last_resize_instant = Some(std::time::Instant::now());
                            if let Some(r) = final_rect {
                                if !guard.toolbar_state.maximized
                                    && !guard.toolbar_state.fullscreen
                                    && r.width() >= 320
                                    && r.height() >= 200
                                {
                                    guard.restore_rect = Some(r);
                                }
                            }
                            (
                                guard.moonlight_hwnd,
                                guard.toolbar_hwnd,
                                guard.expanded || guard.toolbar_state.pinned,
                            )
                        };
                        let Some(rect) = final_rect else {
                            return;
                        };
                        let (hwnd, tb_hwnd, exp) = snap;
                        if hwnd == 0 || !is_window_valid(hwnd) {
                            return;
                        }
                        if tb_hwnd != 0 && is_window_valid(tb_hwnd) {
                            let s = get_window_scale_factor(hwnd);
                            let tb_rect = compute_toolbar_rect(rect, exp, s);
                            position_toolbar_noactivate(tb_hwnd, tb_rect, false);
                        }
                    }),
                };
                if let Some(ctrl) = crate::desktop_remote::resize_handles::ResizeHandlesController::spawn(callbacks) {
                    if *stop_rx.borrow() {
                        ctrl.shutdown();
                        break;
                    }
                    let still_current = {
                        let mut guard = shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.generation == generation && guard.tracking_epoch == tracking_epoch {
                            guard.resize_handles = Some(ctrl.clone());
                            true
                        } else {
                            false
                        }
                    };
                    if !still_current {
                        ctrl.shutdown();
                        break;
                    }
                    resize_ctrl = Some(ctrl);
                } else {
                    resize_spawn_failed = true;
                }
            }

            // 4. Lazily create the transparent non-activating floating toolbar overlay
            if toolbar_hwnd == 0 && !toolbar_creation_failed {
                if let Some(tb) = create_or_reuse_toolbar_window(&app) {
                    if *stop_rx.borrow() {
                        destroy_remote_toolbar(&app);
                        break;
                    }
                    toolbar_hwnd = tb;
                    toolbar_created_at = Some(std::time::Instant::now());
                    let init_state = {
                        let mut guard = shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.generation != generation || guard.tracking_epoch != tracking_epoch {
                            drop(guard);
                            destroy_remote_toolbar(&app);
                            break;
                        }
                        guard.toolbar_hwnd = tb;
                        guard.toolbar_state.clone()
                    };
                    let _ = app.emit(DESKTOP_REMOTE_TOOLBAR_STATE_EVENT, &init_state);
                } else {
                    toolbar_creation_failed = true;
                }
            }

            if toolbar_hwnd == 0 || !is_window_valid(toolbar_hwnd) {
                toolbar_hwnd = 0;
                toolbar_created_at = None;
                toolbar_visible = false;
                let mut guard = shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.generation == generation && guard.tracking_epoch == tracking_epoch {
                    guard.toolbar_hwnd = 0;
                    guard.toolbar_ready = false;
                }
                drop(guard);
                if let Some(ctrl) = resize_ctrl.as_ref() {
                    let fg_no_tb = unsafe { GetForegroundWindow() };
                    let fg_is_handle = ctrl.owns_hwnd(fg_no_tb);
                    let cursor_near_border = get_cursor_point()
                        .is_some_and(|(cx, cy)| is_cursor_near_resize_border(cx, cy, win_rect, scale));
                    if !is_fs
                        && !is_max
                        && !is_dragging
                        && (is_resizing
                            || recently_resized
                            || fg_is_handle
                            || (fg_no_tb == active_hwnd && cursor_near_border))
                    {
                        ctrl.sync_visible(active_hwnd, 0, win_rect, scale);
                    } else {
                        ctrl.hide();
                    }
                    next_interval_ms = select_tracking_interval_ms(
                        true,
                        fg_no_tb == active_hwnd || fg_is_handle || is_resizing || recently_resized,
                    );
                } else {
                    next_interval_ms = select_tracking_interval_ms(true, false);
                }
                continue;
            }

            // 5. Follow Moonlight foreground & unobstructed top-strip cursor strictly so toolbar
            //    and handles never float over occluding apps yet remain effortless to grab & move.
            let fg = unsafe { GetForegroundWindow() };
            let fg_is_resize_handle = resize_ctrl.as_ref().is_some_and(|c| c.owns_hwnd(fg));
            let tb_target_rect = compute_toolbar_rect(win_rect, expanded, scale);
            let cursor_pt = get_cursor_point();
            let cursor_near_toolbar = cursor_pt.is_some_and(|(cx, cy)| {
                let probe_rect = last_toolbar_rect.unwrap_or(tb_target_rect);
                probe_rect.contains_point_with_margin(cx, cy, 8)
            });
            let cursor_near_border = cursor_pt
                .is_some_and(|(cx, cy)| is_cursor_near_resize_border(cx, cy, win_rect, scale));
            let cursor_hovering_top_strip = cursor_pt.is_some_and(|(cx, cy)| {
                is_cursor_hovering_unobstructed_top_strip(
                    cx,
                    cy,
                    win_rect,
                    scale,
                    active_hwnd,
                    toolbar_hwnd,
                )
            });
            let should_show = fg == active_hwnd
                || fg == toolbar_hwnd
                || fg_is_resize_handle
                || recently_dragged
                || recently_resized
                || cursor_hovering_top_strip
                || (toolbar_visible && cursor_near_toolbar);
            let ready_to_show = toolbar_ready
                || toolbar_created_at
                    .is_some_and(|t| t.elapsed() >= Duration::from_millis(TOOLBAR_READY_FALLBACK_MS));

            if should_show && ready_to_show {
                if !toolbar_visible || last_toolbar_rect != Some(tb_target_rect) {
                    position_toolbar_noactivate(toolbar_hwnd, tb_target_rect, !toolbar_visible);
                    toolbar_visible = true;
                    last_toolbar_rect = Some(tb_target_rect);
                }
            } else if toolbar_visible {
                hide_toolbar(toolbar_hwnd);
                toolbar_visible = false;
            }

            if let Some(ctrl) = resize_ctrl.as_ref() {
                let can_show_handles = !is_fs
                    && !is_max
                    && !is_dragging
                    && (is_resizing
                        || recently_resized
                        || fg_is_resize_handle
                        || ((fg == active_hwnd || fg == toolbar_hwnd) && cursor_near_border));
                if can_show_handles {
                    ctrl.sync_visible(active_hwnd, toolbar_hwnd, win_rect, scale);
                } else {
                    ctrl.hide();
                }
            }

            next_interval_ms = select_tracking_interval_ms(
                true,
                should_show || is_dragging || is_resizing || cursor_near_border,
            );
        }

        // Deterministic cleanup ONLY if BOTH generation and tracking_epoch still match
        // (prevents a GPU-TDR-stalled old tracking loop from destroying a retried toolbar).
        let (should_destroy, stored_resize) = {
            let mut guard = shared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.generation == generation && guard.tracking_epoch == tracking_epoch {
                guard.moonlight_hwnd = 0;
                guard.toolbar_hwnd = 0;
                guard.toolbar_ready = false;
                guard.dragging = false;
                guard.drag_start_cursor = None;
                guard.drag_start_win_rect = None;
                guard.resizing = false;
                guard.last_resize_instant = None;
                guard.stop_tx = None;
                guard.destroy_cb = None;
                (true, guard.resize_handles.take())
            } else {
                (false, None)
            }
        };
        if let Some(ctrl) = resize_ctrl.take() {
            ctrl.shutdown();
        }
        if let Some(ctrl) = stored_resize {
            ctrl.shutdown();
        }
        if should_destroy {
            if toolbar_hwnd != 0 {
                hide_toolbar(toolbar_hwnd);
            }
            destroy_remote_toolbar(&app);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_window_title_formatting_handles_normal_and_blank_names() {
        assert_eq!(
            format_remote_window_title("Workstation-A"),
            "猫猫连线 · 远程桌面 — Workstation-A"
        );
        assert_eq!(
            format_remote_window_title("  Studio PC  "),
            "猫猫连线 · 远程桌面 — Studio PC"
        );
        assert_eq!(
            format_remote_window_title("   "),
            "猫猫连线 · 远程桌面 — 远程主机"
        );
    }

    #[test]
    fn theme_border_colorref_and_dark_mode_match_catlink_palette() {
        assert_eq!(normalize_theme_mode(Some("light")), "light");
        assert_eq!(normalize_theme_mode(Some("WARM-DARK")), "warm-dark");
        assert_eq!(normalize_theme_mode(Some("midnight-blue")), "midnight-blue");
        assert_eq!(normalize_theme_mode(None), "midnight-blue");

        // COLORREF byte order is 0x00BBGGRR
        assert_eq!(theme_border_colorref("light"), 0x00F4_9B2F);
        assert_eq!(theme_border_colorref("warm-dark"), 0x005E_B0EB);
        assert_eq!(theme_border_colorref("midnight-blue"), 0x00FA_C85A);
        assert_eq!(theme_border_colorref("unknown"), 0x00FA_C85A);

        assert!(!theme_uses_dark_mode("light"));
        assert!(theme_uses_dark_mode("warm-dark"));
        assert!(theme_uses_dark_mode("midnight-blue"));
    }

    #[test]
    fn strip_native_chrome_removes_caption_and_thickframe_idempotently() {
        // Standard overlapped window style: WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_VISIBLE
        let standard_overlapped = WS_CAPTION
            | WS_SYSMENU
            | WS_THICKFRAME
            | WS_MINIMIZEBOX
            | WS_MAXIMIZEBOX
            | WS_VISIBLE;
        assert!(has_native_chrome_style(standard_overlapped));

        let stripped = strip_native_chrome_style(standard_overlapped);
        assert!(!has_native_chrome_style(stripped));
        assert_eq!(stripped & WS_CAPTION, 0);
        assert_eq!(stripped & WS_THICKFRAME, 0);
        assert_eq!(stripped & WS_BORDER, 0);
        assert_eq!(stripped & WS_DLGFRAME, 0);

        assert_ne!(stripped & WS_POPUP, 0);
        assert_ne!(stripped & WS_MINIMIZEBOX, 0);
        assert_ne!(stripped & WS_MAXIMIZEBOX, 0);
        assert_ne!(stripped & WS_SYSMENU, 0);
        assert_ne!(stripped & WS_VISIBLE, 0);
        assert_ne!(stripped & WS_CLIPCHILDREN, 0);
        assert_ne!(stripped & WS_CLIPSIBLINGS, 0);

        // Stripping twice produces the exact same style bitmask
        assert_eq!(strip_native_chrome_style(stripped), stripped);
    }

    #[test]
    fn centered_window_and_drag_clamp_keep_toolbar_reachable_on_multimonitor() {
        let primary_work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        let centered = compute_centered_window_rect(primary_work, 82, 100);
        assert_eq!(centered.width(), (2560 * 82) / 100);
        assert_eq!(centered.height(), (1392 * 82) / 100);
        assert_eq!(centered.left, (2560 - centered.width()) / 2);
        assert_eq!(centered.top, (1392 - centered.height()) / 2);

        // Multi-monitor virtual bounds with secondary monitor to the left (-1920..2560)
        let virtual_bounds = ScreenRect {
            left: -1920,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        let cur = ScreenRect {
            left: 200,
            top: 100,
            right: 1800,
            bottom: 1000,
        };

        // Attempting to drag way above top edge clamps to top >= 0 so capsule never disappears
        let (x_top, y_top) = clamp_moved_window_origin(cur, 40, -500, virtual_bounds, 0);
        assert_eq!(x_top, 240);
        assert_eq!(y_top, 0);

        // Dragging onto left secondary monitor works cleanly within bounds
        let (x_left, y_left) = clamp_moved_window_origin(cur, -1500, 50, virtual_bounds, 0);
        assert_eq!(x_left, -1300);
        assert_eq!(y_left, 150);

        // Dragging completely off the far right edge retains at least 120px reachable
        let (x_far_right, _) = clamp_moved_window_origin(cur, 5000, 0, virtual_bounds, 0);
        assert_eq!(x_far_right, 2560 - 120);

        // Dragging way below bottom retains at least 72px near the bottom edge
        let (_, y_far_bottom) = clamp_moved_window_origin(cur, 0, 5000, virtual_bounds, 0);
        assert_eq!(y_far_bottom, 1440 - 72);
    }

    #[test]
    fn toolbar_capsule_rect_centers_horizontally_in_collapsed_and_expanded_modes() {
        let win = ScreenRect {
            left: 100,
            top: 60,
            right: 1700,
            bottom: 960,
        };

        // 100% DPI
        let collapsed = compute_toolbar_rect(win, false, 1.0);
        assert_eq!(collapsed.width(), 144);
        assert_eq!(collapsed.height(), 20);
        assert_eq!(collapsed.top, 60 + 2);
        assert_eq!(collapsed.left, 100 + (1600 - 144) / 2);

        let expanded = compute_toolbar_rect(win, true, 1.0);
        assert_eq!(expanded.width(), 480);
        assert_eq!(expanded.height(), 50);
        assert_eq!(expanded.top, 60 + 6);
        assert_eq!(expanded.left, 100 + (1600 - 480) / 2);

        // 150% DPI scaling
        let collapsed_hidpi = compute_toolbar_rect(win, false, 1.5);
        assert_eq!(collapsed_hidpi.width(), 216);
        assert_eq!(collapsed_hidpi.height(), 30);
        assert_eq!(collapsed_hidpi.top, 60 + 3);
        assert_eq!(collapsed_hidpi.left, 100 + (1600 - 216) / 2);

        let expanded_hidpi = compute_toolbar_rect(win, true, 1.5);
        assert_eq!(expanded_hidpi.width(), 720);
        assert_eq!(expanded_hidpi.height(), 75);
        assert_eq!(expanded_hidpi.top, 60 + 9);
        assert_eq!(expanded_hidpi.left, 100 + (1600 - 720) / 2);

        // Win10 round corner diameter scales cleanly with DPI
        assert_eq!(compute_win10_round_diameter(1.0), 20);
        assert_eq!(compute_win10_round_diameter(1.5), 30);
    }

    #[test]
    fn fullscreen_and_maximized_rect_coverage_detection() {
        let monitor = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };

        // Exact monitor fullscreen
        assert!(is_rect_covering(monitor, monitor, 4));
        // Maximized work area covers work but not full monitor (48px taskbar gap > 4px tolerance)
        assert!(!is_rect_covering(work, monitor, 4));
        assert!(is_rect_covering(work, work, 4));

        // Normal centered window covers neither
        let normal = compute_centered_window_rect(work, 82, 100);
        assert!(!is_rect_covering(normal, monitor, 4));
        assert!(!is_rect_covering(normal, work, 4));

        // Auto-hidden taskbar makes rcWork nearly equal to rcMonitor (2px diff):
        // explicit maximize must stay maximized instead of flipping into fullscreen
        let auto_hide_work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1438,
        };
        assert_eq!(
            detect_window_fullscreen_and_maximized(auto_hide_work, monitor, auto_hide_work, false, true),
            (false, true)
        );
        // Explicit fullscreen stays fullscreen under auto-hidden taskbar
        assert_eq!(
            detect_window_fullscreen_and_maximized(monitor, monitor, auto_hide_work, true, false),
            (true, false)
        );
    }

    #[test]
    fn stripped_client_window_rect_preserves_client_size_and_clamps_to_work_area() {
        let work_qhd = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        // 1920x1080 client area fits inside 2560x1392 work area: exact 1920x1080 centered
        let fitted = compute_stripped_client_window_rect(1920, 1080, work_qhd);
        assert_eq!(fitted.width(), 1920);
        assert_eq!(fitted.height(), 1080);
        assert_eq!(fitted.left, (2560 - 1920) / 2);
        assert_eq!(fitted.top, (1392 - 1080) / 2);

        // 1920x1080 client area on 1920x1032 work area (taskbar present): clamped proportionally within work_area
        let work_fhd = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1032,
        };
        let clamped = compute_stripped_client_window_rect(1920, 1080, work_fhd);
        assert!(clamped.width() <= 1920);
        assert_eq!(clamped.height(), 1032);
        assert!(clamped.left >= 0 && clamped.right <= 1920);
        assert!(clamped.top >= 0 && clamped.bottom <= 1032);
    }

    #[test]
    fn tracked_maximize_distinguishes_explicit_or_zoomed_from_free_resize_to_work_area() {
        let monitor = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        let near_work = ScreenRect {
            left: 2,
            top: 2,
            right: 2558,
            bottom: 1390,
        };

        // Freely dragging resize handles until edges sit within <=4px of work_rect must NOT
        // lock the window into maximized state or hide resize handles.
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(near_work, monitor, work, false, false, false),
            (false, false)
        );
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(work, monitor, work, false, false, false),
            (false, false)
        );

        // Explicit maximize via toolbar keeps maximized state.
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(work, monitor, work, false, true, false),
            (false, true)
        );

        // Native OS maximize (IsZoomed != 0) covering work_rect is recognized as maximized.
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(work, monitor, work, false, false, true),
            (false, true)
        );

        // Restored windowed size clears maximized even if native WS_MAXIMIZE bit lingered.
        let normal = compute_centered_window_rect(work, 82, 100);
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(normal, monitor, work, false, false, true),
            (false, false)
        );

        // Auto-hidden taskbar explicit maximize stays maximized instead of flipping to fullscreen.
        let auto_hide_work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1438,
        };
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(
                auto_hide_work,
                monitor,
                auto_hide_work,
                false,
                true,
                false
            ),
            (false, true)
        );

        // Full monitor coverage still resolves to fullscreen.
        assert_eq!(
            resolve_tracked_fullscreen_and_maximized(monitor, monitor, work, false, false, false),
            (true, false)
        );
    }

    #[test]
    fn toolbar_state_privacy_defaults_and_mode_normalization() {
        let def = DesktopRemoteToolbarState::default();
        assert!(!def.privacy_supported);
        assert!(!def.privacy_active);
        assert_eq!(def.privacy_mode, "none");
        assert_eq!(def.privacy_warning, None);

        // Legacy payloads lacking privacy fields deserialize cleanly via #[serde(default)]
        let legacy: DesktopRemoteToolbarState = serde_json::from_str(
            r#"{
                "device_id": "dev-a",
                "device_name": "Host A",
                "transport": "lan",
                "theme_mode": "midnight-blue",
                "maximized": false,
                "fullscreen": false,
                "pinned": false
            }"#,
        )
        .expect("legacy toolbar state must deserialize");
        assert!(!legacy.privacy_supported);
        assert!(!legacy.privacy_active);
        assert_eq!(legacy.privacy_mode, "none");
        assert_eq!(legacy.privacy_warning, None);

        assert_eq!(
            normalize_toolbar_privacy_mode("virtual_exclusive"),
            "virtual_exclusive"
        );
        assert_eq!(
            normalize_toolbar_privacy_mode("CAPTURE_EXEMPT_CURTAIN"),
            "capture_exempt_curtain"
        );
        assert_eq!(normalize_toolbar_privacy_mode("unknown"), "none");
        assert_eq!(normalize_toolbar_privacy_mode(""), "none");

        let seeded = build_initial_toolbar_state(ToolbarSessionSeed {
            device_id: "dev-seed".to_string(),
            device_name: "Studio PC".to_string(),
            transport: "relay_443".to_string(),
            theme_mode: Some("warm-dark".to_string()),
            initial_fullscreen: true,
            privacy_supported: true,
            privacy_active: true,
            privacy_mode: "virtual_exclusive".to_string(),
            privacy_warning: Some("  physical_display_active  ".to_string()),
        });
        assert_eq!(seeded.device_id, "dev-seed");
        assert_eq!(seeded.theme_mode, "warm-dark");
        assert!(seeded.fullscreen);
        assert!(seeded.privacy_supported);
        assert!(seeded.privacy_active);
        assert_eq!(seeded.privacy_mode, "virtual_exclusive");
        assert_eq!(
            seeded.privacy_warning.as_deref(),
            Some("physical_display_active")
        );

        let blank_warn = build_initial_toolbar_state(ToolbarSessionSeed {
            device_id: "dev-seed-2".to_string(),
            device_name: "Studio PC".to_string(),
            transport: "lan".to_string(),
            theme_mode: None,
            initial_fullscreen: false,
            privacy_supported: false,
            privacy_active: false,
            privacy_mode: "none".to_string(),
            privacy_warning: Some("   ".to_string()),
        });
        assert_eq!(blank_warn.privacy_warning, None);
    }

    #[test]
    fn cursor_near_resize_border_activates_only_around_perimeter() {
        let win = ScreenRect {
            left: 200,
            top: 100,
            right: 1800,
            bottom: 1000,
        };
        // Center of remote desktop canvas must NOT wake layered resize handles
        assert!(!is_cursor_near_resize_border(1000, 550, win, 1.0));
        assert!(!is_cursor_near_resize_border(1000, 550, win, 1.5));
        // Far outside window must NOT wake handles
        assert!(!is_cursor_near_resize_border(50, 50, win, 1.0));
        assert!(!is_cursor_near_resize_border(1900, 550, win, 1.0));

        // Near left, right, top, bottom edges and corners wakes handles (margin = 22px at 1.0, 33px at 1.5)
        assert!(is_cursor_near_resize_border(205, 500, win, 1.0));
        assert!(is_cursor_near_resize_border(185, 500, win, 1.0));
        assert!(is_cursor_near_resize_border(1790, 500, win, 1.0));
        assert!(is_cursor_near_resize_border(900, 108, win, 1.0));
        assert!(is_cursor_near_resize_border(900, 995, win, 1.0));
        assert!(is_cursor_near_resize_border(200, 100, win, 1.5));
        // At 150% DPI, 28px inside left edge is within 33px margin -> true; 45px inside -> false
        assert!(is_cursor_near_resize_border(228, 500, win, 1.5));
        assert!(!is_cursor_near_resize_border(245, 500, win, 1.5));

        // Invalid rect returns false
        let invalid = ScreenRect {
            left: 100,
            top: 100,
            right: 100,
            bottom: 100,
        };
        assert!(!is_cursor_near_resize_border(100, 100, invalid, 1.0));

        // Adaptive polling intervals
        assert_eq!(select_tracking_interval_ms(false, false), 60);
        assert_eq!(select_tracking_interval_ms(true, true), 60);
        assert_eq!(select_tracking_interval_ms(true, false), 200);
    }
}
