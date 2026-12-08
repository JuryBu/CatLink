pub mod clipboard_sync;
pub mod launcher;
pub mod resize_handles;
pub mod runtime;
pub mod tunnel;
pub mod window_chrome;

pub use launcher::DesktopRemoteState;
pub use window_chrome::DesktopRemoteToolbarState;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime, State};

pub const DESKTOP_REMOTE_EVENT_NAME: &str = "desktop-remote-event";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopRemoteRuntimeStatus {
    pub installed: bool,
    pub version: String,
    pub install_dir: String,
    pub exe_path: String,
    pub expected_sha256: String,
    pub active_session_id: Option<String>,
    pub active_device_id: Option<String>,
    pub active_device_name: Option<String>,
    pub active_transport: Option<String>,
    pub running: bool,
}

fn default_https_port() -> u16 {
    47984
}

fn default_http_port() -> u16 {
    47989
}

fn default_relay_port() -> u16 {
    443
}

fn default_transport() -> String {
    "auto".to_string()
}

fn default_display_mode() -> String {
    "primary".to_string()
}

fn default_window_mode() -> String {
    "windowed".to_string()
}

fn default_fps() -> u32 {
    60
}

fn default_bitrate_kbps() -> u32 {
    20_000
}

fn default_true() -> bool {
    true
}

fn default_privacy_mode() -> String {
    "none".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopRemoteLaunchSpec {
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub host_address: String,
    #[serde(default)]
    pub lan_hosts: Vec<String>,
    #[serde(default = "default_https_port")]
    pub https_port: u16,
    #[serde(default = "default_http_port")]
    pub http_port: u16,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub ticket: String,
    #[serde(default = "default_transport")]
    pub transport: String,
    #[serde(default = "default_display_mode")]
    pub display_mode: String,
    #[serde(default = "default_window_mode")]
    pub window_mode: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    #[serde(default = "default_true")]
    pub prefer_hevc: bool,
    #[serde(default = "default_true")]
    pub audio_enabled: bool,
    /// Retained for frontend payload deserialization compatibility; desktop Moonlight CLI
    /// does not support a view-only mode (the desktop UI hides the view-only toggle).
    #[serde(default)]
    #[allow(dead_code)]
    pub view_only: bool,
    #[serde(default)]
    pub relay_host: String,
    #[serde(default = "default_relay_port")]
    pub relay_port: u16,
    #[serde(default)]
    pub relay_sni: String,
    #[serde(default)]
    pub relay_cert_sha256: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub relay_node_id: String,
    #[serde(default)]
    pub gateway_base_url: String,
    #[serde(default)]
    pub gateway_token: String,
    #[serde(default)]
    pub mirror_prefix: Option<String>,
    #[serde(default)]
    pub theme_mode: Option<String>,
    #[serde(default)]
    pub privacy_supported: bool,
    #[serde(default)]
    pub privacy_active: bool,
    #[serde(default = "default_privacy_mode")]
    pub privacy_mode: String,
    #[serde(default)]
    pub privacy_warning: Option<String>,
    #[serde(default)]
    pub recommended_app_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopRemoteEvent {
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

pub(crate) fn emit_desktop_remote_event<R: Runtime>(app: &AppHandle<R>, event: DesktopRemoteEvent) {
    let _ = app.emit(DESKTOP_REMOTE_EVENT_NAME, event);
}

#[tauri::command]
pub fn desktop_remote_get_status(
    state: State<'_, DesktopRemoteState>,
) -> DesktopRemoteRuntimeStatus {
    state.runtime_status()
}

#[tauri::command]
pub async fn desktop_remote_ensure_runtime<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    mirror_prefix: Option<String>,
) -> Result<DesktopRemoteRuntimeStatus, String> {
    runtime::ensure_runtime(&app, &state.ensure_lock, mirror_prefix.as_deref(), None).await?;
    Ok(state.runtime_status())
}

#[tauri::command]
pub async fn desktop_remote_launch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    spec: DesktopRemoteLaunchSpec,
) -> Result<DesktopRemoteRuntimeStatus, String> {
    launcher::launch_desktop_remote(&app, &state, spec).await
}

#[tauri::command]
pub async fn desktop_remote_stop<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
) -> Result<bool, String> {
    state.stop_active_with_app(&app).await;
    Ok(true)
}

#[tauri::command]
pub fn desktop_remote_toolbar_state(
    state: State<'_, DesktopRemoteState>,
) -> DesktopRemoteToolbarState {
    state.chrome.toolbar_state_and_mark_ready()
}

#[tauri::command]
pub fn desktop_remote_sync_theme<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    theme_mode: String,
) {
    state.sync_theme_mode(&app, &theme_mode);
}

#[tauri::command]
pub async fn desktop_remote_toolbar_disconnect<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
) -> Result<bool, String> {
    state.disconnect_from_toolbar(&app).await
}

#[tauri::command]
pub fn desktop_remote_begin_drag(state: State<'_, DesktopRemoteState>) -> Result<bool, String> {
    state.chrome.begin_drag()
}

#[tauri::command]
pub fn desktop_remote_drag_tick(state: State<'_, DesktopRemoteState>) -> Result<bool, String> {
    state.chrome.drag_tick()
}

#[tauri::command]
pub fn desktop_remote_end_drag(state: State<'_, DesktopRemoteState>) -> Result<bool, String> {
    state.chrome.end_drag()
}

#[tauri::command]
pub fn desktop_remote_move_window(
    state: State<'_, DesktopRemoteState>,
    dx: i32,
    dy: i32,
) -> Result<bool, String> {
    state.chrome.move_window(dx, dy)
}

#[tauri::command]
pub fn desktop_remote_toggle_maximize<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
) -> Result<DesktopRemoteToolbarState, String> {
    state.chrome.toggle_maximize(&app)
}

#[tauri::command]
pub fn desktop_remote_toggle_fullscreen<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
) -> Result<DesktopRemoteToolbarState, String> {
    state.chrome.toggle_fullscreen(&app)
}

#[tauri::command]
pub fn desktop_remote_minimize(state: State<'_, DesktopRemoteState>) -> Result<bool, String> {
    state.chrome.minimize_window()
}

#[tauri::command]
pub fn desktop_remote_focus_main<R: Runtime>(app: AppHandle<R>) -> Result<bool, String> {
    Ok(window_chrome::focus_main_window(&app))
}

#[tauri::command]
pub fn desktop_remote_set_toolbar_pinned<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    pinned: bool,
) -> Result<DesktopRemoteToolbarState, String> {
    state.chrome.set_toolbar_pinned(&app, pinned)
}

#[tauri::command]
pub fn desktop_remote_set_toolbar_expanded(
    state: State<'_, DesktopRemoteState>,
    expanded: bool,
) -> Result<bool, String> {
    state.chrome.set_toolbar_expanded(expanded)
}

#[tauri::command]
pub fn desktop_remote_notify_clipboard(
    state: State<'_, DesktopRemoteState>,
    device_id: Option<String>,
) -> bool {
    state.notify_clipboard(device_id.as_deref())
}

#[tauri::command]
pub async fn desktop_remote_toggle_privacy<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    enabled: Option<bool>,
    mode: Option<String>,
) -> Result<DesktopRemoteToolbarState, String> {
    state.toggle_privacy(&app, enabled, mode).await
}

#[tauri::command]
pub fn desktop_remote_sync_privacy<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DesktopRemoteState>,
    device_id: Option<String>,
    privacy_active: bool,
    privacy_mode: String,
    privacy_warning: Option<String>,
) -> bool {
    state.sync_privacy_state(
        &app,
        device_id.as_deref(),
        privacy_active,
        &privacy_mode,
        privacy_warning,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_serialization_matches_remote_types_ts_contract() {
        let status = DesktopRemoteRuntimeStatus {
            installed: true,
            version: runtime::MOONLIGHT_VERSION.to_string(),
            install_dir: "runtime/moonlight-6.2.0".to_string(),
            exe_path: "runtime/moonlight-6.2.0/Moonlight.exe".to_string(),
            expected_sha256: runtime::MOONLIGHT_ZIP_SHA256.to_string(),
            active_session_id: Some("sess-99".to_string()),
            active_device_id: Some("dev-1".to_string()),
            active_device_name: Some("Host".to_string()),
            active_transport: Some("relay_443".to_string()),
            running: true,
        };
        let status_json: serde_json::Value = serde_json::to_value(&status).unwrap();
        assert_eq!(status_json["installed"], true);
        assert_eq!(status_json["version"], "6.2.0");
        assert_eq!(status_json["expected_sha256"], runtime::MOONLIGHT_ZIP_SHA256);
        assert_eq!(status_json["active_session_id"], "sess-99");
        assert_eq!(status_json["active_transport"], "relay_443");
        assert_eq!(status_json["running"], true);

        let raw_spec = r#"{
            "device_id": "dev-1",
            "device_name": "Workstation",
            "host_address": "198.51.100.8",
            "lan_hosts": ["198.51.100.8", "198.51.100.9"],
            "https_port": 47984,
            "http_port": 47989,
            "session_id": "s-1",
            "ticket": "tk-1",
            "transport": "auto",
            "display_mode": "virtual_20_9",
            "window_mode": "fullscreen",
            "width": 1920,
            "height": 1080,
            "fps": 120,
            "bitrate_kbps": 30000,
            "prefer_hevc": true,
            "audio_enabled": true,
            "view_only": false,
            "relay_host": "relay.example.com",
            "relay_port": 443,
            "relay_sni": "catremote-v1.internal",
            "relay_cert_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "relay_node_id": "node-1",
            "gateway_base_url": "https://gw.example.com",
            "gateway_token": "tok_demo_val",
            "privacy_supported": true,
            "privacy_active": true,
            "privacy_mode": "virtual_exclusive",
            "privacy_warning": "physical_display_active",
            "recommended_app_name": "Virtual Display"
        }"#;
        let spec: DesktopRemoteLaunchSpec =
            serde_json::from_str(raw_spec).expect("launch spec must deserialize");
        assert_eq!(spec.device_id, "dev-1");
        assert_eq!(spec.lan_hosts, vec!["198.51.100.8", "198.51.100.9"]);
        assert_eq!(spec.window_mode, "fullscreen");
        assert_eq!(spec.mirror_prefix, None);
        assert_eq!(spec.theme_mode, None);
        assert!(spec.privacy_supported);
        assert!(spec.privacy_active);
        assert_eq!(spec.privacy_mode, "virtual_exclusive");
        assert_eq!(spec.privacy_warning.as_deref(), Some("physical_display_active"));
        assert_eq!(spec.recommended_app_name.as_deref(), Some("Virtual Display"));

        // Omitting lan_hosts and privacy fields must default cleanly
        let minimal_spec: DesktopRemoteLaunchSpec =
            serde_json::from_str(
                r#"{"device_id":"dev-2","host_address":"198.51.100.10","theme_mode":"warm-dark"}"#,
            )
            .expect("minimal spec must deserialize");
        assert!(minimal_spec.lan_hosts.is_empty());
        assert!(!minimal_spec.view_only);
        assert_eq!(minimal_spec.theme_mode.as_deref(), Some("warm-dark"));
        assert!(!minimal_spec.privacy_supported);
        assert!(!minimal_spec.privacy_active);
        assert_eq!(minimal_spec.privacy_mode, "none");
        assert_eq!(minimal_spec.privacy_warning, None);
        assert_eq!(minimal_spec.recommended_app_name, None);

        let tb_state = DesktopRemoteToolbarState {
            device_id: "dev-1".to_string(),
            device_name: "Workstation".to_string(),
            transport: "relay_443".to_string(),
            theme_mode: "midnight-blue".to_string(),
            maximized: false,
            fullscreen: true,
            pinned: true,
            privacy_supported: true,
            privacy_active: true,
            privacy_mode: "capture_exempt_curtain".to_string(),
            privacy_warning: Some("检测到本地显示器已点亮".to_string()),
        };
        let tb_json: serde_json::Value = serde_json::to_value(&tb_state).unwrap();
        assert_eq!(tb_json["device_id"], "dev-1");
        assert_eq!(tb_json["device_name"], "Workstation");
        assert_eq!(tb_json["transport"], "relay_443");
        assert_eq!(tb_json["theme_mode"], "midnight-blue");
        assert_eq!(tb_json["maximized"], false);
        assert_eq!(tb_json["fullscreen"], true);
        assert_eq!(tb_json["pinned"], true);
        assert_eq!(tb_json["privacy_supported"], true);
        assert_eq!(tb_json["privacy_active"], true);
        assert_eq!(tb_json["privacy_mode"], "capture_exempt_curtain");
        assert_eq!(tb_json["privacy_warning"], "检测到本地显示器已点亮");

        let tb_roundtrip: DesktopRemoteToolbarState =
            serde_json::from_value(tb_json).expect("toolbar state must roundtrip");
        assert_eq!(tb_roundtrip, tb_state);

        let ev = DesktopRemoteEvent {
            phase: "exited".to_string(),
            percent: None,
            message: Some("done".to_string()),
            device_id: Some("dev-1".to_string()),
            session_id: Some("s-1".to_string()),
            transport: Some("lan".to_string()),
            exit_code: Some(0),
        };
        let ev_json: serde_json::Value = serde_json::to_value(&ev).unwrap();
        assert_eq!(ev_json["phase"], "exited");
        assert_eq!(ev_json["exit_code"], 0);
        assert!(ev_json.get("percent").is_none());
    }
}
