use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "catlink-main-tray";
static CONFIG_SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct TrayRuntimeState {
    status: Mutex<String>,
    unread: Mutex<u32>,
    config_write_lock: Mutex<()>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformInfo {
    pub app_name: String,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub is_desktop: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LocalGatewayBootstrap {
    pub found: bool,
    pub gateway_url: Option<String>,
    pub auth_token: Option<String>,
    pub source_label: Option<String>,
    pub machine_id: Option<String>,
}

fn app_data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("failed to create app data dir: {e}"))?;
    Ok(dir)
}

fn config_file_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("catlink-ui-config.json"))
}

fn render_tray_rgba(status: &str, unread: u32) -> (Vec<u8>, u32, u32) {
    let size: u32 = 32;
    let mut buf = vec![0u8; (size * size * 4) as usize];

    let (bg_r, bg_g, bg_b) = match status {
        "offline" => (56u8, 42u8, 48u8),
        "degraded" => (62u8, 52u8, 36u8),
        _ => (28u8, 36u8, 48u8),
    };
    let (accent_r, accent_g, accent_b) = match status {
        "offline" => (239u8, 83u8, 80u8),
        "degraded" => (245u8, 179u8, 86u8),
        _ => (100u8, 210u8, 255u8),
    };

    for y in 0..size {
        for x in 0..size {
            let fx = x as f32 - 15.5;
            let fy = y as f32 - 16.5;
            let dist = (fx * fx + fy * fy).sqrt();

            // Rounded badge background
            let in_circle = dist <= 13.5;
            // Cute cat ear silhouettes at top-left and top-right
            let left_ear = x >= 4 && x <= 11 && y >= 2 && y <= 11 && (y as i32) >= ((x as i32 - 4) * 2 / 3 + 2);
            let right_ear = x >= 20 && x <= 27 && y >= 2 && y <= 11 && (y as i32) >= ((27 - x as i32) * 2 / 3 + 2);

            let idx = ((y * size + x) * 4) as usize;
            if in_circle || left_ear || right_ear {
                let border = dist >= 11.8 && in_circle;
                if border {
                    buf[idx] = accent_r;
                    buf[idx + 1] = accent_g;
                    buf[idx + 2] = accent_b;
                    buf[idx + 3] = 245;
                } else {
                    buf[idx] = bg_r;
                    buf[idx + 1] = bg_g;
                    buf[idx + 2] = bg_b;
                    buf[idx + 3] = 245;
                }
            }

            // Inner twin-link ring icon
            let l_dist = ((x as f32 - 12.2).powi(2) + (y as f32 - 17.0).powi(2)).sqrt();
            let r_dist = ((x as f32 - 19.8).powi(2) + (y as f32 - 17.0).powi(2)).sqrt();
            if (l_dist >= 2.3 && l_dist <= 4.1) || (r_dist >= 2.3 && r_dist <= 4.1) {
                buf[idx] = accent_r;
                buf[idx + 1] = accent_g;
                buf[idx + 2] = accent_b;
                buf[idx + 3] = 255;
            }

            // Status / unread indicator dot at top-right
            let dot_dist = ((x as f32 - 25.5).powi(2) + (y as f32 - 7.0).powi(2)).sqrt();
            if dot_dist <= 4.4 {
                let (dr, dg, db) = if unread > 0 {
                    (248u8, 180u8, 72u8)
                } else if status == "offline" {
                    (239u8, 68u8, 68u8)
                } else if status == "degraded" {
                    (245u8, 158u8, 11u8)
                } else {
                    (52u8, 211u8, 153u8)
                };
                buf[idx] = dr;
                buf[idx + 1] = dg;
                buf[idx + 2] = db;
                buf[idx + 3] = 255;
            }
        }
    }

    (buf, size, size)
}

fn build_tray_tooltip(status: &str, unread: u32) -> String {
    let status_cn = match status {
        "online" => "双云在线",
        "degraded" => "链路波动",
        "offline" => "未连接网关",
        _ => "连接中",
    };
    if unread > 0 {
        format!("猫猫连线 CatLink · {status_cn} · {unread} 条未读")
    } else {
        format!("猫猫连线 CatLink · {status_cn}")
    }
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn get_platform_info() -> PlatformInfo {
    PlatformInfo {
        app_name: "CatLink".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        is_desktop: true,
    }
}

#[tauri::command]
fn set_tray_state<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, TrayRuntimeState>,
    status: String,
    unread_count: u32,
) -> Result<(), String> {
    if let Ok(mut s) = state.status.lock() {
        *s = status.clone();
    }
    if let Ok(mut u) = state.unread.lock() {
        *u = unread_count;
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let (rgba, w, h) = render_tray_rgba(&status, unread_count);
        let _ = tray.set_icon(Some(Image::new_owned(rgba, w, h)));
        let _ = tray.set_tooltip(Some(build_tray_tooltip(&status, unread_count)));
    }
    Ok(())
}

#[tauri::command]
fn load_user_config<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    let path = config_file_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path).map_err(|e| format!("failed to read config: {e}"))?;
    Ok(Some(content))
}

#[tauri::command]
fn save_user_config<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, TrayRuntimeState>,
    config_json: String,
) -> Result<(), String> {
    let _guard = state
        .config_write_lock
        .lock()
        .map_err(|_| "config write lock poisoned".to_string())?;
    let path = config_file_path(&app)?;
    let seq = CONFIG_SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("catlink-ui-config.json.tmp.{}.{seq}", std::process::id()));
    fs::write(&tmp, config_json.as_bytes()).map_err(|e| format!("failed to write tmp config: {e}"))?;
    if let Err(e) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to commit config: {e}"));
    }
    Ok(())
}

fn parse_bootstrap_json(raw: &str, source_label: &str) -> Option<LocalGatewayBootstrap> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let mut url = val
        .get("gateway_url")
        .or_else(|| val.get("gatewayUrl"))
        .or_else(|| val.get("base_url"))
        .or_else(|| val.get("baseUrl"))
        .or_else(|| val.get("url"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());
    let token = val
        .get("auth_token")
        .or_else(|| val.get("authToken"))
        .or_else(|| val.get("token"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if url.is_none() && token.is_some() {
        let host = val
            .get("listen_host")
            .and_then(|v| v.as_str())
            .unwrap_or("127.0.0.1");
        let port = val
            .get("listen_port")
            .and_then(|v| v.as_u64())
            .unwrap_or(19800);
        url = Some(format!("http://{host}:{port}"));
    }
    let machine_id = val
        .get("machine_id")
        .or_else(|| val.get("machineId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    if url.is_some() || token.is_some() {
        Some(LocalGatewayBootstrap {
            found: true,
            gateway_url: url,
            auth_token: token,
            source_label: Some(source_label.to_string()),
            machine_id,
        })
    } else {
        None
    }
}

#[tauri::command]
fn read_local_gateway_bootstrap<R: Runtime>(app: AppHandle<R>) -> LocalGatewayBootstrap {
    if let (Ok(url), Ok(token)) = (
        std::env::var("CATLINK_GATEWAY_URL"),
        std::env::var("CATLINK_GATEWAY_TOKEN"),
    ) {
        if !url.trim().is_empty() && !token.trim().is_empty() {
            return LocalGatewayBootstrap {
                found: true,
                gateway_url: Some(url.trim().trim_end_matches('/').to_string()),
                auth_token: Some(token.trim().to_string()),
                source_label: Some("environment".to_string()),
                machine_id: None,
            };
        }
    }

    let mut candidates: Vec<(PathBuf, &str)> = Vec::new();
    if let Ok(custom) = std::env::var("CATLINK_BOOTSTRAP_PATH") {
        if !custom.trim().is_empty() {
            candidates.push((PathBuf::from(custom), "custom-env"));
        }
    }
    if let Ok(app_dir) = app.path().app_data_dir() {
        candidates.push((app_dir.join("gateway-bootstrap.json"), "app-data"));
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let h = PathBuf::from(home);
        candidates.push((
            h.join(".gemini")
                .join("private")
                .join("cloud-relay")
                .join("app-gateway-client.json"),
            "local-relay-private",
        ));
        candidates.push((
            h.join(".gemini")
                .join("private")
                .join("cloud-relay")
                .join("catlink-bootstrap.json"),
            "local-catlink-private",
        ));
        candidates.push((
            h.join(".gemini")
                .join("private")
                .join("cloud-relay")
                .join("catlink-bridge-config.json"),
            "local-bridge-config",
        ));
        candidates.push((
            h.join(".gemini")
                .join("private")
                .join("cloud-relay")
                .join("catlink-client.json"),
            "local-client-config",
        ));
    }

    for (path, label) in candidates {
        if path.is_file() {
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Some(found) = parse_bootstrap_json(&raw, label) {
                    return found;
                }
            }
        }
    }

    LocalGatewayBootstrap::default()
}

#[tauri::command]
fn send_desktop_notification<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    body: String,
) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| format!("notification failed: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(TrayRuntimeState::default())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "打开猫猫连线", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "完全退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let (rgba, w, h) = render_tray_rgba("online", 0);
            let _tray = TrayIconBuilder::with_id(TRAY_ID)
                .icon(Image::new_owned(rgba, w, h))
                .tooltip(build_tray_tooltip("connecting", 0))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // Close hides to tray for instant reopen and low memory idle
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            set_tray_state,
            load_user_config,
            save_user_config,
            read_local_gateway_bootstrap,
            send_desktop_notification
        ])
        .run(tauri::generate_context!())
        .expect("error while running CatLink desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_rgba_dimensions_match() {
        let (rgba, w, h) = render_tray_rgba("online", 3);
        assert_eq!(w, 32);
        assert_eq!(h, 32);
        assert_eq!(rgba.len(), (32 * 32 * 4) as usize);
    }

    #[test]
    fn parse_bootstrap_handles_snake_and_camel_case() {
        let raw = r#"{"gateway_url":"http://127.0.0.1:54999/","auth_token":"tok_demo_123","machine_id":"dev"}"#;
        let parsed = parse_bootstrap_json(raw, "test").expect("should parse");
        assert!(parsed.found);
        assert_eq!(parsed.gateway_url.as_deref(), Some("http://127.0.0.1:54999"));
        assert_eq!(parsed.auth_token.as_deref(), Some("tok_demo_123"));
        assert_eq!(parsed.machine_id.as_deref(), Some("dev"));
    }

    #[test]
    fn tooltip_reflects_unread_and_status() {
        assert!(build_tray_tooltip("online", 0).contains("双云在线"));
        assert!(build_tray_tooltip("offline", 5).contains("5 条未读"));
    }
}
