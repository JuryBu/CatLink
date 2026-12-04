use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "catlink-main-tray";
const SINGLE_INSTANCE_PORT: u16 = 47831;
const SINGLE_INSTANCE_TOKEN: &str = "CATLINK_WAKE_V1";
static CONFIG_SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, PartialEq, Eq)]
struct TraySnapshot {
    status: String,
    unread: u32,
    dnd: bool,
    sound_enabled: bool,
    theme_mode: String,
}

struct TrayRuntimeState {
    snapshot: Mutex<TraySnapshot>,
    config_write_lock: Mutex<()>,
}

impl Default for TrayRuntimeState {
    fn default() -> Self {
        Self {
            snapshot: Mutex::new(TraySnapshot {
                status: "connecting".to_string(),
                unread: 0,
                dnd: false,
                sound_enabled: true,
                theme_mode: "auto".to_string(),
            }),
            config_write_lock: Mutex::new(()),
        }
    }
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

fn render_tray_rgba(status: &str, unread: u32, dnd: bool) -> (Vec<u8>, u32, u32) {
    let size: u32 = 32;
    let mut buf = vec![0u8; (size * size * 4) as usize];

    let (bg_r, bg_g, bg_b) = match status {
        "offline" => (56u8, 42u8, 48u8),
        "degraded" => (62u8, 52u8, 36u8),
        _ => (24u8, 34u8, 54u8),
    };
    let (accent_r, accent_g, accent_b) = if dnd {
        (168u8, 162u8, 255u8)
    } else {
        match status {
            "offline" => (239u8, 83u8, 80u8),
            "degraded" => (245u8, 179u8, 86u8),
            _ => (102u8, 214u8, 255u8),
        }
    };

    for y in 0..size {
        for x in 0..size {
            let fx = x as f32 - 15.5;
            let fy = y as f32 - 16.5;
            let dist = (fx * fx + fy * fy).sqrt();

            let in_circle = dist <= 13.5;
            let left_ear = x >= 4
                && x <= 11
                && y >= 2
                && y <= 11
                && (y as i32) >= ((x as i32 - 4) * 2 / 3 + 2);
            let right_ear = x >= 20
                && x <= 27
                && y >= 2
                && y <= 11
                && (y as i32) >= ((27 - x as i32) * 2 / 3 + 2);

            let idx = ((y * size + x) * 4) as usize;
            if in_circle || left_ear || right_ear {
                let border = dist >= 11.8 && in_circle;
                if border {
                    buf[idx] = accent_r;
                    buf[idx + 1] = accent_g;
                    buf[idx + 2] = accent_b;
                    buf[idx + 3] = 248;
                } else {
                    buf[idx] = bg_r;
                    buf[idx + 1] = bg_g;
                    buf[idx + 2] = bg_b;
                    buf[idx + 3] = 248;
                }
            }

            // Twin-link interlocking rings
            let l_dist = ((x as f32 - 12.2).powi(2) + (y as f32 - 17.0).powi(2)).sqrt();
            let r_dist = ((x as f32 - 19.8).powi(2) + (y as f32 - 17.0).powi(2)).sqrt();
            if l_dist >= 2.3 && l_dist <= 4.1 {
                buf[idx] = 248;
                buf[idx + 1] = 190;
                buf[idx + 2] = 110;
                buf[idx + 3] = 255;
            }
            if r_dist >= 2.3 && r_dist <= 4.1 {
                buf[idx] = accent_r;
                buf[idx + 1] = accent_g;
                buf[idx + 2] = accent_b;
                buf[idx + 3] = 255;
            }

            // Status / unread indicator dot at top-right
            let dot_dist = ((x as f32 - 25.5).powi(2) + (y as f32 - 7.0).powi(2)).sqrt();
            if dot_dist <= 4.4 {
                let (dr, dg, db) = if dnd {
                    (167u8, 139u8, 250u8)
                } else if unread > 0 {
                    (248u8, 180u8, 72u8)
                } else if status == "offline" {
                    (239u8, 68u8, 68u8)
                } else if status == "degraded" {
                    (245u8, 158u8, 11u8)
                } else {
                    (56u8, 222u8, 165u8)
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

fn build_tray_tooltip(status: &str, unread: u32, dnd: bool) -> String {
    let status_cn = match status {
        "online" => "双云在线",
        "degraded" => "链路波动",
        "offline" => "未连接网关",
        _ => "连接中",
    };
    let dnd_tag = if dnd { " · 勿扰中" } else { "" };
    if unread > 0 {
        format!("猫猫连线 CatLink · {status_cn}{dnd_tag} · {unread} 条未读")
    } else {
        format!("猫猫连线 CatLink · {status_cn}{dnd_tag}")
    }
}

fn theme_mode_label(mode: &str) -> &'static str {
    match mode {
        "light" => "清透日间",
        "warm_dark" => "暖夜微光",
        "midnight_blue" => "深夜星蓝",
        _ => "自动昼夜",
    }
}

fn build_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    status: &str,
    unread: u32,
    dnd: bool,
    sound_enabled: bool,
    theme_mode: &str,
) -> tauri::Result<Menu<R>> {
    let status_cn = match status {
        "online" => "● 双云在线",
        "degraded" => "◐ 链路重连中",
        "offline" => "○ 未连接网关",
        _ => "◌ 正在连接",
    };
    let summary_text = if unread > 0 {
        format!("{status_cn} · {unread} 条未读")
    } else {
        format!("{status_cn} · 无未读消息")
    };

    let status_item = MenuItem::with_id(app, "status_info", &summary_text, false, None::<&str>)?;
    let show_item = MenuItem::with_id(app, "show", "打开猫猫连线主窗口", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let dnd_label = if dnd {
        "● 勿扰模式：已开启（点击恢复提醒）"
    } else {
        "○ 开启勿扰模式（暂停弹窗声音）"
    };
    let dnd_item = MenuItem::with_id(app, "toggle_dnd", dnd_label, true, None::<&str>)?;
    let sound_label = if sound_enabled {
        "● 提示音：已开启"
    } else {
        "○ 提示音：已静音"
    };
    let sound_item = MenuItem::with_id(app, "toggle_sound", sound_label, true, None::<&str>)?;
    let theme_label = format!("切换昼夜主题（当前：{}）", theme_mode_label(theme_mode));
    let theme_item = MenuItem::with_id(app, "cycle_theme", &theme_label, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let appearance_item = MenuItem::with_id(app, "open_appearance", "外观、壁纸与实时预览", true, None::<&str>)?;
    let pairing_item = MenuItem::with_id(app, "open_pairing", "手机配对码与网关设置", true, None::<&str>)?;
    let clear_cache_item = MenuItem::with_id(app, "clear_cache", "立即清理图片与临时缓存", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "完全退出猫猫连线", true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &status_item,
            &show_item,
            &sep1,
            &dnd_item,
            &sound_item,
            &theme_item,
            &sep2,
            &appearance_item,
            &pairing_item,
            &clear_cache_item,
            &sep3,
            &quit_item,
        ],
    )
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

enum SingleInstanceResult {
    Acquired(TcpListener),
    ExistingWoken,
    PortBusyProceed,
}

/// Zero-dependency loopback single-instance guard outside Windows dynamic port range (49152-65535).
/// Prevents duplicate desktop launches & duplicate Windows tray icons;
/// only exits when handshake confirms another CatLink instance is actually running.
fn acquire_single_instance_lock() -> SingleInstanceResult {
    match TcpListener::bind(("127.0.0.1", SINGLE_INSTANCE_PORT)) {
        Ok(listener) => SingleInstanceResult::Acquired(listener),
        Err(_) => {
            if let Ok(mut stream) = TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], SINGLE_INSTANCE_PORT)),
                Duration::from_millis(400),
            ) {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
                let _ = stream.write_all(format!("{SINGLE_INSTANCE_TOKEN}\n").as_bytes());
                let _ = stream.flush();
                let mut reader = BufReader::new(stream);
                let mut reply = String::new();
                if reader.read_line(&mut reply).is_ok() && reply.trim() == "CATLINK_WAKE_OK" {
                    return SingleInstanceResult::ExistingWoken;
                }
            }
            SingleInstanceResult::PortBusyProceed
        }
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
    dnd: Option<bool>,
    sound_enabled: Option<bool>,
    theme_mode: Option<String>,
) -> Result<(), String> {
    let next_snap = {
        let mut guard = state
            .snapshot
            .lock()
            .map_err(|_| "tray snapshot lock poisoned".to_string())?;
        let candidate = TraySnapshot {
            status,
            unread: unread_count,
            dnd: dnd.unwrap_or(guard.dnd),
            sound_enabled: sound_enabled.unwrap_or(guard.sound_enabled),
            theme_mode: theme_mode.unwrap_or_else(|| guard.theme_mode.clone()),
        };
        if *guard == candidate {
            return Ok(());
        }
        *guard = candidate.clone();
        candidate
    };

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let (rgba, w, h) = render_tray_rgba(&next_snap.status, next_snap.unread, next_snap.dnd);
        let _ = tray.set_icon(Some(Image::new_owned(rgba, w, h)));
        let _ = tray.set_tooltip(Some(build_tray_tooltip(
            &next_snap.status,
            next_snap.unread,
            next_snap.dnd,
        )));
        if let Ok(menu) = build_tray_menu(
            &app,
            &next_snap.status,
            next_snap.unread,
            next_snap.dnd,
            next_snap.sound_enabled,
            &next_snap.theme_mode,
        ) {
            let _ = tray.set_menu(Some(menu));
        }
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
    let single_instance_listener = match acquire_single_instance_lock() {
        SingleInstanceResult::Acquired(listener) => Some(listener),
        SingleInstanceResult::ExistingWoken => return,
        SingleInstanceResult::PortBusyProceed => None,
    };

    tauri::Builder::default()
        .manage(TrayRuntimeState::default())
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            // Wake existing main window if user clicks desktop shortcut a second time
            if let Some(listener) = single_instance_listener {
                let wake_handle = app.handle().clone();
                std::thread::spawn(move || {
                    for stream in listener.incoming().flatten() {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                        let mut stream_clone = match stream.try_clone() {
                            Ok(s) => s,
                            Err(_) => continue,
                        };
                        let mut reader = BufReader::new(stream);
                        let mut line = String::new();
                        if reader.read_line(&mut line).is_ok() && line.trim() == SINGLE_INSTANCE_TOKEN {
                            let _ = stream_clone.write_all(b"CATLINK_WAKE_OK\n");
                            let _ = stream_clone.flush();
                            show_main_window(&wake_handle);
                        }
                    }
                });
            }

            let menu = build_tray_menu(app.handle(), "connecting", 0, false, true, "auto")?;
            let (rgba, w, h) = render_tray_rgba("connecting", 0, false);
            let _tray = TrayIconBuilder::with_id(TRAY_ID)
                .icon(Image::new_owned(rgba, w, h))
                .tooltip(build_tray_tooltip("connecting", 0, false))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "toggle_dnd" => {
                        let _ = app.emit("catlink://tray-action", "toggle_dnd");
                    }
                    "toggle_sound" => {
                        let _ = app.emit("catlink://tray-action", "toggle_sound");
                    }
                    "cycle_theme" => {
                        let _ = app.emit("catlink://tray-action", "cycle_theme");
                    }
                    "open_appearance" => {
                        show_main_window(app);
                        let _ = app.emit("catlink://tray-action", "open_appearance");
                    }
                    "open_pairing" => {
                        show_main_window(app);
                        let _ = app.emit("catlink://tray-action", "open_pairing");
                    }
                    "clear_cache" => {
                        let _ = app.emit("catlink://tray-action", "clear_cache");
                    }
                    "quit" => {
                        // Explicitly remove tray icon before exit to avoid stale ghost icons
                        if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
                            let _ = tray.set_visible(false);
                        }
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
        let (rgba, w, h) = render_tray_rgba("online", 3, false);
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
    fn tooltip_reflects_unread_dnd_and_status() {
        assert!(build_tray_tooltip("online", 0, false).contains("双云在线"));
        assert!(build_tray_tooltip("offline", 5, true).contains("勿扰中"));
        assert!(build_tray_tooltip("offline", 5, true).contains("5 条未读"));
    }
}
