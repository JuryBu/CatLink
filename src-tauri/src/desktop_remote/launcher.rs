use super::clipboard_sync::{self, ClipboardSyncConfig};
use super::runtime::{self, MOONLIGHT_VERSION, MOONLIGHT_ZIP_SHA256};
use super::tunnel::{RelayTunnelConfig, RelayTunnelHandle};
use super::window_chrome::{
    self, DesktopRemoteToolbarState, RemoteChromeManager, ToolbarSessionSeed,
};
use super::{
    DesktopRemoteEvent, DesktopRemoteLaunchSpec, DesktopRemoteRuntimeStatus,
    emit_desktop_remote_event,
};
use sha2::{Digest, Sha256};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, oneshot, watch};

const DEFAULT_APOLLO_HTTP_PORT: u16 = 47989;
const DEFAULT_APOLLO_HTTPS_PORT: u16 = 47984;
const LAN_PROBE_TIMEOUT: Duration = Duration::from_millis(450);
const MOONLIGHT_LIST_TIMEOUT: Duration = Duration::from_secs(10);
const MOONLIGHT_LIST_RETRY_DELAY: Duration = Duration::from_millis(500);
const MOONLIGHT_PAIR_TIMEOUT: Duration = Duration::from_secs(20);
const GATEWAY_CURL_TIMEOUT: Duration = Duration::from_secs(14);
const PAIR_SUBMIT_BACKOFF_MS: [u64; 6] = [600, 1000, 1400, 1800, 2200, 2600];
const PAIR_CONFIRM_INITIAL_DELAY: Duration = Duration::from_millis(300);
const PAIR_CONFIRM_POLL_INTERVAL: Duration = Duration::from_millis(400);
const PAIR_CONFIRM_MAX_ATTEMPTS: usize = 6;
const RELAY_443_MAX_BITRATE_KBPS: u32 = 20_000;
const RELAY_443_DEFAULT_CAP_KBPS: u32 = 18_000;
const STOP_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const REMOTE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const REMOTE_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(8);
const STREAM_STDERR_TAIL_BYTES: usize = 2048;
const STREAM_STDERR_SUMMARY_MAX_CHARS: usize = 240;
const STREAM_STDERR_JOIN_TIMEOUT: Duration = Duration::from_millis(250);
const STREAM_RETRY_STDERR_JOIN_TIMEOUT: Duration = Duration::from_millis(120);
const EARLY_DECODER_CRASH_WINDOW: Duration = Duration::from_secs(20);
const DECODER_CRASH_RETRY_DELAY: Duration = Duration::from_millis(850);

/// Progressive decoder fallback tiers for desktop Moonlight streaming.
///
/// Tier 0 (`HardwareDefault`) uses Moonlight's standard `--video-decoder hardware`.
/// Tier 1 (`CompatNoD3d11va`) skips D3D11VA (`D3D11VA_ENABLED=0` + `--video-decoder auto`) to
/// bypass legacy GPU driver crashes (e.g. old AMD `atidxx64.dll` 0xC0000005 / `AMDKMDAG` TDR)
/// while still allowing DXVA2 or automatic fallback.
/// Tier 2 (`SoftwareSafe`) forces CPU software decoding as a last-resort guarantee.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MoonlightDecoderProfile {
    HardwareDefault = 0,
    CompatNoD3d11va = 1,
    SoftwareSafe = 2,
}

impl MoonlightDecoderProfile {
    pub fn from_tier(tier: u8) -> Self {
        match tier {
            0 => Self::HardwareDefault,
            1 => Self::CompatNoD3d11va,
            _ => Self::SoftwareSafe,
        }
    }

    pub const fn tier(self) -> u8 {
        self as u8
    }

    pub const fn next_fallback(self) -> Option<Self> {
        match self {
            Self::HardwareDefault => Some(Self::CompatNoD3d11va),
            Self::CompatNoD3d11va => Some(Self::SoftwareSafe),
            Self::SoftwareSafe => None,
        }
    }

    pub const fn cli_decoder_flag(self) -> &'static str {
        match self {
            Self::HardwareDefault => "hardware",
            Self::CompatNoD3d11va => "auto",
            Self::SoftwareSafe => "software",
        }
    }

    pub const fn env_overrides(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::HardwareDefault => &[],
            Self::CompatNoD3d11va => &[("D3D11VA_ENABLED", "0")],
            Self::SoftwareSafe => &[("D3D11VA_ENABLED", "0"), ("DXVA2_ENABLED", "0")],
        }
    }

    pub const fn label_zh(self) -> &'static str {
        match self {
            Self::HardwareDefault => "硬件解码",
            Self::CompatNoD3d11va => "兼容解码（跳过 D3D11VA）",
            Self::SoftwareSafe => "软件安全解码",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MoonlightExitOutcome {
    pub exit_code: Option<i32>,
    pub unix_signal: Option<i32>,
}

impl MoonlightExitOutcome {
    pub fn from_exit_status(status: std::process::ExitStatus) -> Self {
        #[cfg(unix)]
        let unix_signal = {
            use std::os::unix::process::ExitStatusExt;
            status.signal()
        };
        #[cfg(not(unix))]
        let unix_signal = None;
        Self {
            exit_code: status.code(),
            unix_signal,
        }
    }

    pub const fn is_clean_zero(self) -> bool {
        matches!(self.exit_code, Some(0)) && self.unix_signal.is_none()
    }
}

pub fn format_exit_code_hex(code: i32) -> String {
    format!("0x{:08X}", code as u32)
}

/// Returns `true` for Windows NTSTATUS / SEH native crash exit codes (e.g. `0xC0000005` Access
/// Violation, `0xC0000374` Heap Corruption, `0xC0000409` Stack Buffer Overrun).
pub fn is_native_crash_exit_code(exit_code: Option<i32>) -> bool {
    match exit_code {
        Some(code) => code < 0,
        None => false,
    }
}

/// Returns `true` for native crash terminations across both Windows (NTSTATUS `< 0`) and Unix
/// crash signals (`SIGILL=4`, `SIGABRT=6`, `SIGBUS=7`, `SIGFPE=8`, `SIGSEGV=11`).
pub fn is_native_crash_outcome(outcome: MoonlightExitOutcome) -> bool {
    if is_native_crash_exit_code(outcome.exit_code) {
        return true;
    }
    matches!(outcome.unix_signal, Some(4 | 6 | 7 | 8 | 11))
}

/// Decides whether an unexpected early exit of `Moonlight.exe` should automatically retry on the
/// next safer decoder profile over the already-established tunnel.
pub fn should_auto_retry_after_early_exit(
    outcome: MoonlightExitOutcome,
    elapsed: Duration,
    killed_by_user: bool,
    current_profile: MoonlightDecoderProfile,
) -> Option<MoonlightDecoderProfile> {
    if killed_by_user || elapsed > EARLY_DECODER_CRASH_WINDOW || outcome.is_clean_zero() {
        return None;
    }
    if outcome.exit_code.is_some() || outcome.unix_signal.is_some() {
        current_profile.next_fallback()
    } else {
        None
    }
}

/// Decides whether a non-default decoder profile proved stable enough to remember for the
/// remainder of the current desktop process (never remembers a tier that itself crashed natively).
pub fn should_remember_fallback_tier(
    outcome: MoonlightExitOutcome,
    elapsed: Duration,
    current_profile: MoonlightDecoderProfile,
) -> bool {
    if current_profile == MoonlightDecoderProfile::HardwareDefault {
        return false;
    }
    if is_native_crash_outcome(outcome) {
        return false;
    }
    outcome.is_clean_zero() || elapsed >= EARLY_DECODER_CRASH_WINDOW
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static PIN_SEQ: AtomicU64 = AtomicU64::new(1);

struct ActiveRemoteSession {
    generation: u64,
    session_id: String,
    device_id: String,
    device_name: String,
    transport: String,
    gateway_base_url: String,
    gateway_token: String,
    child_pid: Option<u32>,
    kill_tx: Option<oneshot::Sender<()>>,
    done_rx: Option<oneshot::Receiver<()>>,
    session_stop_tx: watch::Sender<bool>,
    clipboard_notify: Arc<Notify>,
    tunnel: Option<Arc<RelayTunnelHandle>>,
}

struct InflightLaunchCancel {
    generation: u64,
    tx: watch::Sender<bool>,
}

/// Shared Tauri-managed state for the desktop Moonlight remote-control engine.
pub struct DesktopRemoteState {
    active: Arc<StdMutex<Option<ActiveRemoteSession>>>,
    launch_cancel: Arc<StdMutex<Option<InflightLaunchCancel>>>,
    launch_mutex: Arc<tokio::sync::Mutex<()>>,
    pub(crate) ensure_lock: Arc<tokio::sync::Mutex<()>>,
    current_generation: Arc<AtomicU64>,
    privacy_seq: Arc<AtomicU64>,
    decoder_fallback_tier: Arc<AtomicU8>,
    pub(crate) chrome: Arc<RemoteChromeManager>,
}

impl Default for DesktopRemoteState {
    fn default() -> Self {
        Self {
            active: Arc::new(StdMutex::new(None)),
            launch_cancel: Arc::new(StdMutex::new(None)),
            launch_mutex: Arc::new(tokio::sync::Mutex::new(())),
            ensure_lock: Arc::new(tokio::sync::Mutex::new(())),
            current_generation: Arc::new(AtomicU64::new(0)),
            privacy_seq: Arc::new(AtomicU64::new(0)),
            decoder_fallback_tier: Arc::new(AtomicU8::new(
                MoonlightDecoderProfile::HardwareDefault.tier(),
            )),
            chrome: Arc::new(RemoteChromeManager::default()),
        }
    }
}

impl DesktopRemoteState {
    pub fn cancel_inflight_launch(&self) {
        let mut guard = self
            .launch_cancel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(inflight) = guard.take() {
            let _ = inflight.tx.send(true);
        }
    }

    pub fn runtime_status(&self) -> DesktopRemoteRuntimeStatus {
        let paths = runtime::inspect_runtime();
        let active_snapshot = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        match active_snapshot.as_ref() {
            Some(sess) => DesktopRemoteRuntimeStatus {
                installed: paths.installed,
                version: MOONLIGHT_VERSION.to_string(),
                install_dir: paths.install_dir.to_string_lossy().into_owned(),
                exe_path: paths.exe_path.to_string_lossy().into_owned(),
                expected_sha256: MOONLIGHT_ZIP_SHA256.to_string(),
                active_session_id: Some(sess.session_id.clone()),
                active_device_id: Some(sess.device_id.clone()),
                active_device_name: Some(sess.device_name.clone()),
                active_transport: Some(sess.transport.clone()),
                running: true,
            },
            None => DesktopRemoteRuntimeStatus {
                installed: paths.installed,
                version: MOONLIGHT_VERSION.to_string(),
                install_dir: paths.install_dir.to_string_lossy().into_owned(),
                exe_path: paths.exe_path.to_string_lossy().into_owned(),
                expected_sha256: MOONLIGHT_ZIP_SHA256.to_string(),
                active_session_id: None,
                active_device_id: None,
                active_device_name: None,
                active_transport: None,
                running: false,
            },
        }
    }

    /// Synchronous best-effort teardown invoked on application exit to prevent orphaned
    /// Moonlight processes, leaked loopback relay ports, or lingering toolbar windows.
    pub fn cleanup_sync(&self) {
        self.current_generation.fetch_add(1, Ordering::SeqCst);
        self.cancel_inflight_launch();
        self.chrome.stop_and_destroy_sync();
        let taken = {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.take()
        };
        if let Some(mut sess) = taken {
            let _ = sess.session_stop_tx.send(true);
            if let Some(kill_tx) = sess.kill_tx.take() {
                let _ = kill_tx.send(());
            }
            if let Some(tunnel) = sess.tunnel.take() {
                tunnel.shutdown();
            }
            if let Some(pid) = sess.child_pid {
                terminate_pid_sync(pid);
            }
        }
    }

    pub fn cleanup_sync_with_app<R: Runtime>(&self, app: &AppHandle<R>) {
        self.cleanup_sync();
        window_chrome::destroy_remote_toolbar(app);
    }

    pub fn sync_theme_mode<R: Runtime>(&self, app: &AppHandle<R>, theme_mode: &str) {
        self.chrome.sync_theme_mode(app, theme_mode);
    }

    /// Wakes the active desktop remote clipboard sync loop immediately upon receiving a
    /// WebSocket `remote_clipboard` event from the gateway.
    pub fn notify_clipboard(&self, device_id: Option<&str>) -> bool {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(sess) = guard.as_ref() else {
            return false;
        };
        if let Some(target_dev) = device_id.map(str::trim).filter(|s| !s.is_empty()) {
            if !sess.device_id.eq_ignore_ascii_case(target_dev) {
                return false;
            }
        }
        sess.clipboard_notify.notify_one();
        true
    }

    /// Toggles remote privacy screen on the active session host via `/api/v1/remote/privacy`,
    /// atomically updates the floating toolbar capsule, and notifies the main window.
    pub async fn toggle_privacy<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        enabled: Option<bool>,
        mode: Option<String>,
    ) -> Result<DesktopRemoteToolbarState, String> {
        let active_ctx = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.as_ref().map(|sess| {
                (
                    sess.generation,
                    sess.device_id.clone(),
                    sess.gateway_base_url.clone(),
                    sess.gateway_token.clone(),
                )
            })
        };
        let Some((generation, device_id, gateway_base_url, gateway_token)) = active_ctx else {
            return Err("当前没有进行中的桌面远控会话，无法切换隐私黑屏".to_string());
        };
        if gateway_base_url.trim().is_empty() {
            return Err("当前远控会话缺少网关地址，无法切换隐私黑屏".to_string());
        }

        let cur_tb = self.chrome.toolbar_state();
        let next_enabled = enabled.unwrap_or(!cur_tb.privacy_active);
        let req_mode = resolve_toggle_privacy_request_mode(
            next_enabled,
            mode.as_deref(),
            &cur_tb.privacy_mode,
        );
        let my_seq = self.privacy_seq.fetch_add(1, Ordering::SeqCst) + 1;

        let mut payload = serde_json::json!({
            "device_id": device_id,
            "enabled": next_enabled,
        });
        if let Some(m) = req_mode {
            payload["mode"] = serde_json::Value::String(m.to_string());
        }

        let resp = tokio::time::timeout(
            GATEWAY_CURL_TIMEOUT,
            curl_post_gateway_json(
                &gateway_base_url,
                "/api/v1/remote/privacy",
                &gateway_token,
                &payload,
            ),
        )
        .await
        .map_err(|_| "切换隐私黑屏超时，请检查网络连接".to_string())??;

        let still_same_session = || {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .as_ref()
                .is_some_and(|sess| sess.generation == generation)
        };

        if matches!(resp.status, 404 | 405 | 501) && !is_device_not_found_error(&resp.body) {
            if still_same_session() && self.privacy_seq.load(Ordering::SeqCst) == my_seq {
                let _ = self
                    .chrome
                    .update_privacy_state(app, false, "none", None, Some(false));
            }
            return Err("目标电脑底座暂不支持隐私黑屏".to_string());
        }
        if !(200..300).contains(&resp.status) {
            if let Some(detail) = extract_gateway_error_message(&resp.body) {
                return Err(detail);
            }
            return Err(format!("切换隐私黑屏失败（HTTP {}）", resp.status));
        }

        let parsed = match parse_privacy_toggle_response(&resp.body, req_mode) {
            Ok(parsed) => parsed,
            Err(PrivacyToggleParseError::Unsupported(msg)) => {
                if still_same_session() && self.privacy_seq.load(Ordering::SeqCst) == my_seq {
                    let _ = self
                        .chrome
                        .update_privacy_state(app, false, "none", None, Some(false));
                }
                return Err(msg);
            }
            Err(PrivacyToggleParseError::Failed(msg)) => return Err(msg),
        };

        // Guard against race conditions if the session disconnected/switched or a newer WS/toggle won mid-request
        if !still_same_session() {
            return Err("远控会话已结束或已切换".to_string());
        }
        if self.privacy_seq.load(Ordering::SeqCst) != my_seq {
            return Ok(self.chrome.toolbar_state());
        }

        let next_state = self.chrome.update_privacy_state(
            app,
            parsed.privacy_active,
            &parsed.privacy_mode,
            parsed.privacy_warning.clone(),
            parsed.privacy_supported,
        );

        let _ = app.emit(
            "desktop-remote-privacy-changed",
            serde_json::json!({
                "device_id": device_id,
                "privacy_active": next_state.privacy_active,
                "privacy_mode": next_state.privacy_mode,
                "privacy_warning": next_state.privacy_warning,
            }),
        );

        Ok(next_state)
    }

    /// Syncs a privacy state update received via WebSocket/main window into the active floating capsule.
    pub fn sync_privacy_state<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        device_id: Option<&str>,
        privacy_active: bool,
        privacy_mode: &str,
        privacy_warning: Option<String>,
    ) -> bool {
        let matched = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(sess) = guard.as_ref() else {
                return false;
            };
            match device_id.map(str::trim).filter(|s| !s.is_empty()) {
                Some(target_dev) => sess.device_id.eq_ignore_ascii_case(target_dev),
                None => true,
            }
        };
        if !matched {
            return false;
        }
        self.privacy_seq.fetch_add(1, Ordering::SeqCst);
        let supported_hint = if privacy_active { Some(true) } else { None };
        let _ = self.chrome.update_privacy_state(
            app,
            privacy_active,
            privacy_mode,
            privacy_warning,
            supported_hint,
        );
        true
    }

    async fn stop_active_session_only(&self) {
        self.chrome.stop_and_destroy_sync();
        let taken = {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.take()
        };
        if let Some(mut sess) = taken {
            let _ = sess.session_stop_tx.send(true);
            if let Some(kill_tx) = sess.kill_tx.take() {
                let _ = kill_tx.send(());
            }
            if let Some(tunnel) = sess.tunnel.take() {
                tunnel.shutdown();
            }
            let exited_cleanly = match sess.done_rx.take() {
                Some(rx) => tokio::time::timeout(STOP_WAIT_TIMEOUT, rx).await.is_ok(),
                None => false,
            };
            if !exited_cleanly {
                if let Some(pid) = sess.child_pid {
                    let _ = tokio::task::spawn_blocking(move || terminate_pid_sync(pid)).await;
                }
            }
        }
    }

    pub async fn stop_active(&self) {
        self.current_generation.fetch_add(1, Ordering::SeqCst);
        self.cancel_inflight_launch();
        self.stop_active_session_only().await;
        // Wait briefly for any cancelled in-flight launch to finish unwinding its lock
        if let Ok(_guard) =
            tokio::time::timeout(STOP_WAIT_TIMEOUT, self.launch_mutex.lock()).await
        {
            self.stop_active_session_only().await;
        }
    }

    pub async fn stop_active_with_app<R: Runtime>(&self, app: &AppHandle<R>) {
        self.stop_active().await;
        window_chrome::destroy_remote_toolbar(app);
    }

    /// Atomically tears down the active Moonlight process & floating capsule first, then emits
    /// `desktop-remote-toolbar-disconnect` from Rust so the main window releases remote GPU state
    /// without cross-WebView timing races.
    pub async fn disconnect_from_toolbar<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<bool, String> {
        let active_snapshot = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.as_ref().map(|sess| {
                let sid = sess.session_id.trim();
                (
                    sess.device_id.clone(),
                    sess.device_name.clone(),
                    (!sid.is_empty()).then(|| sid.to_string()),
                )
            })
        };
        let (device_id, device_name, session_id) = match active_snapshot {
            Some(info) => info,
            None => {
                let tb = self.chrome.toolbar_state();
                (tb.device_id, tb.device_name, None)
            }
        };

        self.stop_active_with_app(app).await;

        let trimmed_device_id = device_id.trim();
        if !trimmed_device_id.is_empty() {
            let trimmed_device_name = device_name.trim();
            let device_name_val = (!trimmed_device_name.is_empty()).then_some(trimmed_device_name);
            let _ = app.emit(
                "desktop-remote-toolbar-disconnect",
                serde_json::json!({
                    "device_id": trimmed_device_id,
                    "device_name": device_name_val,
                    "session_id": session_id,
                }),
            );
        }
        Ok(true)
    }
}

struct LaunchCancelGuard {
    slot: Arc<StdMutex<Option<InflightLaunchCancel>>>,
    generation: u64,
}

impl Drop for LaunchCancelGuard {
    fn drop(&mut self) {
        let mut guard = self
            .slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .as_ref()
            .is_some_and(|item| item.generation == self.generation)
        {
            let _ = guard.take();
        }
    }
}

async fn wait_watch_true(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn wait_session_stop(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

pub fn build_remote_heartbeat_payload(device_id: &str, session_id: &str) -> serde_json::Value {
    serde_json::json!({
        "action": "heartbeat",
        "device_id": device_id,
        "session_id": session_id,
    })
}

/// Spawns a Rust-native Tokio 30s keepalive heartbeat task tied to the Moonlight process lifetime.
/// Runs completely outside WebView2 so background/minimized timer throttling never expires sessions.
fn spawn_remote_heartbeat_task(
    gateway_base_url: String,
    gateway_token: String,
    device_id: String,
    session_id: String,
    mut stop_rx: watch::Receiver<bool>,
) {
    if gateway_base_url.trim().is_empty() || device_id.trim().is_empty() {
        return;
    }
    if validate_gateway_base_url(&gateway_base_url).is_err() {
        return;
    }

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(REMOTE_HEARTBEAT_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let payload = build_remote_heartbeat_payload(&device_id, &session_id);

        loop {
            tokio::select! {
                biased;
                _ = wait_session_stop(&mut stop_rx) => break,
                _ = ticker.tick() => {}
            }

            if *stop_rx.borrow() {
                break;
            }

            tokio::select! {
                biased;
                _ = wait_session_stop(&mut stop_rx) => break,
                _ = clipboard_sync::gateway_post_json(
                    &gateway_base_url,
                    "/api/v1/remote/signal",
                    &gateway_token,
                    &payload,
                    REMOTE_HEARTBEAT_TIMEOUT,
                ) => {}
            }
        }
    });
}

async fn kill_and_reap_child(child: &mut tokio::process::Child) {
    let pid = child.id();
    let _ = child.kill().await;
    let reaped = tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .is_ok();
    if !reaped {
        if let Some(pid) = pid {
            let _ = tokio::task::spawn_blocking(move || terminate_pid_sync(pid)).await;
        }
    }
}

fn terminate_pid_sync(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = pid;
    }
}

/// Generates a random zero-padded 4-digit pairing PIN (`"0000"`..=`"9999"`) using stdlib entropy + SHA-256.
pub fn generate_four_digit_pin() -> String {
    let seq = PIN_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();

    let rs1 = RandomState::new();
    let mut h1 = rs1.build_hasher();
    h1.write_u64(seq);
    let r1 = h1.finish();

    let rs2 = RandomState::new();
    let mut h2 = rs2.build_hasher();
    h2.write_u64(r1 ^ 0x9e37_79b9_7f4a_7c15);
    let r2 = h2.finish();

    let mut hasher = Sha256::new();
    hasher.update(b"catlink-desktop-pin-v1:");
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(pid.to_le_bytes());
    hasher.update(r1.to_le_bytes());
    hasher.update(r2.to_le_bytes());
    let digest = hasher.finalize();

    let raw = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    let pin_num = raw % 10_000;
    format!("{pin_num:04}")
}

pub fn format_moonlight_target(host: &str, http_port: u16) -> String {
    let clean = host.trim();
    if http_port == 0 || http_port == DEFAULT_APOLLO_HTTP_PORT {
        return clean.to_string();
    }
    if clean.contains(':') && !clean.starts_with('[') {
        format!("[{clean}]:{http_port}")
    } else {
        format!("{clean}:{http_port}")
    }
}

pub fn parse_moonlight_list_output(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToString::to_string)
        .collect()
}

pub fn select_moonlight_app_name(
    apps: &[String],
    display_mode: &str,
    recommended_app_name: Option<&str>,
    privacy_mode: &str,
) -> String {
    let wants_virtual_privacy =
        normalize_privacy_result_mode(Some(privacy_mode)) == "virtual_exclusive";
    if let Some(rec) = recommended_app_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(exact) = apps.iter().find(|name| name.eq_ignore_ascii_case(rec)) {
            return exact.clone();
        }
        if rec.to_ascii_lowercase().contains("virtual") || wants_virtual_privacy {
            if let Some(virtual_app) = apps
                .iter()
                .find(|name| name.to_ascii_lowercase().contains("virtual"))
            {
                return virtual_app.clone();
            }
        }
        return rec.to_string();
    }
    let mode = display_mode.trim().to_ascii_lowercase();
    if (mode != "primary" && !mode.is_empty()) || wants_virtual_privacy {
        if let Some(virtual_app) = apps
            .iter()
            .find(|name| name.to_ascii_lowercase().contains("virtual"))
        {
            return virtual_app.clone();
        }
    }
    if let Some(desktop_app) = apps
        .iter()
        .find(|name| name.eq_ignore_ascii_case("Desktop"))
    {
        return desktop_app.clone();
    }
    "Desktop".to_string()
}

pub fn normalize_window_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "fullscreen" | "borderless" => "borderless",
        _ => "windowed",
    }
}

pub fn resolve_effective_bitrate_kbps(
    requested_bitrate_kbps: u32,
    relay_cap_kbps: Option<u32>,
) -> u32 {
    let base = if requested_bitrate_kbps == 0 {
        20_000
    } else {
        requested_bitrate_kbps.clamp(500, 150_000)
    };
    match relay_cap_kbps {
        Some(cap_raw) => {
            let cap = if cap_raw > 0 {
                cap_raw.min(RELAY_443_MAX_BITRATE_KBPS)
            } else {
                RELAY_443_DEFAULT_CAP_KBPS
            };
            base.min(cap).max(500)
        }
        None => base,
    }
}

pub fn collect_lan_probe_candidates(spec: &DesktopRemoteLaunchSpec) -> Vec<String> {
    let relay_trimmed = spec.relay_host.trim();
    let mut out: Vec<String> = Vec::new();
    let mut push_candidate = |raw: &str| {
        let clean = raw.trim();
        if clean.is_empty() {
            return;
        }
        if !relay_trimmed.is_empty() && clean.eq_ignore_ascii_case(relay_trimmed) {
            return;
        }
        if !out
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(clean))
        {
            out.push(clean.to_string());
        }
    };

    for h in &spec.lan_hosts {
        push_candidate(h);
    }
    push_candidate(&spec.host_address);
    out
}

#[allow(dead_code)]
pub fn build_moonlight_stream_args(
    target_host: &str,
    app_name: &str,
    spec: &DesktopRemoteLaunchSpec,
    relay_cap_kbps: Option<u32>,
) -> Vec<String> {
    build_moonlight_stream_args_with_profile(
        target_host,
        app_name,
        spec,
        relay_cap_kbps,
        MoonlightDecoderProfile::HardwareDefault,
    )
}

pub fn build_moonlight_stream_args_with_profile(
    target_host: &str,
    app_name: &str,
    spec: &DesktopRemoteLaunchSpec,
    relay_cap_kbps: Option<u32>,
    decoder_profile: MoonlightDecoderProfile,
) -> Vec<String> {
    let fps = if spec.fps == 0 {
        60
    } else {
        spec.fps.clamp(15, 240)
    };
    let bitrate = resolve_effective_bitrate_kbps(spec.bitrate_kbps, relay_cap_kbps);
    let display_mode_flag = normalize_window_mode(&spec.window_mode);
    let codec = if spec.prefer_hevc { "HEVC" } else { "H.264" };

    let mut args = Vec::with_capacity(22);
    args.push("stream".to_string());
    args.push(target_host.to_string());
    args.push(app_name.to_string());

    if spec.width > 0 && spec.height > 0 {
        args.push("--resolution".to_string());
        args.push(format!("{}x{}", spec.width, spec.height));
    }

    args.push("--fps".to_string());
    args.push(fps.to_string());

    args.push("--bitrate".to_string());
    args.push(bitrate.to_string());

    // Keep Moonlight's native 1392B loopback UDP payload even on 443 relay: because host, relay,
    // and client now coalesce frames into full 16 KiB TLS records over TCP, shrinking to 1024B
    // would only inflate 2K IDR packet count and syscall/FEC overhead by ~37%.
    args.push("--display-mode".to_string());
    args.push(display_mode_flag.to_string());

    // In windowed mode on Windows, DWM already provides desktop-wide triple-buffered composition.
    // Disabling Moonlight's own VSync and frame pacing prevents double-VSync Present queue stalls
    // that make sibling desktop windows and WebView2 feel sluggish on high-refresh hybrid-GPU laptops.
    if display_mode_flag == "windowed" {
        args.push("--no-vsync".to_string());
        args.push("--no-frame-pacing".to_string());
    }

    args.push("--video-decoder".to_string());
    args.push(decoder_profile.cli_decoder_flag().to_string());

    args.push("--video-codec".to_string());
    args.push(codec.to_string());

    args.push("--absolute-mouse".to_string());

    args.push("--capture-system-keys".to_string());
    args.push("always".to_string());

    // Do NOT pass `--quit-after`: Moonlight's blocking "Quitting Desktop..." dialog can hang
    // for 15-25s after the user closes the window. Instead, CatLink closes the window instantly
    // and silently releases the remote GPU session in the background via /api/v1/remote/session/stop.
    args.push("--no-audio-on-host".to_string());
    args.push("--keep-awake".to_string());

    if !spec.audio_enabled {
        args.push("--mute-on-focus-loss".to_string());
    }

    args
}

fn spawn_moonlight_stream_child(
    exe_path: &Path,
    install_dir: &Path,
    target_host: &str,
    app_name: &str,
    spec: &DesktopRemoteLaunchSpec,
    relay_cap_kbps: Option<u32>,
    decoder_profile: MoonlightDecoderProfile,
) -> std::io::Result<tokio::process::Child> {
    let stream_args = build_moonlight_stream_args_with_profile(
        target_host,
        app_name,
        spec,
        relay_cap_kbps,
        decoder_profile,
    );
    let mut stream_cmd = tokio::process::Command::new(exe_path);
    stream_cmd
        .args(&stream_args)
        .current_dir(install_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for (k, v) in decoder_profile.env_overrides() {
        stream_cmd.env(k, v);
    }
    stream_cmd.spawn()
}

async fn probe_first_reachable_lan_host(
    candidates: &[String],
    port: u16,
    timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Option<String>, String> {
    if *cancel_rx.borrow() {
        return Err("远控连接已取消".to_string());
    }
    if candidates.is_empty() || port == 0 {
        return Ok(None);
    }

    let (tx, mut rx) = mpsc::channel::<Option<String>>(candidates.len());
    let mut handles = Vec::with_capacity(candidates.len());
    for host in candidates {
        let candidate = host.clone();
        let tx_clone = tx.clone();
        let jh = tokio::spawn(async move {
            let reachable = matches!(
                tokio::time::timeout(timeout, TcpStream::connect((candidate.as_str(), port))).await,
                Ok(Ok(_))
            );
            let _ = tx_clone
                .send(if reachable { Some(candidate) } else { None })
                .await;
        });
        handles.push(jh.abort_handle());
    }
    drop(tx);

    let mut remaining = candidates.len();
    let mut winner: Option<String> = None;
    let mut cancelled = false;
    while remaining > 0 {
        tokio::select! {
            biased;
            _ = wait_watch_true(cancel_rx) => {
                cancelled = true;
                break;
            }
            maybe_res = rx.recv() => {
                match maybe_res {
                    Some(Some(host)) => {
                        winner = Some(host);
                        break;
                    }
                    Some(None) => {
                        remaining -= 1;
                    }
                    None => break,
                }
            }
        }
    }

    for h in handles {
        h.abort();
    }
    if cancelled {
        return Err("远控连接已取消".to_string());
    }
    Ok(winner)
}

#[derive(Debug, PartialEq, Eq)]
enum MoonlightListError {
    NotPaired(String),
    Timeout(u64),
    Cancelled,
    Fatal(String),
}

fn moonlight_ini_path(install_dir: &Path) -> std::path::PathBuf {
    install_dir
        .join("Moonlight Game Streaming Project")
        .join("Moonlight.ini")
}

fn strip_host_port_for_match(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((host, _)) = rest.split_once(']') {
            return host.trim().to_ascii_lowercase();
        }
    }
    if trimmed.matches(':').count() == 1 {
        if let Some((host, port)) = trimmed.split_once(':') {
            if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) {
                return host.trim().to_ascii_lowercase();
            }
        }
    }
    trimmed.to_ascii_lowercase()
}

fn is_loopback_host_str(raw: &str) -> bool {
    let host = strip_host_port_for_match(raw);
    if host.is_empty() {
        return false;
    }
    if host == "localhost" {
        return true;
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return ip.is_loopback();
    }
    if let Ok(ip) = host.parse::<Ipv6Addr>() {
        return ip.is_loopback();
    }
    false
}

fn parse_moonlight_host_entry_key(key: &str) -> Option<(&str, &str, char)> {
    let sep = if key.contains('\\') {
        '\\'
    } else if key.contains('/') {
        '/'
    } else {
        return None;
    };
    let (idx, field) = key.split_once(sep)?;
    if idx.is_empty()
        || !idx.chars().all(|c| c.is_ascii_digit())
        || field.is_empty()
        || field.contains('\\')
        || field.contains('/')
    {
        return None;
    }
    Some((idx, field, sep))
}

fn trim_ascii_whitespace_bytes(mut s: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = s.split_first() {
        if first.is_ascii_whitespace() {
            s = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = s.split_last() {
        if last.is_ascii_whitespace() {
            s = rest;
        } else {
            break;
        }
    }
    s
}

fn split_once_byte(haystack: &[u8], needle: u8) -> Option<(&[u8], &[u8])> {
    let pos = haystack.iter().position(|&b| b == needle)?;
    Some((&haystack[..pos], &haystack[pos + 1..]))
}

/// Pure byte-preserving INI transformer: strips stale `remoteaddress`/`localaddress`/`ipv6address`
/// and non-target stale `manualaddress` cached by Moonlight from Apollo's `/serverinfo` before
/// running `list`/`stream` over a local 443 relay loopback target (`127.0.0.x`).
///
/// Operates line-by-line on raw bytes so non-UTF-8 QSettings lines (such as `@ByteArray(...)`
/// certificates or local-codepage app names) and UTF-8 BOM are preserved verbatim without skipping
/// the file. Returns `Some(updated_bytes)` only when at least one byte actually changed.
pub fn sanitize_moonlight_ini_bytes_for_relay(
    raw: &[u8],
    relay_target_host: &str,
    lan_candidates: &[String],
) -> Option<Vec<u8>> {
    const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";
    let (bom_prefix, body) = if let Some(rest) = raw.strip_prefix(UTF8_BOM) {
        (UTF8_BOM, rest)
    } else {
        (&[][..], raw)
    };

    let line_ending: &[u8] = if body.windows(2).any(|w| w == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    };
    let had_trailing_newline = body.ends_with(b"\n");
    let mut lines: Vec<&[u8]> = body
        .split(|&b| b == b'\n')
        .map(|l| l.strip_suffix(b"\r").unwrap_or(l))
        .collect();
    if had_trailing_newline && lines.last().copied() == Some(&[][..]) {
        lines.pop();
    }

    let target_norm = strip_host_port_for_match(relay_target_host);
    let lan_norms: Vec<String> = lan_candidates
        .iter()
        .map(|s| strip_host_port_for_match(s))
        .filter(|s| !s.is_empty())
        .collect();

    let mut matched_indices = std::collections::HashSet::<String>::new();
    let mut stale_manual_indices = std::collections::HashSet::<String>::new();
    let mut in_hosts = false;
    for line in &lines {
        let trimmed = trim_ascii_whitespace_bytes(line);
        if trimmed.starts_with(b"[") && trimmed.ends_with(b"]") {
            in_hosts = trimmed.eq_ignore_ascii_case(b"[hosts]");
            continue;
        }
        if !in_hosts {
            continue;
        }
        let Some((key_bytes, val_bytes)) = split_once_byte(line, b'=') else {
            continue;
        };
        let Ok(key_str) = std::str::from_utf8(trim_ascii_whitespace_bytes(key_bytes)) else {
            continue;
        };
        let Some((idx, field, _)) = parse_moonlight_host_entry_key(key_str) else {
            continue;
        };
        let Ok(val_str) = std::str::from_utf8(val_bytes) else {
            continue;
        };
        let field_lower = field.to_ascii_lowercase();
        let val_norm = strip_host_port_for_match(val_str);
        if val_norm.is_empty() {
            continue;
        }
        let is_target_or_loopback = (field_lower == "manualaddress"
            && (is_loopback_host_str(&val_norm)
                || (!target_norm.is_empty() && val_norm == target_norm)))
            || ((field_lower == "localaddress" || field_lower == "manualaddress")
                && lan_norms.iter().any(|c| c == &val_norm));
        if is_target_or_loopback {
            matched_indices.insert(idx.to_string());
        }
        if field_lower == "manualaddress"
            && !target_norm.is_empty()
            && val_norm != target_norm
        {
            stale_manual_indices.insert(idx.to_string());
        }
    }

    // If no host entry explicitly matched (e.g. host changed DHCP LAN IP or lan_candidates empty),
    // clean local/stale addresses across all [hosts] entries so Moonlight never stalls on dead LAN
    // IPs during relay_443 launch. CatLink always passes the live CLI target explicitly for LAN too.
    let clean_all_hosts = matched_indices.is_empty();

    let mut changed = false;
    let mut out_lines: Vec<Vec<u8>> = Vec::with_capacity(lines.len());
    in_hosts = false;
    for line in &lines {
        let trimmed = trim_ascii_whitespace_bytes(line);
        if trimmed.starts_with(b"[") && trimmed.ends_with(b"]") {
            in_hosts = trimmed.eq_ignore_ascii_case(b"[hosts]");
            out_lines.push((*line).to_vec());
            continue;
        }
        if !in_hosts {
            out_lines.push((*line).to_vec());
            continue;
        }
        let Some((key_raw, val_raw)) = split_once_byte(line, b'=') else {
            out_lines.push((*line).to_vec());
            continue;
        };
        let Ok(key_trimmed) = std::str::from_utf8(trim_ascii_whitespace_bytes(key_raw)) else {
            out_lines.push((*line).to_vec());
            continue;
        };
        let Some((idx, field, _)) = parse_moonlight_host_entry_key(key_trimmed) else {
            out_lines.push((*line).to_vec());
            continue;
        };
        let field_lower = field.to_ascii_lowercase();
        let is_matched = clean_all_hosts || matched_indices.contains(idx);
        let has_stale_manual = stale_manual_indices.contains(idx);

        let replacement_val: Option<&[u8]> = if is_matched {
            match field_lower.as_str() {
                "localaddress" | "remoteaddress" | "ipv6address" => Some(b""),
                "localport" | "remoteport" | "ipv6port" => Some(b"0"),
                "manualaddress" if has_stale_manual => Some(b""),
                "manualport" if has_stale_manual => Some(b"0"),
                _ => None,
            }
        } else {
            // Even for unrelated cached hosts, CatLink never dials Moonlight public UPnP/VPN
            // remoteaddress or stale IPv6 addresses during relay_443 launch.
            match field_lower.as_str() {
                "remoteaddress" | "ipv6address" => Some(b""),
                "remoteport" | "ipv6port" => Some(b"0"),
                _ => None,
            }
        };

        if let Some(new_val) = replacement_val {
            if trim_ascii_whitespace_bytes(val_raw) != new_val {
                changed = true;
                let mut rebuilt = Vec::with_capacity(key_raw.len() + 1 + new_val.len());
                rebuilt.extend_from_slice(key_raw);
                rebuilt.push(b'=');
                rebuilt.extend_from_slice(new_val);
                out_lines.push(rebuilt);
                continue;
            }
        }
        out_lines.push((*line).to_vec());
    }

    if !changed {
        return None;
    }

    let mut result = Vec::with_capacity(raw.len());
    result.extend_from_slice(bom_prefix);
    for (i, line) in out_lines.iter().enumerate() {
        if i > 0 {
            result.extend_from_slice(line_ending);
        }
        result.extend_from_slice(line);
    }
    if had_trailing_newline {
        result.extend_from_slice(line_ending);
    }
    Some(result)
}

#[cfg(test)]
pub fn sanitize_moonlight_ini_content_for_relay(
    content: &str,
    relay_target_host: &str,
    lan_candidates: &[String],
) -> Option<String> {
    sanitize_moonlight_ini_bytes_for_relay(content.as_bytes(), relay_target_host, lan_candidates)
        .map(|bytes| String::from_utf8(bytes).expect("UTF-8 input produces UTF-8 output"))
}

fn sanitize_moonlight_ini_for_relay(
    install_dir: &Path,
    relay_target_host: &str,
    lan_candidates: &[String],
) -> Result<bool, String> {
    let ini_path = moonlight_ini_path(install_dir);
    let raw_bytes = match std::fs::read(&ini_path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("读取 Moonlight.ini 失败：{e}")),
    };
    let Some(updated) =
        sanitize_moonlight_ini_bytes_for_relay(&raw_bytes, relay_target_host, lan_candidates)
    else {
        return Ok(false);
    };

    let parent = ini_path
        .parent()
        .ok_or_else(|| "Moonlight.ini 父目录无效".to_string())?;
    let seq = PIN_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".Moonlight.ini.catlink.{}.{seq}.tmp",
        std::process::id()
    ));

    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("创建临时 Moonlight.ini 失败：{e}"))?;
        if let Err(e) = f.write_all(&updated).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("写入临时 Moonlight.ini 失败：{e}"));
        }
    }

    let mut last_err = None;
    for attempt in 0..3 {
        match std::fs::rename(&tmp_path, &ini_path) {
            Ok(()) => return Ok(true),
            Err(e) => {
                last_err = Some(e);
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
        }
    }
    let _ = std::fs::remove_file(&tmp_path);
    Err(format!(
        "原子替换 Moonlight.ini 失败：{}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown".to_string())
    ))
}

async fn sanitize_moonlight_ini_for_relay_async(
    install_dir: &Path,
    relay_target_host: &str,
    lan_candidates: &[String],
) {
    let dir = install_dir.to_path_buf();
    let target = relay_target_host.to_string();
    let lans = lan_candidates.to_vec();
    match tokio::task::spawn_blocking(move || {
        sanitize_moonlight_ini_for_relay(&dir, &target, &lans)
    })
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => eprintln!("[catlink][desktop-remote] sanitize Moonlight.ini failed: {e}"),
        Err(e) => eprintln!("[catlink][desktop-remote] sanitize Moonlight.ini join error: {e}"),
    }
}

fn contains_bytes_slice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

fn classify_moonlight_list_failure_bytes(
    stdout_bytes: &[u8],
    stderr_bytes: &[u8],
    exit_code: Option<i32>,
) -> MoonlightListError {
    let stdout = String::from_utf8_lossy(stdout_bytes);
    let stderr = String::from_utf8_lossy(stderr_bytes);
    let stderr_trim = stderr.trim();
    let stdout_trim = stdout.trim();
    let detail = if !stderr_trim.is_empty() {
        stderr_trim.to_string()
    } else if !stdout_trim.is_empty() {
        stdout_trim.to_string()
    } else {
        format!("Moonlight list 退出码 {:?}", exit_code)
    };

    let combined = format!("{stderr_trim}\n{stdout_trim}");
    let lower = combined.to_ascii_lowercase();
    // On Chinese Windows, Qt writes localized stderr in ANSI/GBK (CP936), which UTF-8 lossy
    // decoding turns into U+FFFD replacement characters. Match both UTF-8 text and raw GBK/Big5 bytes.
    const GBK_UNPAIRED_SIMP: &[u8] = &[0xCE, 0xB4, 0xC5, 0xE4, 0xB6, 0xD4]; // "未配对" in CP936
    const GBK_UNPAIRED_TRAD: &[u8] = &[0xCE, 0xB4, 0xC5, 0xE4, 0x8C, 0xA6]; // "未配對" in CP936
    const BIG5_UNPAIRED_TRAD: &[u8] = &[0xA5, 0xBC, 0xB0, 0x74, 0xB9, 0xEF]; // "未配對" in CP950

    let is_not_paired = lower.contains("has not been paired")
        || lower.contains("not paired")
        || lower.contains("not yet paired")
        || lower.contains("unpaired")
        || lower.contains("pair with moonlight")
        || combined.contains("未配对")
        || combined.contains("尚未配对")
        || combined.contains("未配對")
        || contains_bytes_slice(stderr_bytes, GBK_UNPAIRED_SIMP)
        || contains_bytes_slice(stdout_bytes, GBK_UNPAIRED_SIMP)
        || contains_bytes_slice(stderr_bytes, GBK_UNPAIRED_TRAD)
        || contains_bytes_slice(stdout_bytes, GBK_UNPAIRED_TRAD)
        || contains_bytes_slice(stderr_bytes, BIG5_UNPAIRED_TRAD)
        || contains_bytes_slice(stdout_bytes, BIG5_UNPAIRED_TRAD);

    if is_not_paired {
        MoonlightListError::NotPaired(detail)
    } else {
        MoonlightListError::Fatal(format!("Moonlight 检测主机状态失败：{detail}"))
    }
}

#[cfg(test)]
fn classify_moonlight_list_failure(
    stdout: &str,
    stderr: &str,
    exit_code: Option<i32>,
) -> MoonlightListError {
    classify_moonlight_list_failure_bytes(stdout.as_bytes(), stderr.as_bytes(), exit_code)
}

async fn run_moonlight_list(
    exe_path: &Path,
    install_dir: &Path,
    target_host: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<Vec<String>, MoonlightListError> {
    if *cancel_rx.borrow() {
        return Err(MoonlightListError::Cancelled);
    }

    let mut cmd = tokio::process::Command::new(exe_path);
    cmd.args(["list", target_host])
        .current_dir(install_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| MoonlightListError::Fatal(format!("启动 Moonlight list 失败：{e}")))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf).await;
        }
        buf
    });

    let status = tokio::select! {
        biased;
        _ = wait_watch_true(&mut cancel_rx) => {
            kill_and_reap_child(&mut child).await;
            stdout_task.abort();
            stderr_task.abort();
            return Err(MoonlightListError::Cancelled);
        }
        res = tokio::time::timeout(MOONLIGHT_LIST_TIMEOUT, child.wait()) => {
            match res {
                Ok(Ok(st)) => st,
                Ok(Err(e)) => {
                    kill_and_reap_child(&mut child).await;
                    stdout_task.abort();
                    stderr_task.abort();
                    return Err(MoonlightListError::Fatal(format!("等待 Moonlight list 异常：{e}")));
                }
                Err(_) => {
                    kill_and_reap_child(&mut child).await;
                    stdout_task.abort();
                    stderr_task.abort();
                    return Err(MoonlightListError::Timeout(MOONLIGHT_LIST_TIMEOUT.as_secs()));
                }
            }
        }
    };

    let stdout_bytes = tokio::time::timeout(Duration::from_millis(500), stdout_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let stderr_bytes = tokio::time::timeout(Duration::from_millis(500), stderr_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

    if !status.success() {
        return Err(classify_moonlight_list_failure_bytes(
            &stdout_bytes,
            &stderr_bytes,
            status.code(),
        ));
    }

    let stdout = String::from_utf8_lossy(&stdout_bytes);
    Ok(parse_moonlight_list_output(&stdout))
}

async fn read_pipe_bounded(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(300), async {
        let mut chunk = [0u8; 1024];
        while buf.len() < 4096 {
            match reader.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
    })
    .await;
    String::from_utf8_lossy(&buf).trim().to_string()
}

fn push_bounded_tail(buf: &mut Vec<u8>, chunk: &[u8], max_bytes: usize) {
    if max_bytes == 0 || chunk.is_empty() {
        return;
    }
    if chunk.len() >= max_bytes {
        buf.clear();
        buf.extend_from_slice(&chunk[chunk.len() - max_bytes..]);
        return;
    }
    let overflow = buf
        .len()
        .saturating_add(chunk.len())
        .saturating_sub(max_bytes);
    if overflow > 0 {
        buf.drain(..overflow);
    }
    buf.extend_from_slice(chunk);
}

async fn drain_reader_tail_bounded<R>(mut reader: R, max_bytes: usize) -> Vec<u8>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut tail = Vec::with_capacity(max_bytes.min(4096));
    let mut chunk = [0u8; 1024];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => push_bounded_tail(&mut tail, &chunk[..n], max_bytes),
        }
    }
    tail
}

fn strip_ansi_and_control_chars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut prev_space = true;

    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                let _ = chars.next();
                for csi_ch in chars.by_ref() {
                    if ('@'..='~').contains(&csi_ch) {
                        break;
                    }
                }
            }
            continue;
        }
        if ch == '\t' || ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if ch.is_control()
            || matches!(
                ch,
                '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
            )
        {
            continue;
        }
        out.push(ch);
        prev_space = false;
    }

    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn redact_user_home_segment(token: &str) -> String {
    let mut result = token.to_string();
    for marker in ["\\Users\\", "/Users/", "/home/", "\\users\\", "/users/"] {
        let mut search_from = 0usize;
        while let Some(rel_idx) = result[search_from..].find(marker) {
            let seg_start = search_from + rel_idx + marker.len();
            if seg_start >= result.len() {
                break;
            }
            let rest = &result[seg_start..];
            let seg_len = rest
                .find(['\\', '/', '"', '\'', ')', ']', ',', ';'])
                .unwrap_or(rest.len());
            if seg_len > 0 && &rest[..seg_len] != "<user>" {
                result.replace_range(seg_start..seg_start + seg_len, "<user>");
                search_from = seg_start + "<user>".len();
            } else {
                search_from = seg_start + seg_len;
            }
        }
    }
    result
}

fn is_sensitive_key(raw_key: &str) -> bool {
    let key = raw_key
        .trim_matches(|c: char| matches!(c, '-' | '"' | '\'' | '(' | '[' | '{' | ','))
        .to_ascii_lowercase();
    matches!(
        key.as_str(),
        "token"
            | "auth_token"
            | "gateway_token"
            | "access_token"
            | "ticket"
            | "pin"
            | "password"
            | "passwd"
            | "secret"
            | "authorization"
    )
}

fn redact_diagnostic_line(cleaned: &str) -> String {
    let mut out_tokens: Vec<String> = Vec::new();
    let mut redact_next = false;

    for raw_tok in cleaned.split_whitespace() {
        let tok = redact_user_home_segment(raw_tok);
        let lower = tok.to_ascii_lowercase();

        if redact_next {
            if matches!(lower.as_str(), "bearer" | "basic") {
                out_tokens.push(tok);
                continue;
            }
            let trailing_punct: String = tok
                .chars()
                .rev()
                .take_while(|c| matches!(c, ',' | ';' | ')' | ']' | '}'))
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            out_tokens.push(format!("[REDACTED]{trailing_punct}"));
            redact_next = false;
            continue;
        }

        if matches!(
            lower.as_str(),
            "bearer"
                | "basic"
                | "--pin"
                | "-pin"
                | "--token"
                | "--ticket"
                | "--password"
                | "authorization:"
        ) {
            out_tokens.push(tok);
            redact_next = true;
            continue;
        }

        if let Some((k, v)) = tok.split_once('=') {
            let param_key = k.rsplit(['?', '&']).next().unwrap_or(k);
            if is_sensitive_key(param_key) && !v.is_empty() {
                let trailing_punct: String = v
                    .chars()
                    .rev()
                    .take_while(|c| matches!(c, ',' | ';' | ')' | ']' | '}'))
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                out_tokens.push(format!("{k}=[REDACTED]{trailing_punct}"));
                continue;
            }
        }

        if let Some((k, v)) = tok.split_once(':') {
            if is_sensitive_key(k) {
                if v.is_empty() {
                    out_tokens.push(tok);
                    redact_next = true;
                } else {
                    let trailing_punct: String = v
                        .chars()
                        .rev()
                        .take_while(|c| matches!(c, ',' | ';' | ')' | ']' | '}'))
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                    out_tokens.push(format!("{k}:[REDACTED]{trailing_punct}"));
                }
                continue;
            }
        }

        out_tokens.push(tok);
    }

    out_tokens.join(" ")
}

fn truncate_chars_ellipsis(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    if max_chars <= 3 {
        return text.chars().take(max_chars).collect();
    }
    let mut out: String = text.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

fn format_stderr_diagnostic_tail(raw_tail: &[u8], max_chars: usize) -> Option<String> {
    if raw_tail.is_empty() || max_chars == 0 {
        return None;
    }
    // Skip up to 3 leading UTF-8 continuation bytes left over when the bounded tail cut mid-codepoint.
    let mut start = 0usize;
    while start < raw_tail.len() && start < 3 && (raw_tail[start] & 0xC0) == 0x80 {
        start += 1;
    }
    let decoded = String::from_utf8_lossy(&raw_tail[start..]);

    let mut non_empty_lines: Vec<String> = Vec::new();
    for raw_line in decoded.lines() {
        let cleaned = strip_ansi_and_control_chars(raw_line);
        if cleaned.is_empty() {
            continue;
        }
        let sanitized = redact_diagnostic_line(&cleaned);
        if !sanitized.is_empty() {
            non_empty_lines.push(sanitized);
        }
    }

    let last = non_empty_lines.pop()?;
    if last.chars().count() >= max_chars {
        return Some(truncate_chars_ellipsis(&last, max_chars));
    }

    if let Some(prev) = non_empty_lines.pop() {
        let combined = format!("{prev} | {last}");
        if combined.chars().count() <= max_chars {
            return Some(combined);
        }
    }

    Some(last)
}

fn build_stream_exited_message_for_outcome(
    outcome: MoonlightExitOutcome,
    stderr_tail: &[u8],
) -> String {
    let base = "远控桌面会话已结束";
    if outcome.is_clean_zero() {
        return base.to_string();
    }
    let diag = format_stderr_diagnostic_tail(stderr_tail, STREAM_STDERR_SUMMARY_MAX_CHARS);
    if is_native_crash_outcome(outcome) {
        let code_label = match (outcome.exit_code, outcome.unix_signal) {
            (Some(c), _) if c < 0 => format_exit_code_hex(c),
            (_, Some(sig)) => format!("signal {sig}"),
            (Some(c), _) => format!("code {c}"),
            (None, None) => "unknown".to_string(),
        };
        return match diag {
            Some(detail) => format!(
                "远控桌面引擎异常闪退（{code_label}，常见于显卡硬解驱动崩溃；建议更新显卡驱动或在 Windows 图形设置中将 Moonlight 指定为独显：{detail}）"
            ),
            None => format!(
                "远控桌面引擎异常闪退（{code_label}，常见于显卡硬解驱动崩溃；建议更新显卡驱动或在 Windows 图形设置中将 Moonlight 指定为独显）"
            ),
        };
    }
    match (diag, outcome.exit_code, outcome.unix_signal) {
        (Some(detail), _, _) => format!("{base}（{detail}）"),
        (None, Some(code), _) => format!("{base}（异常退出码 {code}）"),
        (None, None, Some(sig)) => format!("{base}（信号 {sig} 终止）"),
        (None, None, None) => base.to_string(),
    }
}

#[cfg(test)]
fn build_stream_exited_message(exit_code: Option<i32>, stderr_tail: &[u8]) -> String {
    build_stream_exited_message_for_outcome(
        MoonlightExitOutcome {
            exit_code,
            unix_signal: None,
        },
        stderr_tail,
    )
}

fn is_rfc1918_or_cgnat_or_loopback_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_private() {
        return true;
    }
    let o = ip.octets();
    // RFC 6598 CGNAT / private mesh range (100.64.0.0/10)
    o[0] == 100 && (64..=127).contains(&o[1])
}

fn is_link_local_ipv6(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

fn is_valid_gateway_domain(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return false;
    }
    if host
        .rsplit('.')
        .next()
        .is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub(crate) fn validate_gateway_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err("网关地址为空或超出长度限制".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '\\' | '?' | '#' | '@')
    }) {
        return Err("网关地址包含非法字符（不允许空白、查询串、片段或 @ 用户信息）".to_string());
    }

    let (is_https, after_scheme) = if let Some(rest) = trimmed.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err("网关地址仅支持 http://（本机/局域网）或 https://".to_string());
    };

    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err("网关地址缺少主机名".to_string());
    }

    let (host, is_bracketed_ipv6) = if authority.starts_with('[') {
        let Some(close_idx) = authority.find(']') else {
            return Err("网关地址 IPv6 主机格式无效".to_string());
        };
        let inner = &authority[1..close_idx];
        let rest = &authority[close_idx + 1..];
        if !rest.is_empty() {
            let Some(port_str) = rest.strip_prefix(':') else {
                return Err("网关地址端口格式无效".to_string());
            };
            let Ok(port) = port_str.parse::<u16>() else {
                return Err("网关地址端口超出范围".to_string());
            };
            if port == 0 {
                return Err("网关地址端口不能为 0".to_string());
            }
        }
        (inner, true)
    } else {
        if authority.contains('[') || authority.contains(']') {
            return Err("网关地址主机格式无效".to_string());
        }
        match authority.rsplit_once(':') {
            Some((h, port_str)) => {
                if h.contains(':') {
                    return Err("网关地址 IPv6 主机需使用方括号包裹".to_string());
                }
                let Ok(port) = port_str.parse::<u16>() else {
                    return Err("网关地址端口格式无效".to_string());
                };
                if port == 0 {
                    return Err("网关地址端口不能为 0".to_string());
                }
                (h, false)
            }
            None => (authority, false),
        }
    };

    if host.is_empty() {
        return Err("网关地址缺少主机名".to_string());
    }

    let host_lower = host.to_ascii_lowercase();
    if is_bracketed_ipv6 {
        let ipv6: Ipv6Addr = host_lower
            .parse()
            .map_err(|_| "网关地址 IPv6 格式无效".to_string())?;
        if let Some(mapped_v4) = ipv6.to_ipv4_mapped() {
            if mapped_v4.is_link_local()
                || mapped_v4.is_unspecified()
                || mapped_v4.is_broadcast()
                || mapped_v4.is_multicast()
            {
                return Err("拒绝连接链路本地或无效保留 IP 网关地址".to_string());
            }
            if !is_https && !is_rfc1918_or_cgnat_or_loopback_ipv4(mapped_v4) {
                return Err("公网网关地址必须使用 https:// 加密连接".to_string());
            }
        } else {
            if is_link_local_ipv6(ipv6) || ipv6.is_unspecified() || ipv6.is_multicast() {
                return Err("拒绝连接链路本地或无效 IPv6 网关地址".to_string());
            }
            if !is_https && !ipv6.is_loopback() {
                return Err("明文 http:// 网关仅允许 localhost、回环或 RFC1918/RFC6598 私网地址".to_string());
            }
        }
    } else if let Ok(ipv4) = host_lower.parse::<Ipv4Addr>() {
        if ipv4.is_link_local()
            || ipv4.is_unspecified()
            || ipv4.is_broadcast()
            || ipv4.is_multicast()
        {
            return Err("拒绝连接链路本地（169.254/16）或无效保留 IP 网关地址".to_string());
        }
        if !is_https && !is_rfc1918_or_cgnat_or_loopback_ipv4(ipv4) {
            return Err("公网网关地址必须使用 https:// 加密连接".to_string());
        }
    } else if is_https {
        if host_lower != "localhost" && !is_valid_gateway_domain(&host_lower) {
            return Err("网关 HTTPS 域名格式无效".to_string());
        }
    } else if host_lower != "localhost" {
        return Err("公网或外部域名网关必须使用 https:// 加密连接".to_string());
    }

    Ok(trimmed.to_string())
}

fn sanitize_bearer_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b > 0x20 && b < 0x7f && b != b'"' && b != b'\\')
    {
        Some(trimmed)
    } else {
        None
    }
}

struct CurlJsonResponse {
    status: u16,
    body: String,
}

async fn curl_post_gateway_json(
    base_url: &str,
    path: &str,
    bearer_token: &str,
    json_payload: &serde_json::Value,
) -> Result<CurlJsonResponse, String> {
    let clean_base = validate_gateway_base_url(base_url)?;
    let full_url = format!("{clean_base}{path}");
    let body_str = serde_json::to_string(json_payload)
        .map_err(|e| format!("序列化网关请求 JSON 失败：{e}"))?;

    #[cfg(windows)]
    let curl_bin = "curl.exe";
    #[cfg(not(windows))]
    let curl_bin = "curl";

    let mut cmd = tokio::process::Command::new(curl_bin);
    cmd.args([
        "-sS",
        "--connect-timeout",
        "6",
        "--max-time",
        "12",
        "--proto",
        "=http,https",
        "--noproxy",
        "127.0.0.1,localhost,::1",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
        "-H",
        "Accept: application/json",
        "-w",
        "\n%{http_code}",
        "-d",
        &body_str,
    ]);

    let safe_tok = sanitize_bearer_token(bearer_token);
    if safe_tok.is_some() {
        cmd.arg("--config").arg("-").stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    cmd.arg("--")
        .arg(&full_url)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {curl_bin} 调用网关失败：{e}"))?;

    if let Some(tok) = safe_tok {
        if let Some(mut stdin) = child.stdin.take() {
            let cfg = format!("header = \"Authorization: Bearer {tok}\"\n");
            let _ = stdin.write_all(cfg.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("等待网关响应异常：{e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("网关请求失败（curl 退出码 {:?}）", output.status.code())
        } else {
            format!("网关请求失败：{stderr}")
        });
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    let (body_part, code_part) = match raw.rsplit_once('\n') {
        Some((b, c)) => (b.trim().to_string(), c.trim()),
        None => (String::new(), raw.trim()),
    };
    let status = code_part
        .parse::<u16>()
        .map_err(|_| format!("无法解析网关 HTTP 状态码：{code_part:?}"))?;

    Ok(CurlJsonResponse {
        status,
        body: body_part,
    })
}

pub(crate) fn normalize_privacy_mode_wire(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("auto") => "auto",
        Some("virtual_exclusive") => "virtual_exclusive",
        Some("capture_exempt_curtain") => "capture_exempt_curtain",
        _ => "none",
    }
}

pub(crate) fn normalize_privacy_result_mode(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("virtual_exclusive") => "virtual_exclusive",
        Some("capture_exempt_curtain") => "capture_exempt_curtain",
        _ => "none",
    }
}

pub(crate) fn resolve_toggle_privacy_request_mode(
    next_enabled: bool,
    requested_mode: Option<&str>,
    current_mode: &str,
) -> Option<&'static str> {
    if !next_enabled {
        return None;
    }
    let req = normalize_privacy_mode_wire(requested_mode);
    if req != "none" {
        return Some(req);
    }
    let cur = normalize_privacy_mode_wire(Some(current_mode));
    if cur != "none" {
        return Some(cur);
    }
    Some("capture_exempt_curtain")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedPrivacyToggleResponse {
    pub privacy_active: bool,
    pub privacy_mode: String,
    pub privacy_warning: Option<String>,
    pub privacy_supported: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PrivacyToggleParseError {
    Unsupported(String),
    Failed(String),
}

fn extract_gateway_error_code(body: &str) -> Option<String> {
    let v = serde_json::from_str::<serde_json::Value>(body).ok()?;
    let obj = v.get("data").filter(|d| d.is_object()).unwrap_or(&v);
    for candidate in [obj.get("error_code"), v.get("error_code")] {
        if let Some(s) = candidate
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn extract_gateway_error_message(body: &str) -> Option<String> {
    let v = serde_json::from_str::<serde_json::Value>(body).ok()?;
    let obj = v.get("data").filter(|d| d.is_object()).unwrap_or(&v);
    for candidate in [
        obj.get("error_message"),
        v.get("error_message"),
        obj.get("error"),
        obj.get("message"),
        v.get("error"),
        v.get("message"),
        obj.get("error_code"),
        v.get("error_code"),
    ] {
        if let Some(s) = candidate
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn is_device_not_found_error(body: &str) -> bool {
    if let Some(code) = extract_gateway_error_code(body) {
        if code.eq_ignore_ascii_case("DEVICE_NOT_FOUND") {
            return true;
        }
    }
    if let Some(msg) = extract_gateway_error_message(body) {
        let lower = msg.to_ascii_lowercase();
        if lower.contains("device_not_found") || lower.contains("unknown remote device") {
            return true;
        }
    }
    false
}

pub(crate) fn parse_privacy_toggle_response(
    body: &str,
    fallback_mode: Option<&str>,
) -> Result<ParsedPrivacyToggleResponse, PrivacyToggleParseError> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err(PrivacyToggleParseError::Failed(
            "隐私黑屏接口返回空响应".to_string(),
        ));
    }

    let v: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|_| PrivacyToggleParseError::Failed("无法解析隐私黑屏响应数据".to_string()))?;
    let obj = v.get("data").filter(|d| d.is_object()).unwrap_or(&v);

    let explicit_supported = obj
        .get("privacy_supported")
        .or_else(|| v.get("privacy_supported"))
        .or_else(|| obj.get("supported"))
        .or_else(|| v.get("supported"))
        .and_then(serde_json::Value::as_bool);

    // Check explicit unsupported before ok: false so HTTP 200 {"ok":true,"data":{"supported":false}}
    // is never treated as a valid toggle or allowed to fall through.
    if explicit_supported == Some(false) {
        return Err(PrivacyToggleParseError::Unsupported(
            extract_gateway_error_message(trimmed)
                .unwrap_or_else(|| "目标电脑底座暂不支持隐私黑屏".to_string()),
        ));
    }

    let ok_false = v.get("ok").and_then(serde_json::Value::as_bool) == Some(false)
        || obj.get("ok").and_then(serde_json::Value::as_bool) == Some(false);
    if ok_false {
        return Err(PrivacyToggleParseError::Failed(
            extract_gateway_error_message(trimmed)
                .unwrap_or_else(|| "目标主机未能切换隐私黑屏".to_string()),
        ));
    }

    let Some(privacy_active) = obj
        .get("privacy_active")
        .or_else(|| v.get("privacy_active"))
        .and_then(serde_json::Value::as_bool)
    else {
        return Err(PrivacyToggleParseError::Failed(
            "网关未返回有效的隐私黑屏状态".to_string(),
        ));
    };

    let raw_mode = obj
        .get("privacy_mode")
        .or_else(|| v.get("privacy_mode"))
        .and_then(serde_json::Value::as_str);

    let privacy_mode = if privacy_active {
        let parsed_mode = normalize_privacy_result_mode(raw_mode);
        if parsed_mode != "none" {
            parsed_mode
        } else {
            let fb = normalize_privacy_result_mode(fallback_mode);
            if fb != "none" {
                fb
            } else {
                "capture_exempt_curtain"
            }
        }
    } else {
        "none"
    };

    let privacy_warning = obj
        .get("privacy_warning")
        .or_else(|| v.get("privacy_warning"))
        .or_else(|| obj.get("warning"))
        .or_else(|| v.get("warning"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Ok(ParsedPrivacyToggleResponse {
        privacy_active,
        privacy_mode: privacy_mode.to_string(),
        privacy_warning,
        privacy_supported: Some(explicit_supported.unwrap_or(true)),
    })
}

pub(crate) fn parse_gateway_pair_confirmed(body: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    if v.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
        return false;
    }
    v.pointer("/data/paired")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        || v.pointer("/data/auto_paired")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        || v.get("paired").and_then(serde_json::Value::as_bool) == Some(true)
        || v.get("auto_paired").and_then(serde_json::Value::as_bool) == Some(true)
}

pub(crate) fn parse_prepare_fallback_result(body: &str) -> (Option<String>, bool) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        return (None, false);
    };
    let temp_sid = v
        .pointer("/data/session_id")
        .or_else(|| v.get("session_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let ok_not_false = v.get("ok").and_then(serde_json::Value::as_bool) != Some(false);
    let confirmed = ok_not_false
        && (v
            .pointer("/data/pairing/paired")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
            || v.pointer("/data/pairing/auto_paired")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
            || v.pointer("/pairing/paired")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
            || v.pointer("/pairing/auto_paired")
                .and_then(serde_json::Value::as_bool)
                == Some(true));

    (temp_sid, confirmed)
}

enum GatewayPostOutcome {
    Response(CurlJsonResponse),
    Aborted,
}

async fn curl_post_gateway_json_cancellable(
    base_url: &str,
    path: &str,
    bearer_token: &str,
    json_payload: &serde_json::Value,
    pair_done_rx: &mut watch::Receiver<bool>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<GatewayPostOutcome, String> {
    if *pair_done_rx.borrow() || *cancel_rx.borrow() {
        return Ok(GatewayPostOutcome::Aborted);
    }

    tokio::select! {
        biased;
        _ = wait_watch_true(cancel_rx) => Ok(GatewayPostOutcome::Aborted),
        _ = wait_watch_true(pair_done_rx) => Ok(GatewayPostOutcome::Aborted),
        res = tokio::time::timeout(
            GATEWAY_CURL_TIMEOUT,
            curl_post_gateway_json(base_url, path, bearer_token, json_payload),
        ) => {
            match res {
                Ok(Ok(resp)) => Ok(GatewayPostOutcome::Response(resp)),
                Ok(Err(e)) => Err(e),
                Err(_) => Err("调用网关配对接口超时（14s）".to_string()),
            }
        }
    }
}

async fn submit_pair_pin_with_backoff(
    gateway_base_url: &str,
    gateway_token: &str,
    device_id: &str,
    pin: &str,
    mut pair_done_rx: watch::Receiver<bool>,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    if gateway_base_url.trim().is_empty() {
        return Err("缺少网关地址，无法自动提交配对 PIN".to_string());
    }

    let mut last_err = String::from("自动提交配对 PIN 未获得主机确认");

    for delay_ms in PAIR_SUBMIT_BACKOFF_MS {
        tokio::select! {
            biased;
            _ = wait_watch_true(&mut cancel_rx) => {
                return Err("远控配对已取消".to_string());
            }
            _ = wait_watch_true(&mut pair_done_rx) => {
                return Ok(());
            }
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
        }
        if *cancel_rx.borrow() {
            return Err("远控配对已取消".to_string());
        }
        if *pair_done_rx.borrow() {
            return Ok(());
        }

        let pair_payload = serde_json::json!({
            "device_id": device_id,
            "pin": pin,
            "client_name": "CatLink Desktop",
        });

        match curl_post_gateway_json_cancellable(
            gateway_base_url,
            "/api/v1/remote/pair",
            gateway_token,
            &pair_payload,
            &mut pair_done_rx,
            &mut cancel_rx,
        )
        .await
        {
            Ok(GatewayPostOutcome::Aborted) => {
                return if *cancel_rx.borrow() {
                    Err("远控配对已取消".to_string())
                } else {
                    Ok(())
                };
            }
            Ok(GatewayPostOutcome::Response(resp)) if (200..300).contains(&resp.status) => {
                if parse_gateway_pair_confirmed(&resp.body) {
                    return Ok(());
                }
                last_err = format!("网关尚未确认配对完成：{}", resp.body);
            }
            Ok(GatewayPostOutcome::Response(resp)) if resp.status == 404 => {
                // Backward compatibility fallback for older gateways without /api/v1/remote/pair
                let prepare_payload = serde_json::json!({
                    "device_id": device_id,
                    "pin": pin,
                    "transport": "lan",
                    "display_mode": "primary",
                    "fps": 60,
                    "bitrate_kbps": 8000,
                    "client_name": "CatLink Desktop",
                });
                match curl_post_gateway_json_cancellable(
                    gateway_base_url,
                    "/api/v1/remote/session/prepare",
                    gateway_token,
                    &prepare_payload,
                    &mut pair_done_rx,
                    &mut cancel_rx,
                )
                .await
                {
                    Ok(GatewayPostOutcome::Aborted) => {
                        return if *cancel_rx.borrow() {
                            Err("远控配对已取消".to_string())
                        } else {
                            Ok(())
                        };
                    }
                    Ok(GatewayPostOutcome::Response(prep)) if (200..300).contains(&prep.status) => {
                        let (temp_sid, pairing_confirmed) =
                            parse_prepare_fallback_result(&prep.body);
                        // NEVER issue /stop without an explicit temp session_id, otherwise the gateway
                        // clears the active main session and tears down the 443 tunnel.
                        if let Some(sid) = temp_sid {
                            let stop_body = serde_json::json!({
                                "device_id": device_id,
                                "session_id": sid,
                                "immediate": false,
                            });
                            let _ = curl_post_gateway_json_cancellable(
                                gateway_base_url,
                                "/api/v1/remote/session/stop",
                                gateway_token,
                                &stop_body,
                                &mut pair_done_rx,
                                &mut cancel_rx,
                            )
                            .await;
                        }
                        if pairing_confirmed {
                            return Ok(());
                        }
                        last_err = format!("回退 prepare 尚未确认配对完成：{}", prep.body);
                    }
                    Ok(GatewayPostOutcome::Response(prep)) => {
                        last_err = format!(
                            "回退 /api/v1/remote/session/prepare 失败（HTTP {}）",
                            prep.status
                        );
                    }
                    Err(e) => {
                        last_err = e;
                    }
                }
            }
            Ok(GatewayPostOutcome::Response(resp)) => {
                last_err = format!("网关 /api/v1/remote/pair 返回 HTTP {}", resp.status);
            }
            Err(e) => {
                last_err = e;
            }
        }
    }

    Err(last_err)
}

enum AutoPairError {
    Cancelled,
    Failed(String),
}

async fn execute_auto_pair_flow(
    exe_path: &Path,
    install_dir: &Path,
    target_host: &str,
    spec: &DesktopRemoteLaunchSpec,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<Vec<String>, AutoPairError> {
    if *cancel_rx.borrow() {
        return Err(AutoPairError::Cancelled);
    }

    let pin = generate_four_digit_pin();
    let mut cmd = tokio::process::Command::new(exe_path);
    cmd.args(["pair", target_host, "--pin", &pin])
        .current_dir(install_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut pair_child = cmd
        .spawn()
        .map_err(|e| AutoPairError::Failed(format!("启动 Moonlight pair 失败：{e}")))?;

    let stdout_pipe = pair_child.stdout.take();
    let stderr_pipe = pair_child.stderr.take();

    let (pair_done_tx, pair_done_rx) = watch::channel(false);
    let deadline = tokio::time::Instant::now() + MOONLIGHT_PAIR_TIMEOUT;

    // Phase A: Run `Moonlight.exe pair` concurrently with gateway PIN submission.
    // Upstream Moonlight Qt displays a modal `CliPair.qml` confirmation dialog after pairing
    // and never auto-exits, so once the gateway confirms `paired/auto_paired == true`, we proceed
    // to Phase B to verify persisted pairing via `Moonlight.exe list` and then kill the modal process.
    let gateway_confirmed = {
        let submit_fut = submit_pair_pin_with_backoff(
            &spec.gateway_base_url,
            &spec.gateway_token,
            &spec.device_id,
            &pin,
            pair_done_rx,
            cancel_rx.clone(),
        );
        tokio::pin!(submit_fut);

        tokio::select! {
            biased;
            _ = wait_watch_true(&mut cancel_rx) => {
                let _ = pair_done_tx.send(true);
                kill_and_reap_child(&mut pair_child).await;
                return Err(AutoPairError::Cancelled);
            }
            _ = tokio::time::sleep_until(deadline) => {
                let _ = pair_done_tx.send(true);
                kill_and_reap_child(&mut pair_child).await;
                return Err(AutoPairError::Failed("Moonlight 自动配对超时（20s）".to_string()));
            }
            wait_res = pair_child.wait() => {
                let _ = pair_done_tx.send(true);
                match wait_res {
                    Ok(status) if status.success() => return Ok(Vec::new()),
                    Ok(status) => {
                        let stderr = read_pipe_bounded(stderr_pipe).await;
                        let stdout = read_pipe_bounded(stdout_pipe).await;
                        let detail = if !stderr.is_empty() {
                            stderr
                        } else if !stdout.is_empty() {
                            stdout
                        } else {
                            format!("退出码 {:?}", status.code())
                        };
                        return Err(AutoPairError::Failed(format!("Moonlight 自动配对失败：{detail}")));
                    }
                    Err(e) => {
                        return Err(AutoPairError::Failed(format!("等待 Moonlight pair 进程异常：{e}")));
                    }
                }
            }
            sub_res = &mut submit_fut => {
                match sub_res {
                    Ok(()) => true,
                    Err(sub_err) => {
                        let _ = pair_done_tx.send(true);
                        kill_and_reap_child(&mut pair_child).await;
                        if *cancel_rx.borrow() {
                            return Err(AutoPairError::Cancelled);
                        }
                        return Err(AutoPairError::Failed(format!(
                            "Moonlight 自动配对失败（网关提交 PIN：{sub_err}）"
                        )));
                    }
                }
            }
        }
    };

    let _ = pair_done_tx.send(true);
    if !gateway_confirmed {
        kill_and_reap_child(&mut pair_child).await;
        return Err(AutoPairError::Failed("网关未确认配对结果".to_string()));
    }

    // Phase B: Gateway confirmed pairing; wait 300ms then poll `Moonlight.exe list` up to 6 times
    // (400ms interval) to confirm `Moonlight.ini` persisted the paired host, then kill the modal.
    let mut pair_child_exited = false;
    tokio::select! {
        biased;
        _ = wait_watch_true(&mut cancel_rx) => {
            kill_and_reap_child(&mut pair_child).await;
            return Err(AutoPairError::Cancelled);
        }
        _ = tokio::time::sleep_until(deadline) => {
            kill_and_reap_child(&mut pair_child).await;
            return Err(AutoPairError::Failed("Moonlight 自动配对超时（20s）".to_string()));
        }
        wait_res = pair_child.wait() => {
            pair_child_exited = true;
            if let Ok(status) = wait_res {
                if status.success() {
                    return Ok(Vec::new());
                }
            }
        }
        _ = tokio::time::sleep(PAIR_CONFIRM_INITIAL_DELAY) => {}
    }

    let mut last_list_err = String::from("Moonlight.ini 配对状态尚未落盘");
    for attempt in 0..PAIR_CONFIRM_MAX_ATTEMPTS {
        if attempt > 0 {
            tokio::select! {
                biased;
                _ = wait_watch_true(&mut cancel_rx) => {
                    if !pair_child_exited {
                        kill_and_reap_child(&mut pair_child).await;
                    }
                    return Err(AutoPairError::Cancelled);
                }
                _ = tokio::time::sleep_until(deadline) => {
                    if !pair_child_exited {
                        kill_and_reap_child(&mut pair_child).await;
                    }
                    return Err(AutoPairError::Failed("Moonlight 自动配对超时（20s）".to_string()));
                }
                wait_res = pair_child.wait(), if !pair_child_exited => {
                    pair_child_exited = true;
                    if let Ok(status) = wait_res {
                        if status.success() {
                            return Ok(Vec::new());
                        }
                    }
                }
                _ = tokio::time::sleep(PAIR_CONFIRM_POLL_INTERVAL) => {}
            }
        }

        if *cancel_rx.borrow() {
            if !pair_child_exited {
                kill_and_reap_child(&mut pair_child).await;
            }
            return Err(AutoPairError::Cancelled);
        }

        if is_loopback_host_str(target_host) {
            let lan_candidates = collect_lan_probe_candidates(spec);
            sanitize_moonlight_ini_for_relay_async(install_dir, target_host, &lan_candidates).await;
        }

        let list_cancel_rx = cancel_rx.clone();
        let list_res = tokio::select! {
            biased;
            _ = wait_watch_true(&mut cancel_rx) => {
                if !pair_child_exited {
                    kill_and_reap_child(&mut pair_child).await;
                }
                return Err(AutoPairError::Cancelled);
            }
            _ = tokio::time::sleep_until(deadline) => {
                if !pair_child_exited {
                    kill_and_reap_child(&mut pair_child).await;
                }
                return Err(AutoPairError::Failed("Moonlight 自动配对超时（20s）".to_string()));
            }
            res = run_moonlight_list(exe_path, install_dir, target_host, list_cancel_rx) => res,
        };

        match list_res {
            Ok(apps) => {
                if !pair_child_exited {
                    kill_and_reap_child(&mut pair_child).await;
                }
                return Ok(apps);
            }
            Err(MoonlightListError::Cancelled) => {
                if !pair_child_exited {
                    kill_and_reap_child(&mut pair_child).await;
                }
                return Err(AutoPairError::Cancelled);
            }
            Err(MoonlightListError::Timeout(secs)) => {
                last_list_err = format!("Moonlight list 检测超时（{secs}s）");
            }
            Err(MoonlightListError::NotPaired(detail))
            | Err(MoonlightListError::Fatal(detail)) => {
                last_list_err = detail;
            }
        }
    }

    if !pair_child_exited {
        kill_and_reap_child(&mut pair_child).await;
    }
    Err(AutoPairError::Failed(format!(
        "网关已确认配对 PIN，但 Moonlight 配对状态校验未通过：{last_list_err}"
    )))
}

struct TunnelRollbackGuard(Option<Arc<RelayTunnelHandle>>);

impl TunnelRollbackGuard {
    fn take(&mut self) -> Option<Arc<RelayTunnelHandle>> {
        self.0.take()
    }
}

impl Drop for TunnelRollbackGuard {
    fn drop(&mut self) {
        if let Some(tunnel) = self.0.take() {
            tunnel.shutdown();
        }
    }
}

pub async fn launch_desktop_remote<R: Runtime>(
    app: &AppHandle<R>,
    state: &DesktopRemoteState,
    spec: DesktopRemoteLaunchSpec,
) -> Result<DesktopRemoteRuntimeStatus, String> {
    // 0. Preempt any in-flight launch and serialize concurrent launches deterministically
    let my_gen = state.current_generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.cancel_inflight_launch();
    let _launch_guard = state.launch_mutex.lock().await;

    if state.current_generation.load(Ordering::SeqCst) != my_gen {
        return Err("远控连接已被新操作取代".to_string());
    }

    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    {
        let mut guard = state
            .launch_cancel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(InflightLaunchCancel {
            generation: my_gen,
            tx: cancel_tx,
        });
    }
    let _cancel_slot_guard = LaunchCancelGuard {
        slot: Arc::clone(&state.launch_cancel),
        generation: my_gen,
    };

    let check_cancelled = |rx: &watch::Receiver<bool>| -> bool {
        *rx.borrow() || state.current_generation.load(Ordering::SeqCst) != my_gen
    };

    // 1. Deterministically stop any lingering previous active session
    state.stop_active_session_only().await;
    window_chrome::destroy_remote_toolbar(app);
    if check_cancelled(&cancel_rx) {
        return Err("远控连接已取消".to_string());
    }

    // 2. Ensure Moonlight Portable 6.2.0 runtime is installed and verified
    let runtime_paths = runtime::ensure_runtime(
        app,
        &state.ensure_lock,
        spec.mirror_prefix.as_deref(),
        Some(cancel_rx.clone()),
    )
    .await?;
    if check_cancelled(&cancel_rx) {
        return Err("远控连接已取消".to_string());
    }

    let http_port = if spec.http_port == 0 {
        DEFAULT_APOLLO_HTTP_PORT
    } else {
        spec.http_port
    };
    let https_port = if spec.https_port == 0 {
        DEFAULT_APOLLO_HTTPS_PORT
    } else {
        spec.https_port
    };

    // 3. Transport resolution (lan / relay_443 / auto with concurrent 450ms multi-LAN TCP probe)
    let requested = spec.transport.trim().to_ascii_lowercase();
    let lan_candidates = collect_lan_probe_candidates(&spec);
    let has_relay = !spec.relay_host.trim().is_empty() && !spec.ticket.trim().is_empty();

    let (use_relay, chosen_lan_host) = match requested.as_str() {
        "lan" => {
            if lan_candidates.is_empty() {
                return Err("局域网直连模式缺少主机地址（host_address / lan_hosts）".to_string());
            }
            let selected = if lan_candidates.len() == 1 {
                lan_candidates[0].clone()
            } else {
                probe_first_reachable_lan_host(
                    &lan_candidates,
                    http_port,
                    LAN_PROBE_TIMEOUT,
                    &mut cancel_rx,
                )
                .await?
                .unwrap_or_else(|| lan_candidates[0].clone())
            };
            (false, Some(selected))
        }
        "relay_443" => {
            if !has_relay {
                return Err("443 中继模式缺少中继服务器或会话票据".to_string());
            }
            (true, None)
        }
        _ => {
            // auto (or p2p fallback): concurrently probe all deduplicated LAN candidates (never relay_host)
            let probed = probe_first_reachable_lan_host(
                &lan_candidates,
                http_port,
                LAN_PROBE_TIMEOUT,
                &mut cancel_rx,
            )
            .await?;
            if let Some(lan_ip) = probed {
                (false, Some(lan_ip))
            } else if has_relay {
                (true, None)
            } else if let Some(fallback_lan) = lan_candidates.first().cloned() {
                (false, Some(fallback_lan))
            } else {
                return Err("局域网目标不可达且缺少 443 中继连接参数".to_string());
            }
        }
    };

    if check_cancelled(&cancel_rx) {
        return Err("远控连接已取消".to_string());
    }

    let mut tunnel_guard = TunnelRollbackGuard(None);
    let (raw_target_host, effective_transport, relay_cap_kbps) = if use_relay {
        emit_desktop_remote_event(
            app,
            DesktopRemoteEvent {
                phase: "tunnel_connecting".to_string(),
                percent: None,
                message: Some("正在建立云阵列 443 TLS 1.3 加密远控隧道...".to_string()),
                device_id: Some(spec.device_id.clone()),
                session_id: Some(spec.session_id.clone()),
                transport: Some("relay_443".to_string()),
                exit_code: None,
            },
        );

        let relay_cfg = RelayTunnelConfig {
            relay_host: spec.relay_host.clone(),
            relay_port: if spec.relay_port == 0 {
                443
            } else {
                spec.relay_port
            },
            relay_sni: spec.relay_sni.clone(),
            relay_cert_sha256: spec.relay_cert_sha256.clone(),
            ticket: spec.ticket.clone(),
            http_port,
            https_port,
        };
        let tunnel = match RelayTunnelHandle::start(relay_cfg, cancel_rx.clone()).await {
            Ok(t) => Arc::new(t),
            Err(err) => {
                if !check_cancelled(&cancel_rx) {
                    emit_desktop_remote_event(
                        app,
                        DesktopRemoteEvent {
                            phase: "error".to_string(),
                            percent: None,
                            message: Some(err.clone()),
                            device_id: Some(spec.device_id.clone()),
                            session_id: Some(spec.session_id.clone()),
                            transport: Some("relay_443".to_string()),
                            exit_code: None,
                        },
                    );
                }
                return Err(err);
            }
        };
        let bind_ip = tunnel.bind_ip().to_string();
        let cap_kbps = tunnel.cap_kbps();
        tunnel_guard.0 = Some(tunnel);
        (bind_ip, "relay_443".to_string(), Some(cap_kbps))
    } else {
        (
            chosen_lan_host.unwrap_or_else(|| spec.host_address.trim().to_string()),
            "lan".to_string(),
            None,
        )
    };

    if check_cancelled(&cancel_rx) {
        return Err("远控连接已取消".to_string());
    }

    let moonlight_target = format_moonlight_target(&raw_target_host, http_port);

    if use_relay {
        sanitize_moonlight_ini_for_relay_async(
            &runtime_paths.install_dir,
            &raw_target_host,
            &lan_candidates,
        )
        .await;
    }

    // 4. Zero-PIN auto-pairing check via `Moonlight.exe list` (with 1 bounded retry on timeout
    // to absorb cold Apollo startup or first-packet cross-city jitter after sanitizing stale IPs).
    let first_list_res = run_moonlight_list(
        &runtime_paths.exe_path,
        &runtime_paths.install_dir,
        &moonlight_target,
        cancel_rx.clone(),
    )
    .await;

    let list_res = match first_list_res {
        Err(MoonlightListError::Timeout(_)) if !check_cancelled(&cancel_rx) => {
            emit_desktop_remote_event(
                app,
                DesktopRemoteEvent {
                    phase: if use_relay {
                        "tunnel_connecting".to_string()
                    } else {
                        "launching".to_string()
                    },
                    percent: None,
                    message: Some("被控端串流服务就绪较慢，正在自动重试连接...".to_string()),
                    device_id: Some(spec.device_id.clone()),
                    session_id: Some(spec.session_id.clone()),
                    transport: Some(effective_transport.clone()),
                    exit_code: None,
                },
            );
            let cancelled_during_wait = tokio::select! {
                biased;
                _ = wait_watch_true(&mut cancel_rx) => true,
                _ = tokio::time::sleep(MOONLIGHT_LIST_RETRY_DELAY) => false,
            };
            if cancelled_during_wait || check_cancelled(&cancel_rx) {
                Err(MoonlightListError::Cancelled)
            } else {
                if use_relay {
                    sanitize_moonlight_ini_for_relay_async(
                        &runtime_paths.install_dir,
                        &raw_target_host,
                        &lan_candidates,
                    )
                    .await;
                }
                run_moonlight_list(
                    &runtime_paths.exe_path,
                    &runtime_paths.install_dir,
                    &moonlight_target,
                    cancel_rx.clone(),
                )
                .await
            }
        }
        other => other,
    };

    let mut apps = match list_res {
        Ok(list) if !list.is_empty() => list,
        Err(MoonlightListError::Cancelled) => {
            return Err("远控连接已取消".to_string());
        }
        Err(MoonlightListError::Timeout(secs)) => {
            let err = format!("Moonlight list 检测超时（{secs}s）");
            if !check_cancelled(&cancel_rx) {
                emit_desktop_remote_event(
                    app,
                    DesktopRemoteEvent {
                        phase: "error".to_string(),
                        percent: None,
                        message: Some(err.clone()),
                        device_id: Some(spec.device_id.clone()),
                        session_id: Some(spec.session_id.clone()),
                        transport: Some(effective_transport.clone()),
                        exit_code: None,
                    },
                );
            }
            return Err(err);
        }
        Err(MoonlightListError::Fatal(err)) => {
            if !check_cancelled(&cancel_rx) {
                emit_desktop_remote_event(
                    app,
                    DesktopRemoteEvent {
                        phase: "error".to_string(),
                        percent: None,
                        message: Some(err.clone()),
                        device_id: Some(spec.device_id.clone()),
                        session_id: Some(spec.session_id.clone()),
                        transport: Some(effective_transport.clone()),
                        exit_code: None,
                    },
                );
            }
            return Err(err);
        }
        Ok(_) | Err(MoonlightListError::NotPaired(_)) => {
            emit_desktop_remote_event(
                app,
                DesktopRemoteEvent {
                    phase: "pairing".to_string(),
                    percent: None,
                    message: Some("首次连接该主机，正在自动完成安全免 PIN 配对...".to_string()),
                    device_id: Some(spec.device_id.clone()),
                    session_id: Some(spec.session_id.clone()),
                    transport: Some(effective_transport.clone()),
                    exit_code: None,
                },
            );

            let paired_apps = match execute_auto_pair_flow(
                &runtime_paths.exe_path,
                &runtime_paths.install_dir,
                &moonlight_target,
                &spec,
                cancel_rx.clone(),
            )
            .await
            {
                Ok(list) => list,
                Err(AutoPairError::Cancelled) => {
                    return Err("远控配对已取消".to_string());
                }
                Err(AutoPairError::Failed(err)) => {
                    if !check_cancelled(&cancel_rx) {
                        emit_desktop_remote_event(
                            app,
                            DesktopRemoteEvent {
                                phase: "error".to_string(),
                                percent: None,
                                message: Some(err.clone()),
                                device_id: Some(spec.device_id.clone()),
                                session_id: Some(spec.session_id.clone()),
                                transport: Some(effective_transport.clone()),
                                exit_code: None,
                            },
                        );
                    }
                    return Err(err);
                }
            };

            if !paired_apps.is_empty() {
                paired_apps
            } else {
                if use_relay {
                    sanitize_moonlight_ini_for_relay_async(
                        &runtime_paths.install_dir,
                        &raw_target_host,
                        &lan_candidates,
                    )
                    .await;
                }
                // Re-run list after pairing to confirm available apps (e.g. Virtual Display)
                run_moonlight_list(
                    &runtime_paths.exe_path,
                    &runtime_paths.install_dir,
                    &moonlight_target,
                    cancel_rx.clone(),
                )
                .await
                .unwrap_or_default()
            }
        }
    };

    if check_cancelled(&cancel_rx) {
        return Err("远控连接已取消".to_string());
    }

    if apps.is_empty() {
        apps.push("Desktop".to_string());
    }
    let app_name = select_moonlight_app_name(
        &apps,
        &spec.display_mode,
        spec.recommended_app_name.as_deref(),
        &spec.privacy_mode,
    );

    // 5. Launch visible Moonlight streaming window (NEVER pass CREATE_NO_WINDOW to stream!)
    // Re-sanitize Moonlight.ini right before `stream` because `list` just queried Apollo
    // `/serverinfo` and may have written stale remote/LAN IPs back into the host entry.
    if use_relay {
        sanitize_moonlight_ini_for_relay_async(
            &runtime_paths.install_dir,
            &raw_target_host,
            &lan_candidates,
        )
        .await;
    }

    emit_desktop_remote_event(
        app,
        DesktopRemoteEvent {
            phase: "launching".to_string(),
            percent: None,
            message: Some(format!("正在启动远控桌面窗口（{app_name}）...")),
            device_id: Some(spec.device_id.clone()),
            session_id: Some(spec.session_id.clone()),
            transport: Some(effective_transport.clone()),
            exit_code: None,
        },
    );

    let initial_decoder_profile = MoonlightDecoderProfile::from_tier(
        state
            .decoder_fallback_tier
            .load(Ordering::SeqCst)
            .min(MoonlightDecoderProfile::SoftwareSafe.tier()),
    );
    let mut child = match spawn_moonlight_stream_child(
        &runtime_paths.exe_path,
        &runtime_paths.install_dir,
        &moonlight_target,
        &app_name,
        &spec,
        relay_cap_kbps,
        initial_decoder_profile,
    ) {
        Ok(c) => c,
        Err(e) => {
            let err = format!("启动 Moonlight 串流进程失败：{e}");
            if !check_cancelled(&cancel_rx) {
                emit_desktop_remote_event(
                    app,
                    DesktopRemoteEvent {
                        phase: "error".to_string(),
                        percent: None,
                        message: Some(err.clone()),
                        device_id: Some(spec.device_id.clone()),
                        session_id: Some(spec.session_id.clone()),
                        transport: Some(effective_transport.clone()),
                        exit_code: None,
                    },
                );
            }
            return Err(err);
        }
    };

    if check_cancelled(&cancel_rx) {
        kill_and_reap_child(&mut child).await;
        return Err("远控连接已取消".to_string());
    }

    let child_pid = child.id();
    let mut stderr_task = child
        .stderr
        .take()
        .map(|stderr| tokio::spawn(drain_reader_tail_bounded(stderr, STREAM_STDERR_TAIL_BYTES)));
    let active_tunnel = tunnel_guard.take();
    let (kill_tx, kill_rx) = oneshot::channel::<()>();
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let (session_stop_tx, session_stop_rx) = watch::channel(false);
    let clipboard_notify = Arc::new(Notify::new());

    {
        let mut guard = state
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(ActiveRemoteSession {
            generation: my_gen,
            session_id: spec.session_id.clone(),
            device_id: spec.device_id.clone(),
            device_name: spec.device_name.clone(),
            transport: effective_transport.clone(),
            gateway_base_url: spec.gateway_base_url.clone(),
            gateway_token: spec.gateway_token.clone(),
            child_pid,
            kill_tx: Some(kill_tx),
            done_rx: Some(done_rx),
            session_stop_tx: session_stop_tx.clone(),
            clipboard_notify: Arc::clone(&clipboard_notify),
            tunnel: active_tunnel.clone(),
        });
    }

    spawn_remote_heartbeat_task(
        spec.gateway_base_url.clone(),
        spec.gateway_token.clone(),
        spec.device_id.clone(),
        spec.session_id.clone(),
        session_stop_rx.clone(),
    );
    clipboard_sync::spawn_clipboard_sync_task(
        ClipboardSyncConfig {
            gateway_base_url: spec.gateway_base_url.clone(),
            gateway_token: spec.gateway_token.clone(),
            device_id: spec.device_id.clone(),
        },
        clipboard_notify,
        session_stop_rx,
    );

    let initial_fullscreen = matches!(
        normalize_window_mode(&spec.window_mode),
        "fullscreen" | "borderless"
    );
    let initial_toolbar_seed = ToolbarSessionSeed {
        device_id: spec.device_id.clone(),
        device_name: spec.device_name.clone(),
        transport: effective_transport.clone(),
        theme_mode: spec.theme_mode.clone(),
        initial_fullscreen,
        privacy_supported: spec.privacy_supported,
        privacy_active: spec.privacy_active,
        privacy_mode: spec.privacy_mode.clone(),
        privacy_warning: spec.privacy_warning.clone(),
    };
    state.privacy_seq.fetch_add(1, Ordering::SeqCst);
    state
        .chrome
        .start_session(app.clone(), my_gen, child_pid, initial_toolbar_seed.clone());

    emit_desktop_remote_event(
        app,
        DesktopRemoteEvent {
            phase: "connected".to_string(),
            percent: Some(100),
            message: Some(if initial_decoder_profile == MoonlightDecoderProfile::HardwareDefault {
                format!("已连接 {} 远控桌面", spec.device_name)
            } else {
                format!(
                    "已连接 {} 远控桌面（{}）",
                    spec.device_name,
                    initial_decoder_profile.label_zh()
                )
            }),
            device_id: Some(spec.device_id.clone()),
            session_id: Some(spec.session_id.clone()),
            transport: Some(effective_transport.clone()),
            exit_code: None,
        },
    );

    // 6. Spawn background exit watcher with bounded automatic decoder fallback recovery:
    // if Moonlight crashes early (<=20s, e.g. legacy AMD GPU driver 0xC0000005 / AMDKMDAG TDR),
    // automatically relaunch over the same tunnel with `D3D11VA_ENABLED=0` (--video-decoder auto)
    // and then software decoding before tearing down the session.
    let watch_app = app.clone();
    let watch_active = Arc::clone(&state.active);
    let watch_chrome = Arc::clone(&state.chrome);
    let watch_current_gen = Arc::clone(&state.current_generation);
    let watch_decoder_fallback_tier = Arc::clone(&state.decoder_fallback_tier);
    let watch_device_id = spec.device_id.clone();
    let watch_device_name = spec.device_name.clone();
    let watch_session_id = spec.session_id.clone();
    let watch_transport = effective_transport.clone();
    let watch_exe_path = runtime_paths.exe_path.clone();
    let watch_install_dir = runtime_paths.install_dir.clone();
    let watch_target = moonlight_target.clone();
    let watch_app_name = app_name.clone();
    let watch_spec = spec.clone();
    let watch_raw_target_host = raw_target_host.clone();
    let watch_lan_candidates = lan_candidates.clone();

    tokio::spawn(async move {
        tokio::pin!(kill_rx);
        let mut current_profile = initial_decoder_profile;
        let final_outcome: MoonlightExitOutcome;
        let mut final_stderr_tail: Vec<u8> = Vec::new();
        let final_killed_by_user: bool;
        let final_elapsed: Duration;
        let mut terminal_error_override: Option<String> = None;

        loop {
            let attempt_started = Instant::now();
            let (outcome, killed_by_user) = tokio::select! {
                wait_res = child.wait() => {
                    let out = wait_res
                        .ok()
                        .map(MoonlightExitOutcome::from_exit_status)
                        .unwrap_or(MoonlightExitOutcome { exit_code: None, unix_signal: None });
                    (out, false)
                }
                _ = &mut kill_rx => {
                    let _ = child.kill().await;
                    let out = child
                        .wait()
                        .await
                        .ok()
                        .map(MoonlightExitOutcome::from_exit_status)
                        .unwrap_or(MoonlightExitOutcome { exit_code: None, unix_signal: None });
                    (out, true)
                }
            };
            let elapsed = attempt_started.elapsed();

            // Remember session-scoped fallback tier once a non-default decoder runs stably
            // (and never remember a tier that itself crashed natively).
            if should_remember_fallback_tier(outcome, elapsed, current_profile) {
                watch_decoder_fallback_tier.fetch_max(current_profile.tier(), Ordering::SeqCst);
            }

            let tunnel_alive = active_tunnel.as_ref().is_none_or(|t| !t.is_closed());
            let still_active_gen = watch_current_gen.load(Ordering::SeqCst) == my_gen;
            let next_profile_opt = if still_active_gen && tunnel_alive {
                should_auto_retry_after_early_exit(outcome, elapsed, killed_by_user, current_profile)
            } else {
                None
            };

            if let Some(next_profile) = next_profile_opt {
                // Capture bounded stderr from the failed attempt for diagnostics before aborting
                let prev_stderr_summary = if let Some(mut handle) = stderr_task.take() {
                    let bytes = match tokio::time::timeout(
                        STREAM_RETRY_STDERR_JOIN_TIMEOUT,
                        &mut handle,
                    )
                    .await
                    {
                        Ok(Ok(b)) => b,
                        Ok(Err(_)) => Vec::new(),
                        Err(_) => {
                            handle.abort();
                            Vec::new()
                        }
                    };
                    format_stderr_diagnostic_tail(&bytes, 120)
                } else {
                    None
                };

                let live_tb = watch_chrome.toolbar_state();
                let mut retry_seed = initial_toolbar_seed.clone();
                if live_tb.device_id == watch_device_id {
                    retry_seed.privacy_supported = live_tb.privacy_supported;
                    retry_seed.privacy_active = live_tb.privacy_active;
                    retry_seed.privacy_mode = live_tb.privacy_mode;
                    retry_seed.privacy_warning = live_tb.privacy_warning;
                    retry_seed.theme_mode = Some(live_tb.theme_mode);
                    retry_seed.initial_fullscreen = live_tb.fullscreen;
                }
                watch_chrome.stop_session_for_generation(my_gen, &watch_app);

                let native_crash = is_native_crash_outcome(outcome);
                let code_desc = match (outcome.exit_code, outcome.unix_signal) {
                    (Some(c), _) if c < 0 => format!("（{}）", format_exit_code_hex(c)),
                    (_, Some(sig)) => format!("（signal {sig}）"),
                    (Some(c), _) => format!("（退出码 {c}）"),
                    (None, None) => String::new(),
                };
                let diag_suffix = prev_stderr_summary
                    .as_deref()
                    .map(|d| format!(" [{d}]"))
                    .unwrap_or_default();
                let retry_msg = if native_crash {
                    format!(
                        "检测到显卡硬解异常闪退{code_desc}，正在切换{}自动重连...{diag_suffix}",
                        next_profile.label_zh()
                    )
                } else {
                    format!(
                        "远控引擎异常退出{code_desc}，正在尝试切换{}重连...{diag_suffix}",
                        next_profile.label_zh()
                    )
                };
                emit_desktop_remote_event(
                    &watch_app,
                    DesktopRemoteEvent {
                        phase: "launching".to_string(),
                        percent: None,
                        message: Some(retry_msg),
                        device_id: Some(watch_device_id.clone()),
                        session_id: Some(watch_session_id.clone()),
                        transport: Some(watch_transport.clone()),
                        exit_code: outcome.exit_code,
                    },
                );

                // Brief cooldown lets Windows GPU TDR recovery settle while staying instantly cancellable
                let cancelled_during_cooldown = tokio::select! {
                    biased;
                    _ = &mut kill_rx => true,
                    _ = tokio::time::sleep(DECODER_CRASH_RETRY_DELAY) => false,
                };
                if cancelled_during_cooldown
                    || watch_current_gen.load(Ordering::SeqCst) != my_gen
                {
                    final_outcome = outcome;
                    final_killed_by_user = true;
                    final_elapsed = elapsed;
                    break;
                }
                if active_tunnel.as_ref().is_some_and(|t| t.is_closed()) {
                    final_outcome = outcome;
                    final_killed_by_user = false;
                    final_elapsed = elapsed;
                    terminal_error_override = Some(format!(
                        "远控引擎异常退出{code_desc}，且中继隧道已断开，请点击重试"
                    ));
                    break;
                }

                if use_relay {
                    sanitize_moonlight_ini_for_relay_async(
                        &watch_install_dir,
                        &watch_raw_target_host,
                        &watch_lan_candidates,
                    )
                    .await;
                }

                // Re-check cancellation & active session right before spawning to avoid ghost windows
                let still_valid_before_spawn = watch_current_gen.load(Ordering::SeqCst) == my_gen
                    && matches!(kill_rx.as_mut().try_recv(), Err(oneshot::error::TryRecvError::Empty))
                    && {
                        let guard = watch_active
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.as_ref().is_some_and(|s| s.generation == my_gen)
                    };
                if !still_valid_before_spawn {
                    final_outcome = outcome;
                    final_killed_by_user = true;
                    final_elapsed = elapsed;
                    break;
                }

                match spawn_moonlight_stream_child(
                    &watch_exe_path,
                    &watch_install_dir,
                    &watch_target,
                    &watch_app_name,
                    &watch_spec,
                    relay_cap_kbps,
                    next_profile,
                ) {
                    Ok(next_child) => {
                        let new_pid = next_child.id();
                        child = next_child;
                        stderr_task = child.stderr.take().map(|stderr| {
                            tokio::spawn(drain_reader_tail_bounded(stderr, STREAM_STDERR_TAIL_BYTES))
                        });
                        // Atomically bind new PID only if this generation is still active
                        let committed = {
                            let mut guard = watch_active
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            if watch_current_gen.load(Ordering::SeqCst) == my_gen {
                                if let Some(sess) = guard.as_mut().filter(|s| s.generation == my_gen) {
                                    sess.child_pid = new_pid;
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        };
                        if !committed {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            if let Some(handle) = stderr_task.take() {
                                handle.abort();
                            }
                            final_outcome = MoonlightExitOutcome {
                                exit_code: None,
                                unix_signal: None,
                            };
                            final_killed_by_user = true;
                            final_elapsed = elapsed;
                            break;
                        }
                        current_profile = next_profile;
                        watch_chrome.start_session(watch_app.clone(), my_gen, new_pid, retry_seed);
                        if watch_current_gen.load(Ordering::SeqCst) == my_gen {
                            emit_desktop_remote_event(
                                &watch_app,
                                DesktopRemoteEvent {
                                    phase: "connected".to_string(),
                                    percent: Some(100),
                                    message: Some(format!(
                                        "已切换{}恢复连接 {}",
                                        next_profile.label_zh(),
                                        watch_device_name
                                    )),
                                    device_id: Some(watch_device_id.clone()),
                                    session_id: Some(watch_session_id.clone()),
                                    transport: Some(watch_transport.clone()),
                                    exit_code: None,
                                },
                            );
                        }
                        continue;
                    }
                    Err(spawn_err) => {
                        final_outcome = outcome;
                        final_killed_by_user = false;
                        final_elapsed = elapsed;
                        terminal_error_override = Some(format!(
                            "远控引擎异常退出{code_desc}，自动切换{}失败：{spawn_err}",
                            next_profile.label_zh()
                        ));
                        break;
                    }
                }
            }

            final_outcome = outcome;
            final_killed_by_user = killed_by_user;
            final_elapsed = elapsed;
            if !outcome.is_clean_zero() {
                if let Some(mut handle) = stderr_task.take() {
                    final_stderr_tail = match tokio::time::timeout(
                        STREAM_STDERR_JOIN_TIMEOUT,
                        &mut handle,
                    )
                    .await
                    {
                        Ok(Ok(bytes)) => bytes,
                        Ok(Err(_)) => Vec::new(),
                        Err(_) => {
                            handle.abort();
                            Vec::new()
                        }
                    };
                }
            } else if let Some(handle) = stderr_task.take() {
                handle.abort();
            }
            break;
        }

        let _ = session_stop_tx.send(true);
        watch_chrome.stop_session_for_generation(my_gen, &watch_app);

        if let Some(tunnel) = active_tunnel {
            tunnel.shutdown();
        }

        let was_current_active = {
            let mut guard = watch_active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let matched = guard
                .as_ref()
                .is_some_and(|sess| sess.generation == my_gen);
            if matched {
                let _ = guard.take();
            }
            matched
        };

        let _ = done_tx.send(());

        if was_current_active && watch_current_gen.load(Ordering::SeqCst) == my_gen {
            let is_crash_error = terminal_error_override.is_some()
                || (!final_killed_by_user
                    && !final_outcome.is_clean_zero()
                    && (final_elapsed <= EARLY_DECODER_CRASH_WINDOW
                        || is_native_crash_outcome(final_outcome)));
            let exit_message = terminal_error_override.unwrap_or_else(|| {
                build_stream_exited_message_for_outcome(final_outcome, &final_stderr_tail)
            });
            emit_desktop_remote_event(
                &watch_app,
                DesktopRemoteEvent {
                    phase: if is_crash_error {
                        "error".to_string()
                    } else {
                        "exited".to_string()
                    },
                    percent: None,
                    message: Some(exit_message),
                    device_id: Some(watch_device_id),
                    session_id: Some(watch_session_id),
                    transport: Some(watch_transport),
                    exit_code: final_outcome.exit_code,
                },
            );
        } else if let Some(handle) = stderr_task.take() {
            handle.abort();
        }
    });

    Ok(state.runtime_status())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_spec() -> DesktopRemoteLaunchSpec {
        DesktopRemoteLaunchSpec {
            device_id: "dev-win-01".to_string(),
            device_name: "Studio PC".to_string(),
            host_address: "198.51.100.12".to_string(),
            lan_hosts: vec!["198.51.100.12".to_string(), "198.51.100.13".to_string()],
            https_port: 47984,
            http_port: 47989,
            session_id: "sess-1".to_string(),
            ticket: "tok-1".to_string(),
            transport: "auto".to_string(),
            display_mode: "primary".to_string(),
            window_mode: "borderless".to_string(),
            width: 2560,
            height: 1440,
            fps: 120,
            bitrate_kbps: 35_000,
            prefer_hevc: true,
            audio_enabled: true,
            view_only: false,
            relay_host: "relay.example.com".to_string(),
            relay_port: 443,
            relay_sni: "catremote-v1.internal".to_string(),
            relay_cert_sha256: "a".repeat(64),
            relay_node_id: "node-a".to_string(),
            gateway_base_url: "https://gateway.example.com".to_string(),
            gateway_token: "test_token_short".to_string(),
            mirror_prefix: None,
            theme_mode: None,
            privacy_supported: false,
            privacy_active: false,
            privacy_mode: "none".to_string(),
            privacy_warning: None,
            recommended_app_name: None,
        }
    }

    #[test]
    fn four_digit_pin_format_and_entropy() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..32 {
            let pin = generate_four_digit_pin();
            assert_eq!(pin.len(), 4);
            assert!(pin.bytes().all(|b| b.is_ascii_digit()));
            seen.insert(pin);
        }
        assert!(seen.len() > 1, "PIN generator must not return a constant");
    }

    #[test]
    fn moonlight_cli_stream_args_match_spec_and_clamp_relay_bitrate() {
        let spec = sample_spec();
        let args = build_moonlight_stream_args("198.51.100.12", "Desktop", &spec, None);
        assert_eq!(args[0], "stream");
        assert_eq!(args[1], "198.51.100.12");
        assert_eq!(args[2], "Desktop");
        assert!(args.windows(2).any(|w| w == ["--resolution", "2560x1440"]));
        assert!(args.windows(2).any(|w| w == ["--fps", "120"]));
        assert!(args.windows(2).any(|w| w == ["--bitrate", "35000"]));
        assert!(!args.iter().any(|a| a == "--packet-size"));
        assert!(args.windows(2).any(|w| w == ["--display-mode", "borderless"]));
        assert!(!args.iter().any(|a| a == "--no-vsync"));
        assert!(!args.iter().any(|a| a == "--no-frame-pacing"));
        assert!(args.windows(2).any(|w| w == ["--video-decoder", "hardware"]));
        assert!(args.windows(2).any(|w| w == ["--video-codec", "HEVC"]));
        assert!(args.iter().any(|a| a == "--absolute-mouse"));
        assert!(args.windows(2).any(|w| w == ["--capture-system-keys", "always"]));
        assert!(!args.iter().any(|a| a == "--quit-after"));
        assert!(args.iter().any(|a| a == "--no-audio-on-host"));
        assert!(args.iter().any(|a| a == "--keep-awake"));
        assert!(!args.iter().any(|a| a == "--mute-on-focus-loss"));

        // Relay 443 clamping: high relay cap clamps to 20_000, lower cap respects cap, zero cap defaults to 18_000
        let relay_high_cap = build_moonlight_stream_args("127.0.0.2", "Desktop", &spec, Some(45_000));
        assert!(relay_high_cap.windows(2).any(|w| w == ["--bitrate", "20000"]));
        assert!(!relay_high_cap.iter().any(|a| a == "--packet-size"));

        let relay_low_cap = build_moonlight_stream_args("127.0.0.2", "Desktop", &spec, Some(12_000));
        assert!(relay_low_cap.windows(2).any(|w| w == ["--bitrate", "12000"]));

        let relay_zero_cap = build_moonlight_stream_args("127.0.0.2", "Desktop", &spec, Some(0));
        assert!(relay_zero_cap.windows(2).any(|w| w == ["--bitrate", "18000"]));

        assert_eq!(resolve_effective_bitrate_kbps(10_000, Some(0)), 10_000);
        assert_eq!(resolve_effective_bitrate_kbps(35_000, None), 35_000);

        // Zero resolution omits --resolution; audio_enabled=false adds --mute-on-focus-loss; H.264 codec
        let mut muted_spec = sample_spec();
        muted_spec.width = 0;
        muted_spec.height = 0;
        muted_spec.prefer_hevc = false;
        muted_spec.audio_enabled = false;
        muted_spec.window_mode = "unknown_mode".to_string();
        let args2 =
            build_moonlight_stream_args("198.51.100.12", "Virtual Display", &muted_spec, None);
        assert!(!args2.iter().any(|a| a == "--resolution"));
        assert!(args2.windows(2).any(|w| w == ["--video-codec", "H.264"]));
        assert!(args2.windows(2).any(|w| w == ["--display-mode", "windowed"]));
        assert!(args2.iter().any(|a| a == "--no-vsync"));
        assert!(args2.iter().any(|a| a == "--no-frame-pacing"));
        assert!(args2.iter().any(|a| a == "--mute-on-focus-loss"));

        // Exclusive fullscreen maps to borderless fullscreen for seamless overlay & exit compatibility
        assert_eq!(normalize_window_mode("fullscreen"), "borderless");
        assert_eq!(normalize_window_mode("FULLSCREEN"), "borderless");
        assert_eq!(normalize_window_mode("borderless"), "borderless");
        assert_eq!(normalize_window_mode("windowed"), "windowed");
        let mut fs_spec = sample_spec();
        fs_spec.window_mode = "fullscreen".to_string();
        let fs_args = build_moonlight_stream_args("198.51.100.12", "Desktop", &fs_spec, None);
        assert!(fs_args.windows(2).any(|w| w == ["--display-mode", "borderless"]));
    }

    #[test]
    fn lan_probe_candidates_dedup_and_exclude_relay_host() {
        let mut spec = sample_spec();
        spec.lan_hosts = vec![
            " 198.51.100.12 ".to_string(),
            "relay.example.com".to_string(),
            "198.51.100.13".to_string(),
            "198.51.100.12".to_string(),
        ];
        spec.host_address = "RELAY.EXAMPLE.COM".to_string();
        assert_eq!(
            collect_lan_probe_candidates(&spec),
            vec!["198.51.100.12", "198.51.100.13"]
        );
    }

    #[test]
    fn gateway_base_url_blocks_public_http_userinfo_and_link_local() {
        let lan_a = Ipv4Addr::new(10, 0, 0, 8);
        let lan_b = Ipv4Addr::new(172, 16, 5, 2);
        let lan_c = Ipv4Addr::new(192, 168, 1, 25);
        let cgnat = Ipv4Addr::new(100, 64, 1, 10);
        let link_local = Ipv4Addr::new(169, 254, 169, 254);

        // Allowed HTTPS and local/private HTTP
        assert_eq!(
            validate_gateway_base_url("https://gw.example.com/").unwrap(),
            "https://gw.example.com"
        );
        assert!(validate_gateway_base_url("http://localhost:19800").is_ok());
        assert!(validate_gateway_base_url("http://127.0.0.1:19800").is_ok());
        assert!(validate_gateway_base_url("http://[::1]:19800").is_ok());
        assert!(validate_gateway_base_url(&format!("http://{lan_a}:19800")).is_ok());
        assert!(validate_gateway_base_url(&format!("http://{lan_b}:19800")).is_ok());
        assert!(validate_gateway_base_url(&format!("http://{lan_c}:19800")).is_ok());
        assert!(validate_gateway_base_url(&format!("http://{cgnat}:19800")).is_ok());

        // Rejected public HTTP, userinfo '@', query/fragment, and 169.254/16 link-local
        assert!(validate_gateway_base_url("http://gw.example.com").is_err());
        assert!(validate_gateway_base_url("http://198.51.100.20:19800").is_err());
        assert!(validate_gateway_base_url("http://127.0.0.1@evil.example.com").is_err());
        assert!(validate_gateway_base_url("https://user:pass@gw.example.com").is_err());
        assert!(validate_gateway_base_url("https://gw.example.com?x=1").is_err());
        assert!(validate_gateway_base_url("https://gw.example.com#frag").is_err());
        assert!(validate_gateway_base_url(&format!("http://{link_local}")).is_err());
        assert!(validate_gateway_base_url(&format!("https://{link_local}")).is_err());
        assert!(validate_gateway_base_url("http://[fe80::1]:19800").is_err());
        assert!(validate_gateway_base_url("https://[fe80::1]").is_err());
        assert!(validate_gateway_base_url("ftp://gw.example.com").is_err());
    }

    #[test]
    fn gateway_pair_and_prepare_fallback_json_contracts() {
        // /api/v1/remote/pair responses
        assert!(parse_gateway_pair_confirmed(
            r#"{"ok":true,"data":{"paired":true}}"#
        ));
        assert!(parse_gateway_pair_confirmed(
            r#"{"ok":true,"data":{"auto_paired":true}}"#
        ));
        assert!(parse_gateway_pair_confirmed(r#"{"paired":true}"#));
        assert!(parse_gateway_pair_confirmed(r#"{"auto_paired":true}"#));
        assert!(!parse_gateway_pair_confirmed(
            r#"{"ok":true,"data":{"paired":false,"auto_paired":false}}"#
        ));
        assert!(!parse_gateway_pair_confirmed(r#"{"ok":true}"#));
        assert!(!parse_gateway_pair_confirmed(
            r#"{"ok":false,"data":{"paired":true}}"#
        ));
        assert!(!parse_gateway_pair_confirmed("not-json"));

        // 404 fallback /api/v1/remote/session/prepare responses
        assert_eq!(
            parse_prepare_fallback_result(
                r#"{"ok":true,"data":{"session_id":"temp-9","pairing":{"paired":true}}}"#
            ),
            (Some("temp-9".to_string()), true)
        );
        assert_eq!(
            parse_prepare_fallback_result(
                r#"{"ok":true,"data":{"session_id":"temp-10","pairing":{"auto_paired":true}}}"#
            ),
            (Some("temp-10".to_string()), true)
        );
        assert_eq!(
            parse_prepare_fallback_result(
                r#"{"ok":true,"session_id":"temp-11","pairing":{"paired":false}}"#
            ),
            (Some("temp-11".to_string()), false)
        );
        // Empty or missing session_id yields None so caller never sends an unscoped /stop
        assert_eq!(
            parse_prepare_fallback_result(
                r#"{"ok":true,"data":{"session_id":"  ","pairing":{"paired":true}}}"#
            ),
            (None, true)
        );
        assert_eq!(
            parse_prepare_fallback_result(r#"{"ok":true,"data":{}}"#),
            (None, false)
        );
    }

    #[test]
    fn moonlight_list_failure_classification_distinguishes_not_paired_from_fatal() {
        assert!(matches!(
            classify_moonlight_list_failure("", "Host 127.0.0.2 has not been paired", Some(1)),
            MoonlightListError::NotPaired(_)
        ));
        assert!(matches!(
            classify_moonlight_list_failure("Computer is not paired with this client", "", Some(1)),
            MoonlightListError::NotPaired(_)
        ));
        assert!(matches!(
            classify_moonlight_list_failure("", "主机 Training-PC 未配对。请在请求游戏列表前使用 Moonlight 配对。", Some(-1)),
            MoonlightListError::NotPaired(_)
        ));
        // Real Chinese Windows CP936 (GBK) raw bytes from Qt stderr: "主机 PC 未配对"
        let gbk_stderr: &[u8] = &[
            0xD6, 0xF7, 0xBB, 0xFA, 0x20, b'P', b'C', 0x20,
            0xCE, 0xB4, 0xC5, 0xE4, 0xB6, 0xD4,
        ];
        assert!(matches!(
            classify_moonlight_list_failure_bytes(&[], gbk_stderr, Some(-1)),
            MoonlightListError::NotPaired(_)
        ));
        assert!(matches!(
            classify_moonlight_list_failure("", "Failed to connect to host: Connection refused", Some(1)),
            MoonlightListError::Fatal(_)
        ));
        assert!(matches!(
            classify_moonlight_list_failure("", "Operation timed out", Some(1)),
            MoonlightListError::Fatal(_)
        ));
    }

    #[test]
    fn app_selection_and_target_host_formatting() {
        let apps = parse_moonlight_list_output("Desktop\r\n  Virtual Display \nSteam\n");
        assert_eq!(apps, vec!["Desktop", "Virtual Display", "Steam"]);

        assert_eq!(
            select_moonlight_app_name(&apps, "primary", None, "none"),
            "Desktop"
        );
        assert_eq!(
            select_moonlight_app_name(&apps, "virtual_20_9", None, "none"),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(&apps, "virtual_custom", None, "none"),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(&["Desktop".to_string()], "virtual_20_9", None, "none"),
            "Desktop"
        );

        // Hardware virtual_exclusive privacy automatically picks Virtual Display even when display_mode is primary
        assert_eq!(
            select_moonlight_app_name(&apps, "primary", None, "virtual_exclusive"),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(&apps, "primary", None, "capture_exempt_curtain"),
            "Desktop"
        );

        // Explicit recommended_app_name matches case-insensitively first, then falls back to virtual or direct name
        assert_eq!(
            select_moonlight_app_name(&apps, "primary", Some("virtual display"), "none"),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(&apps, "primary", Some("Virtual Screen"), "virtual_exclusive"),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(
                &["Desktop".to_string()],
                "primary",
                Some("Virtual Display"),
                "virtual_exclusive"
            ),
            "Virtual Display"
        );
        assert_eq!(
            select_moonlight_app_name(&[], "primary", Some("Virtual Display"), "none"),
            "Virtual Display"
        );

        assert_eq!(format_moonlight_target("127.0.0.2", 47989), "127.0.0.2");
        assert_eq!(
            format_moonlight_target("127.0.0.2", 48989),
            "127.0.0.2:48989"
        );
        assert_eq!(format_moonlight_target("::1", 48989), "[::1]:48989");
    }

    #[tokio::test]
    async fn heartbeat_payload_and_clipboard_notify_routing() {
        let payload = build_remote_heartbeat_payload("dev-win-01", "sess-42");
        assert_eq!(payload["action"], "heartbeat");
        assert_eq!(payload["device_id"], "dev-win-01");
        assert_eq!(payload["session_id"], "sess-42");

        let state = DesktopRemoteState::default();
        assert!(!state.notify_clipboard(None));
        assert!(!state.notify_clipboard(Some("dev-win-01")));

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let notify = Arc::new(Notify::new());
        {
            let mut guard = state.active.lock().unwrap();
            *guard = Some(ActiveRemoteSession {
                generation: 1,
                session_id: "sess-42".to_string(),
                device_id: "dev-win-01".to_string(),
                device_name: "Studio PC".to_string(),
                transport: "lan".to_string(),
                gateway_base_url: "https://gateway.example.com".to_string(),
                gateway_token: "test_token_short".to_string(),
                child_pid: None,
                kill_tx: None,
                done_rx: None,
                session_stop_tx: stop_tx.clone(),
                clipboard_notify: Arc::clone(&notify),
                tunnel: None,
            });
        }

        // Non-matching device_id does not wake the session
        assert!(!state.notify_clipboard(Some("other-device")));
        // Matching device_id and None both wake the active session
        assert!(state.notify_clipboard(Some("DEV-WIN-01")));
        notify.notified().await;
        assert!(state.notify_clipboard(None));
        notify.notified().await;

        // cleanup_sync deterministically signals session_stop_tx
        state.cleanup_sync();
        wait_session_stop(&mut stop_rx).await;
        assert!(*stop_rx.borrow());
        assert!(!state.notify_clipboard(None));
    }

    #[tokio::test]
    async fn stderr_bounded_tail_keeps_last_2kib_and_never_grows_unbounded() {
        // Stream 12 KiB in irregular chunks across a duplex pipe to verify continuous drain
        let (mut writer, reader) = tokio::io::duplex(256);
        let drain_task =
            tokio::spawn(drain_reader_tail_bounded(reader, STREAM_STDERR_TAIL_BYTES));

        let mut expected_all = Vec::new();
        for i in 0..120u32 {
            let line = format!("stderr-line-{i:04}-payload-0123456789abcdef0123456789abcdef\n");
            expected_all.extend_from_slice(line.as_bytes());
            writer
                .write_all(line.as_bytes())
                .await
                .expect("write stderr chunk");
        }
        drop(writer);

        let captured = drain_task.await.expect("drain task finishes");
        assert_eq!(captured.len(), STREAM_STDERR_TAIL_BYTES);
        assert_eq!(
            captured.as_slice(),
            &expected_all[expected_all.len() - STREAM_STDERR_TAIL_BYTES..]
        );

        // Single oversized chunk (> 2 KiB) also keeps exact trailing 2048 bytes
        let mut single_buf = Vec::new();
        let big_chunk: Vec<u8> = (0..5000).map(|i| b'a' + (i % 26) as u8).collect();
        push_bounded_tail(&mut single_buf, &big_chunk, STREAM_STDERR_TAIL_BYTES);
        assert_eq!(single_buf.len(), STREAM_STDERR_TAIL_BYTES);
        assert_eq!(
            single_buf.as_slice(),
            &big_chunk[big_chunk.len() - STREAM_STDERR_TAIL_BYTES..]
        );
    }

    #[test]
    fn stderr_diagnostic_tail_strips_controls_redacts_secrets_and_caps_240_chars() {
        // ANSI escapes, control bytes, secrets, and local user paths are sanitized
        let raw = concat!(
            "Info: normal startup\n",
            "\x1b[31mERROR\x1b[0m\x07: Authorization: Bearer super_secret_999 ",
            "token=tok_leak_1 --pin 4829 path=C:\\Users\\Alice\\AppData\\Moonlight.ini\t\x00\n",
            "Video stream terminated: code=-1\r\n"
        );
        let diag = format_stderr_diagnostic_tail(raw.as_bytes(), STREAM_STDERR_SUMMARY_MAX_CHARS)
            .expect("must extract diagnostic tail");
        assert!(!diag.contains('\x1b'));
        assert!(!diag.contains('\x07'));
        assert!(!diag.contains('\x00'));
        assert!(!diag.contains("super_secret_999"));
        assert!(!diag.contains("tok_leak_1"));
        assert!(!diag.contains("4829"));
        assert!(!diag.contains("Alice"));
        assert!(diag.contains("Authorization: Bearer [REDACTED]"));
        assert!(diag.contains("token=[REDACTED]"));
        assert!(diag.contains("--pin [REDACTED]"));
        assert!(diag.contains("C:\\Users\\<user>\\AppData\\Moonlight.ini"));
        assert!(diag.contains("Video stream terminated: code=-1"));

        // Leading sliced UTF-8 continuation bytes from 2 KiB tail truncation do not yield U+FFFD
        let mut mid_utf8 = vec![0x80u8, 0xBFu8];
        mid_utf8.extend_from_slice("解码器初始化失败".as_bytes());
        let utf8_diag =
            format_stderr_diagnostic_tail(&mid_utf8, STREAM_STDERR_SUMMARY_MAX_CHARS)
                .expect("valid utf8 after continuation skip");
        assert_eq!(utf8_diag, "解码器初始化失败");

        // Lines longer than 240 chars are strictly bounded to <= 240 chars
        let long_line = format!("Fatal: {}", "中".repeat(320));
        let capped =
            format_stderr_diagnostic_tail(long_line.as_bytes(), STREAM_STDERR_SUMMARY_MAX_CHARS)
                .expect("capped diagnostic");
        assert_eq!(capped.chars().count(), STREAM_STDERR_SUMMARY_MAX_CHARS);
        assert!(capped.ends_with("..."));

        // Exit message: exit_code == Some(0) suppresses stderr; non-zero appends sanitized tail
        assert_eq!(
            build_stream_exited_message(Some(0), b"non-fatal Qt warning\n"),
            "远控桌面会话已结束"
        );
        assert_eq!(
            build_stream_exited_message(Some(1), b"Connection refused\n"),
            "远控桌面会话已结束（Connection refused）"
        );
        assert_eq!(
            build_stream_exited_message(None, b"   \x00\x1b[0m  \n"),
            "远控桌面会话已结束"
        );
    }

    #[test]
    fn privacy_mode_normalization_and_toggle_response_parsing() {
        assert_eq!(normalize_privacy_mode_wire(Some("auto")), "auto");
        assert_eq!(
            normalize_privacy_mode_wire(Some("VIRTUAL_EXCLUSIVE")),
            "virtual_exclusive"
        );
        assert_eq!(
            normalize_privacy_mode_wire(Some(" capture_exempt_curtain ")),
            "capture_exempt_curtain"
        );
        assert_eq!(normalize_privacy_mode_wire(Some("none")), "none");
        assert_eq!(normalize_privacy_mode_wire(Some("invalid")), "none");
        assert_eq!(normalize_privacy_mode_wire(None), "none");

        // Request mode resolution for toggle_privacy
        assert_eq!(
            resolve_toggle_privacy_request_mode(false, Some("capture_exempt_curtain"), "virtual_exclusive"),
            None
        );
        assert_eq!(
            resolve_toggle_privacy_request_mode(true, Some("auto"), "none"),
            Some("auto")
        );
        assert_eq!(
            resolve_toggle_privacy_request_mode(true, Some("none"), "virtual_exclusive"),
            Some("virtual_exclusive")
        );
        assert_eq!(
            resolve_toggle_privacy_request_mode(true, None, "none"),
            Some("capture_exempt_curtain")
        );

        // Wrapped gateway `data` envelope
        let wrapped = parse_privacy_toggle_response(
            r#"{"ok":true,"data":{"privacy_active":true,"privacy_mode":"capture_exempt_curtain","privacy_warning":null,"supported":true}}"#,
            Some("capture_exempt_curtain"),
        )
        .expect("wrapped privacy response must parse");
        assert_eq!(
            wrapped,
            ParsedPrivacyToggleResponse {
                privacy_active: true,
                privacy_mode: "capture_exempt_curtain".to_string(),
                privacy_warning: None,
                privacy_supported: Some(true),
            }
        );

        // Top-level object with warning & alias `warning`
        let top_level = parse_privacy_toggle_response(
            r#"{"privacy_active":true,"privacy_mode":"virtual_exclusive","privacy_warning":"  物理屏幕未完全关闭  "}"#,
            Some("auto"),
        )
        .expect("top-level privacy response must parse");
        assert!(top_level.privacy_active);
        assert_eq!(top_level.privacy_mode, "virtual_exclusive");
        assert_eq!(
            top_level.privacy_warning.as_deref(),
            Some("物理屏幕未完全关闭")
        );
        assert_eq!(top_level.privacy_supported, Some(true));

        let alias_warn = parse_privacy_toggle_response(
            r#"{"ok":true,"data":{"privacy_active":true,"privacy_mode":"capture_exempt_curtain","warning":"physical_display_active"}}"#,
            Some("capture_exempt_curtain"),
        )
        .expect("alias warning field must parse");
        assert_eq!(
            alias_warn.privacy_warning.as_deref(),
            Some("physical_display_active")
        );

        // Disabling resets mode to "none"
        let disabled = parse_privacy_toggle_response(
            r#"{"ok":true,"data":{"privacy_active":false,"privacy_mode":"capture_exempt_curtain"}}"#,
            None,
        )
        .expect("disabled privacy response must parse");
        assert!(!disabled.privacy_active);
        assert_eq!(disabled.privacy_mode, "none");
        assert_eq!(disabled.privacy_warning, None);

        // HTTP 200 with ok:true and supported:false must fail as Unsupported (never false-green)
        let err_200_unsupported = parse_privacy_toggle_response(
            r#"{"ok":true,"data":{"supported":false}}"#,
            Some("capture_exempt_curtain"),
        )
        .unwrap_err();
        assert!(matches!(
            err_200_unsupported,
            PrivacyToggleParseError::Unsupported(ref m) if m.contains("暂不支持隐私黑屏")
        ));

        // Empty 200 body must return Err instead of optimistic privacy_active = true
        let err_empty = parse_privacy_toggle_response("   ", Some("capture_exempt_curtain"))
            .unwrap_err();
        assert_eq!(
            err_empty,
            PrivacyToggleParseError::Failed("隐私黑屏接口返回空响应".to_string())
        );

        // Missing boolean privacy_active must return Err instead of optimistic fallback
        let err_missing_active = parse_privacy_toggle_response(
            r#"{"ok":true,"data":{"privacy_mode":"capture_exempt_curtain"}}"#,
            Some("capture_exempt_curtain"),
        )
        .unwrap_err();
        assert_eq!(
            err_missing_active,
            PrivacyToggleParseError::Failed("网关未返回有效的隐私黑屏状态".to_string())
        );

        // ok: false surfaces explicit error_message / error / error_code or unsupported message
        let err_unsupported = parse_privacy_toggle_response(
            r#"{"ok":false,"supported":false}"#,
            Some("capture_exempt_curtain"),
        )
        .unwrap_err();
        assert!(matches!(
            err_unsupported,
            PrivacyToggleParseError::Unsupported(ref m) if m.contains("暂不支持隐私黑屏")
        ));

        let err_error_message = parse_privacy_toggle_response(
            r#"{"ok":false,"error_code":"PRIVACY_LOCKED","error_message":"目标桌面已锁屏，无法创建隐私幕布","error":"generic"}"#,
            Some("capture_exempt_curtain"),
        )
        .unwrap_err();
        assert_eq!(
            err_error_message,
            PrivacyToggleParseError::Failed("目标桌面已锁屏，无法创建隐私幕布".to_string())
        );

        let err_code_fallback = parse_privacy_toggle_response(
            r#"{"ok":false,"error_code":"SUDOVDA_REQUIRED"}"#,
            Some("virtual_exclusive"),
        )
        .unwrap_err();
        assert_eq!(
            err_code_fallback,
            PrivacyToggleParseError::Failed("SUDOVDA_REQUIRED".to_string())
        );

        assert_eq!(
            extract_gateway_error_message(
                r#"{"data":{"error_message":"子对象优先"},"error_message":"顶层次之"}"#
            )
            .as_deref(),
            Some("子对象优先")
        );
        assert!(is_device_not_found_error(
            r#"{"ok":false,"error_code":"DEVICE_NOT_FOUND","error_message":"Unknown remote device"}"#
        ));
        assert!(!is_device_not_found_error(r#"{"error":"Not Found"}"#));
        assert!(!is_device_not_found_error(""));

        assert!(parse_privacy_toggle_response("not-json", None).is_err());

        let state = DesktopRemoteState::default();
        assert_eq!(state.privacy_seq.load(Ordering::SeqCst), 0);
        assert_eq!(state.privacy_seq.fetch_add(1, Ordering::SeqCst) + 1, 1);
    }

    #[test]
    fn sanitize_moonlight_ini_strips_stale_relay_remote_and_lan_addresses() {
        let ini = concat!(
            "[General]\r\n",
            "certificate=@ByteArray(FAKECERT)\r\n",
            "latestsupportedversion-v1=99.99.99.99\r\n",
            "\r\n",
            "[hosts]\r\n",
            "1\\hostname=Training-Host\r\n",
            "1\\uuid=11111111-2222-3333-4444-555555555555\r\n",
            "1\\localaddress=198.51.100.25\r\n",
            "1\\localport=47989\r\n",
            "1\\remoteaddress=203.0.113.132\r\n",
            "1\\remoteport=47989\r\n",
            "1\\ipv6address=2001:db8::1\r\n",
            "1\\ipv6port=47989\r\n",
            "1\\manualaddress=127.0.0.2\r\n",
            "1\\manualport=47989\r\n",
            "1\\srvcert=@ByteArray(SRVCERT)\r\n",
            "1\\apps\\1\\name=Desktop\r\n",
            "2\\hostname=Other-LAN-Host\r\n",
            "2\\localaddress=192.0.2.50\r\n",
            "2\\localport=47989\r\n",
            "2\\remoteaddress=203.0.113.99\r\n",
            "2\\remoteport=47989\r\n",
            "2\\manualaddress=192.0.2.50\r\n",
            "size=2\r\n",
            "\r\n",
            "[gcmapping]\r\n",
            "size=0\r\n"
        );

        let updated = sanitize_moonlight_ini_content_for_relay(
            ini,
            "127.0.0.2",
            &["198.51.100.25".to_string()],
        )
        .expect("should sanitize stale relay host addresses");

        // Preserves CRLF line endings, certs, UUID, app entries, and manualaddress
        assert!(updated.contains("\r\n"));
        assert!(updated.contains("certificate=@ByteArray(FAKECERT)\r\n"));
        assert!(updated.contains("1\\srvcert=@ByteArray(SRVCERT)\r\n"));
        assert!(updated.contains("1\\apps\\1\\name=Desktop\r\n"));
        assert!(updated.contains("1\\manualaddress=127.0.0.2\r\n"));
        assert!(updated.contains("1\\manualport=47989\r\n"));

        // Clears stale LAN, VPN remote, and IPv6 addresses on matched relay host 1
        assert!(updated.contains("1\\localaddress=\r\n"));
        assert!(updated.contains("1\\localport=0\r\n"));
        assert!(updated.contains("1\\remoteaddress=\r\n"));
        assert!(updated.contains("1\\remoteport=0\r\n"));
        assert!(updated.contains("1\\ipv6address=\r\n"));
        assert!(updated.contains("1\\ipv6port=0\r\n"));

        // Preserves unrelated host 2's LAN localaddress while still clearing stale remoteaddress
        assert!(updated.contains("2\\localaddress=192.0.2.50\r\n"));
        assert!(updated.contains("2\\localport=47989\r\n"));
        assert!(updated.contains("2\\manualaddress=192.0.2.50\r\n"));
        assert!(updated.contains("2\\remoteaddress=\r\n"));
        assert!(updated.contains("2\\remoteport=0\r\n"));

        // Idempotent second pass returns None (zero unnecessary disk writes)
        assert_eq!(
            sanitize_moonlight_ini_content_for_relay(
                &updated,
                "127.0.0.2",
                &["198.51.100.25".to_string()],
            ),
            None
        );

        // Disk helper smoke test on temp dir
        let tmp_dir = std::env::temp_dir().join(format!(
            "catlink-moonlight-ini-test-{}",
            std::process::id()
        ));
        let ini_dir = tmp_dir.join("Moonlight Game Streaming Project");
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&ini_dir).unwrap();
        let ini_file = ini_dir.join("Moonlight.ini");
        std::fs::write(&ini_file, ini).unwrap();

        assert_eq!(
            sanitize_moonlight_ini_for_relay(&tmp_dir, "127.0.0.2", &["198.51.100.25".to_string()]),
            Ok(true)
        );
        assert_eq!(
            sanitize_moonlight_ini_for_relay(&tmp_dir, "127.0.0.2", &["198.51.100.25".to_string()]),
            Ok(false)
        );
        let on_disk = std::fs::read_to_string(&ini_file).unwrap();
        assert_eq!(on_disk, updated);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn sanitize_moonlight_ini_handles_bom_quoted_values_non_utf8_and_stale_lan_manualaddress() {
        let mut raw = Vec::<u8>::new();
        raw.extend_from_slice(b"\xEF\xBB\xBF[hosts]\r\n");
        raw.extend_from_slice(b"1\\hostname=Legacy-LAN-Host\r\n");
        raw.extend_from_slice(b"1\\localaddress=\"198.51.100.88\"\r\n");
        raw.extend_from_slice(b"1\\localport=47989\r\n");
        raw.extend_from_slice(b"1\\remoteaddress=\"203.0.113.77\"\r\n");
        raw.extend_from_slice(b"1\\remoteport=47989\r\n");
        raw.extend_from_slice(b"1\\manualaddress=\"198.51.100.88\"\r\n");
        raw.extend_from_slice(b"1\\manualport=47989\r\n");
        raw.extend_from_slice(b"1\\apps\\1\\name=");
        raw.extend_from_slice(&[0xD7, 0xC0, 0xC3, 0xE6]); // raw GBK bytes preserved verbatim
        raw.extend_from_slice(b"\r\n");

        // Even with empty lan_candidates, stale LAN localaddress/manualaddress/remoteaddress are cleared
        let out = sanitize_moonlight_ini_bytes_for_relay(&raw, "127.0.0.2", &[])
            .expect("should sanitize BOM + quoted + non-UTF-8 INI");

        assert!(out.starts_with(b"\xEF\xBB\xBF[hosts]\r\n"));
        assert!(out.windows(b"1\\localaddress=\r\n".len()).any(|w| w == b"1\\localaddress=\r\n"));
        assert!(out.windows(b"1\\remoteaddress=\r\n".len()).any(|w| w == b"1\\remoteaddress=\r\n"));
        assert!(out.windows(b"1\\manualaddress=\r\n".len()).any(|w| w == b"1\\manualaddress=\r\n"));
        assert!(out.windows(b"1\\manualport=0\r\n".len()).any(|w| w == b"1\\manualport=0\r\n"));
        // Non-UTF-8 bytes must survive intact
        assert!(out.windows(4).any(|w| w == [0xD7, 0xC0, 0xC3, 0xE6]));
        // Second pass is idempotent
        assert_eq!(sanitize_moonlight_ini_bytes_for_relay(&out, "127.0.0.2", &[]), None);
    }

    #[test]
    fn decoder_fallback_profiles_and_early_crash_recovery_policy() {
        let spec = sample_spec();

        // Tier progression & env overrides
        assert_eq!(MoonlightDecoderProfile::from_tier(0), MoonlightDecoderProfile::HardwareDefault);
        assert_eq!(MoonlightDecoderProfile::from_tier(1), MoonlightDecoderProfile::CompatNoD3d11va);
        assert_eq!(MoonlightDecoderProfile::from_tier(2), MoonlightDecoderProfile::SoftwareSafe);
        assert_eq!(MoonlightDecoderProfile::from_tier(99), MoonlightDecoderProfile::SoftwareSafe);

        assert_eq!(
            MoonlightDecoderProfile::HardwareDefault.next_fallback(),
            Some(MoonlightDecoderProfile::CompatNoD3d11va)
        );
        assert_eq!(
            MoonlightDecoderProfile::CompatNoD3d11va.next_fallback(),
            Some(MoonlightDecoderProfile::SoftwareSafe)
        );
        assert_eq!(MoonlightDecoderProfile::SoftwareSafe.next_fallback(), None);

        assert!(MoonlightDecoderProfile::HardwareDefault.env_overrides().is_empty());
        assert_eq!(
            MoonlightDecoderProfile::CompatNoD3d11va.env_overrides(),
            &[("D3D11VA_ENABLED", "0")]
        );
        assert_eq!(
            MoonlightDecoderProfile::SoftwareSafe.env_overrides(),
            &[("D3D11VA_ENABLED", "0"), ("DXVA2_ENABLED", "0")]
        );

        let compat_args = build_moonlight_stream_args_with_profile(
            "127.0.0.2",
            "Desktop",
            &spec,
            Some(18_000),
            MoonlightDecoderProfile::CompatNoD3d11va,
        );
        assert!(compat_args.windows(2).any(|w| w == ["--video-decoder", "auto"]));

        let sw_args = build_moonlight_stream_args_with_profile(
            "127.0.0.2",
            "Desktop",
            &spec,
            Some(18_000),
            MoonlightDecoderProfile::SoftwareSafe,
        );
        assert!(sw_args.windows(2).any(|w| w == ["--video-decoder", "software"]));

        // Windows Access Violation 0xC0000005 (-1073741819) & Unix SIGSEGV early crash trigger fallback
        let access_violation = Some(0xC000_0005_u32 as i32);
        let av_outcome = MoonlightExitOutcome {
            exit_code: access_violation,
            unix_signal: None,
        };
        let sigsegv_outcome = MoonlightExitOutcome {
            exit_code: None,
            unix_signal: Some(11),
        };
        let clean_outcome = MoonlightExitOutcome {
            exit_code: Some(0),
            unix_signal: None,
        };

        assert!(is_native_crash_exit_code(access_violation));
        assert!(is_native_crash_outcome(av_outcome));
        assert!(is_native_crash_outcome(sigsegv_outcome));
        assert!(!is_native_crash_exit_code(Some(0)));
        assert!(!is_native_crash_exit_code(Some(1)));
        assert_eq!(format_exit_code_hex(access_violation.unwrap()), "0xC0000005");

        assert_eq!(
            should_auto_retry_after_early_exit(
                av_outcome,
                Duration::from_secs(10),
                false,
                MoonlightDecoderProfile::HardwareDefault,
            ),
            Some(MoonlightDecoderProfile::CompatNoD3d11va)
        );
        assert_eq!(
            should_auto_retry_after_early_exit(
                sigsegv_outcome,
                Duration::from_secs(4),
                false,
                MoonlightDecoderProfile::CompatNoD3d11va,
            ),
            Some(MoonlightDecoderProfile::SoftwareSafe)
        );
        assert_eq!(
            should_auto_retry_after_early_exit(
                av_outcome,
                Duration::from_secs(5),
                false,
                MoonlightDecoderProfile::SoftwareSafe,
            ),
            None
        );

        // Normal exit, user-initiated kill, or late exit (>20s) NEVER auto-retries
        assert_eq!(
            should_auto_retry_after_early_exit(
                clean_outcome,
                Duration::from_secs(3),
                false,
                MoonlightDecoderProfile::HardwareDefault,
            ),
            None
        );
        assert_eq!(
            should_auto_retry_after_early_exit(
                av_outcome,
                Duration::from_secs(3),
                true,
                MoonlightDecoderProfile::HardwareDefault,
            ),
            None
        );
        assert_eq!(
            should_auto_retry_after_early_exit(
                av_outcome,
                Duration::from_secs(25),
                false,
                MoonlightDecoderProfile::HardwareDefault,
            ),
            None
        );

        // Fallback memory: remembers clean/long-lived fallback tier, NEVER remembers a tier that crashed natively
        assert!(!should_remember_fallback_tier(
            av_outcome,
            Duration::from_secs(30),
            MoonlightDecoderProfile::CompatNoD3d11va
        ));
        assert!(should_remember_fallback_tier(
            clean_outcome,
            Duration::from_secs(12),
            MoonlightDecoderProfile::CompatNoD3d11va
        ));
        assert!(should_remember_fallback_tier(
            MoonlightExitOutcome { exit_code: None, unix_signal: None },
            Duration::from_secs(25),
            MoonlightDecoderProfile::SoftwareSafe
        ));

        // Diagnostic message formats hex crash code, Unix signal & actionable GPU hint
        let crash_msg = build_stream_exited_message(access_violation, b"");
        assert!(crash_msg.contains("0xC0000005"));
        assert!(crash_msg.contains("显卡硬解"));
        let sig_msg = build_stream_exited_message_for_outcome(sigsegv_outcome, b"");
        assert!(sig_msg.contains("signal 11"));
        assert_eq!(build_stream_exited_message(Some(0), b"ignored"), "远控桌面会话已结束");
    }
}
