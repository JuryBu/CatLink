pub mod launcher;
pub mod runtime;
pub mod tunnel;

pub use launcher::DesktopRemoteState;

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
pub async fn desktop_remote_stop(
    state: State<'_, DesktopRemoteState>,
) -> Result<bool, String> {
    state.stop_active().await;
    Ok(true)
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
            "gateway_token": "tok_demo_val"
        }"#;
        let spec: DesktopRemoteLaunchSpec =
            serde_json::from_str(raw_spec).expect("launch spec must deserialize");
        assert_eq!(spec.device_id, "dev-1");
        assert_eq!(spec.lan_hosts, vec!["198.51.100.8", "198.51.100.9"]);
        assert_eq!(spec.window_mode, "fullscreen");
        assert_eq!(spec.mirror_prefix, None);

        // Omitting lan_hosts must default cleanly to an empty Vec
        let minimal_spec: DesktopRemoteLaunchSpec =
            serde_json::from_str(r#"{"device_id":"dev-2","host_address":"198.51.100.10"}"#)
                .expect("minimal spec must deserialize");
        assert!(minimal_spec.lan_hosts.is_empty());
        assert!(!minimal_spec.view_only);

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
