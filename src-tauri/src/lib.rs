mod autostart;
mod desktop_remote;
mod html_preview;
mod social;
mod solar_geo;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "catlink-main-tray";
const SINGLE_INSTANCE_PORT: u16 = 47831;
const SINGLE_INSTANCE_TOKEN: &str = "CATLINK_WAKE_V1";
const SINGLE_INSTANCE_SILENT_TOKEN: &str = "CATLINK_SILENT_V1";
const SINGLE_INSTANCE_URI_PREFIX: &str = "CATLINK_URI_V1 ";
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const MIN_DESKTOP_UPDATE_BYTES: u64 = 512 * 1024;
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const MAX_DESKTOP_UPDATE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_UPDATE_CANDIDATE_URLS: usize = 8;
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const DESKTOP_UPDATE_LOW_SPEED_LIMIT_BPS: u64 = 184_320;
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const DESKTOP_UPDATE_LOW_SPEED_TIME_SECS: u64 = 6;
const MAX_PREVIEW_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ATTACHMENT_URL_LEN: usize = 4096;
const MAX_ATTACHMENT_FILENAME_CHARS: usize = 140;
static CONFIG_SAVE_SEQ: AtomicU64 = AtomicU64::new(1);
static ATTACHMENT_DL_SEQ: AtomicU64 = AtomicU64::new(1);
static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
struct UpdateProgressPayload {
    phase: String,
    percent: u8,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed_bytes_per_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_total: Option<u32>,
}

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
    config_write_lock: Arc<Mutex<()>>,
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
            config_write_lock: Arc::new(Mutex::new(())),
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

#[derive(Debug, Clone, Serialize)]
pub struct DesktopAttachmentResult {
    pub ok: bool,
    pub local_path: String,
    pub bytes: u64,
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
        "online" => "云阵列在线",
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
        "online" => "● 云阵列在线",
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
    let updates_item = MenuItem::with_id(app, "open_updates", "检查软件更新", true, None::<&str>)?;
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
            &updates_item,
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
fn acquire_single_instance_lock(
    forward_uris: &[String],
    start_minimized: bool,
) -> SingleInstanceResult {
    match TcpListener::bind(("127.0.0.1", SINGLE_INSTANCE_PORT)) {
        Ok(listener) => SingleInstanceResult::Acquired(listener),
        Err(_) => {
            if let Ok(mut stream) = TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], SINGLE_INSTANCE_PORT)),
                Duration::from_millis(400),
            ) {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
                let wake_line = if let Some(uri) = forward_uris.first() {
                    format!("{SINGLE_INSTANCE_URI_PREFIX}{uri}\n")
                } else if start_minimized {
                    format!("{SINGLE_INSTANCE_SILENT_TOKEN}\n")
                } else {
                    format!("{SINGLE_INSTANCE_TOKEN}\n")
                };
                let _ = stream.write_all(wake_line.as_bytes());
                let _ = stream.flush();
                let mut reader = BufReader::new(stream);
                let mut reply = String::new();
                match reader.read_line(&mut reply) {
                    Ok(n) if n > 0 && reply.trim() == "CATLINK_WAKE_OK" => {
                        return SingleInstanceResult::ExistingWoken;
                    }
                    // Backward compatibility: older CatLink instances (<= v0.9.18) drop unknown
                    // CATLINK_SILENT_V1 lines and cleanly close the socket (0-byte EOF).
                    // Timeouts or foreign non-empty responses fall through to PortBusyProceed.
                    Ok(0) if start_minimized && forward_uris.is_empty() => {
                        return SingleInstanceResult::ExistingWoken;
                    }
                    _ => {}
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
    if let Some(remote_state) = app.try_state::<desktop_remote::DesktopRemoteState>() {
        remote_state.sync_theme_mode(&app, &next_snap.theme_mode);
    }
    Ok(())
}

fn config_backup_path(primary: &Path) -> PathBuf {
    let name = primary
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("catlink-ui-config.json");
    primary.with_file_name(format!("{name}.bak"))
}

fn is_valid_json_object_str(raw: &str) -> bool {
    matches!(
        serde_json::from_str::<serde_json::Value>(raw),
        Ok(serde_json::Value::Object(_))
    )
}

fn rename_with_retry(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
    let mut last_err: Option<std::io::Error> = None;
    let backoff_ms = [30u64, 80, 160];
    for attempt in 0..=backoff_ms.len() {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
                ) || matches!(e.raw_os_error(), Some(5) | Some(32) | Some(33));
                last_err = Some(e);
                if retryable && attempt < backoff_ms.len() {
                    std::thread::sleep(std::time::Duration::from_millis(backoff_ms[attempt]));
                    continue;
                }
                break;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename failed")))
}

fn read_user_config_with_backup(path: &Path) -> Result<Option<String>, String> {
    let bak = config_backup_path(path);
    if path.exists() {
        if let Ok(content) = fs::read_to_string(path) {
            if is_valid_json_object_str(&content) {
                return Ok(Some(content));
            }
        }
    }
    if bak.exists() {
        if let Ok(content) = fs::read_to_string(&bak) {
            if is_valid_json_object_str(&content) {
                let _ = write_user_config_atomic(path, &content);
                return Ok(Some(content));
            }
        }
    }
    Ok(None)
}

fn write_user_config_atomic(path: &Path, config_json: &str) -> Result<(), String> {
    if !is_valid_json_object_str(config_json) {
        return Err("refusing to persist invalid non-object JSON config".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("failed to create config dir: {e}"))?;
    }
    let seq = CONFIG_SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let base_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("catlink-ui-config.json");
    let tmp = path.with_file_name(format!("{base_name}.tmp.{}.{seq}", std::process::id()));
    let bytes = config_json.as_bytes();
    {
        let mut f =
            fs::File::create(&tmp).map_err(|e| format!("failed to create tmp config: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("failed to write tmp config: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("failed to fsync tmp config: {e}"))?;
    }
    if path.exists() {
        if let Ok(prev) = fs::read(path) {
            if !prev.is_empty() && prev.as_slice() != bytes {
                if let Ok(prev_str) = std::str::from_utf8(&prev) {
                    if is_valid_json_object_str(prev_str) {
                        let bak = config_backup_path(path);
                        let bak_tmp = path.with_file_name(format!(
                            "{base_name}.bak.tmp.{}.{seq}",
                            std::process::id()
                        ));
                        if let Ok(mut bf) = fs::File::create(&bak_tmp) {
                            if bf.write_all(&prev).is_ok() && bf.sync_all().is_ok() {
                                drop(bf);
                                let _ = rename_with_retry(&bak_tmp, &bak);
                            }
                        }
                        let _ = fs::remove_file(&bak_tmp);
                    }
                }
            }
        }
    }
    match rename_with_retry(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(format!("failed to commit config: {e}"))
        }
    }
}

#[tauri::command]
async fn load_user_config<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, TrayRuntimeState>,
) -> Result<Option<String>, String> {
    let path = config_file_path(&app)?;
    let lock = Arc::clone(&state.config_write_lock);
    tokio::task::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        read_user_config_with_backup(&path)
    })
    .await
    .map_err(|e| format!("config load task failed: {e}"))?
}

#[tauri::command]
async fn save_user_config<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, TrayRuntimeState>,
    config_json: String,
) -> Result<(), String> {
    let path = config_file_path(&app)?;
    let lock = Arc::clone(&state.config_write_lock);
    tokio::task::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        write_user_config_atomic(&path, &config_json)
    })
    .await
    .map_err(|e| format!("config save task failed: {e}"))?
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

fn validate_external_url(raw_url: &str) -> Result<String, String> {
    let url = raw_url.trim();
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("仅支持打开 http:// 或 https:// 外部链接".to_string());
    }
    if url.len() > 2048 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("外部链接包含非法字符".to_string());
    }
    Ok(url.to_string())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let clean = validate_external_url(&url)?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("无法打开外部浏览器：{e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("无法打开外部浏览器：{e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("无法打开外部浏览器：{e}"))?;
        return Ok(());
    }
}

fn is_private_or_loopback_ipv4(ip: std::net::Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_private() {
        return true;
    }
    let octets = ip.octets();
    // RFC 6598 CGNAT / private mesh range (100.64.0.0/10)
    octets[0] == 100 && (64..=127).contains(&octets[1])
}

fn is_private_or_loopback_ipv6(ip: std::net::Ipv6Addr) -> bool {
    ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00
}

fn is_valid_domain_host(host: &str) -> bool {
    if !host.contains('.') || host.len() > 253 {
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
            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn url_path_has_parent_traversal(url: &str) -> bool {
    let without_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    let path_part = match without_scheme.find('/') {
        Some(idx) => {
            let tail = &without_scheme[idx..];
            tail.split(['?', '#']).next().unwrap_or(tail)
        }
        None => return false,
    };
    let lower = path_part.to_ascii_lowercase();
    if lower.contains("%2f") || lower.contains("%5c") {
        return true;
    }
    for raw_seg in lower.split('/') {
        let decoded = raw_seg.replace("%2e", ".");
        if decoded == ".." {
            return true;
        }
    }
    false
}

fn is_dangerous_executable_extension(file_name: &str) -> bool {
    let lower = file_name.trim().trim_end_matches('.').to_ascii_lowercase();
    let Some(dot) = lower.rfind('.') else {
        return false;
    };
    let ext = &lower[dot + 1..];
    matches!(
        ext,
        "exe"
            | "msi"
            | "msp"
            | "mst"
            | "bat"
            | "cmd"
            | "com"
            | "scr"
            | "pif"
            | "vbs"
            | "vbe"
            | "js"
            | "jse"
            | "wsf"
            | "wsh"
            | "ps1"
            | "psm1"
            | "hta"
            | "reg"
            | "lnk"
            | "jar"
            | "cpl"
            | "msc"
            | "inf"
            | "url"
            | "scf"
    )
}

fn strip_token_and_fragment_for_cache_key(url: &str) -> String {
    let no_frag = url.split('#').next().unwrap_or(url);
    let Some((base, query)) = no_frag.split_once('?') else {
        return no_frag.to_string();
    };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|pair| {
            let key = pair.split('=').next().unwrap_or("").trim();
            !key.is_empty() && !key.eq_ignore_ascii_case("token")
        })
        .collect();
    if kept.is_empty() {
        base.to_string()
    } else {
        format!("{base}?{}", kept.join("&"))
    }
}

fn is_catlink_api_attachment_path(url: &str) -> bool {
    let without_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("");
    let Some(idx) = without_scheme.find('/') else {
        return false;
    };
    let path = without_scheme[idx..].split(['?', '#']).next().unwrap_or("");
    path.starts_with("/api/v1/files/") || path.starts_with("/api/v1/bundles/")
}

fn validate_attachment_download_url(raw_url: &str) -> Result<String, String> {
    let url = raw_url.trim();
    if url.is_empty() || url.len() > MAX_ATTACHMENT_URL_LEN {
        return Err("附件下载地址为空或超出长度限制".to_string());
    }
    if url
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err("附件下载地址包含非法字符".to_string());
    }
    if url_path_has_parent_traversal(url) {
        return Err("附件下载地址包含非法路径片段".to_string());
    }

    let (is_https, after_scheme) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err("仅支持 http://（本机/局域网）或 https:// 附件下载地址".to_string());
    };

    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("附件下载地址主机格式无效".to_string());
    }

    let (host, is_bracketed_ipv6) = if authority.starts_with('[') {
        let Some(close_idx) = authority.find(']') else {
            return Err("附件下载地址 IPv6 主机格式无效".to_string());
        };
        let inner = &authority[1..close_idx];
        let rest = &authority[close_idx + 1..];
        if !rest.is_empty() {
            let Some(port_str) = rest.strip_prefix(':') else {
                return Err("附件下载地址端口格式无效".to_string());
            };
            let Ok(port) = port_str.parse::<u16>() else {
                return Err("附件下载地址端口超出范围".to_string());
            };
            if port == 0 {
                return Err("附件下载地址端口不能为 0".to_string());
            }
        }
        (inner, true)
    } else {
        if authority.contains('[') || authority.contains(']') {
            return Err("附件下载地址主机格式无效".to_string());
        }
        match authority.rsplit_once(':') {
            Some((h, port_str)) => {
                if h.contains(':') {
                    return Err("附件下载地址 IPv6 主机需使用方括号包裹".to_string());
                }
                let Ok(port) = port_str.parse::<u16>() else {
                    return Err("附件下载地址端口格式无效".to_string());
                };
                if port == 0 {
                    return Err("附件下载地址端口不能为 0".to_string());
                }
                (h, false)
            }
            None => (authority, false),
        }
    };

    if host.is_empty() {
        return Err("附件下载地址缺少主机名".to_string());
    }

    let host_lower = host.to_ascii_lowercase();
    if is_https {
        let host_ok = if is_bracketed_ipv6 {
            host_lower.parse::<std::net::Ipv6Addr>().is_ok()
        } else if let Ok(v4) = host_lower.parse::<std::net::Ipv4Addr>() {
            !v4.is_unspecified()
        } else {
            host_lower == "localhost" || is_valid_domain_host(&host_lower)
        };
        if !host_ok {
            return Err("附件 HTTPS 下载域名格式无效".to_string());
        }
    } else {
        let local_or_lan = if is_bracketed_ipv6 {
            host_lower
                .parse::<std::net::Ipv6Addr>()
                .is_ok_and(is_private_or_loopback_ipv6)
        } else if let Ok(v4) = host_lower.parse::<std::net::Ipv4Addr>() {
            is_private_or_loopback_ipv4(v4)
        } else {
            host_lower == "localhost"
        };
        if !local_or_lan {
            return Err("明文 HTTP 附件下载仅允许本机或局域网私网地址".to_string());
        }
    }

    Ok(url.to_string())
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn sanitize_attachment_filename(raw_name: &str) -> String {
    const FALLBACK: &str = "catlink_file.bin";
    let last_segment = raw_name
        .split(['/', '\\'])
        .rfind(|seg| !seg.trim().is_empty())
        .unwrap_or("");

    let mut cleaned: String = last_segment
        .chars()
        .filter(|&c| {
            !c.is_control()
                && !matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
        })
        .collect();

    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", ".");
    }
    let cleaned = cleaned
        .trim_matches(|c: char| c.is_whitespace() || c == '.')
        .to_string();

    if cleaned.is_empty() {
        return FALLBACK.to_string();
    }

    let (mut stem, ext_opt) = match cleaned.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < cleaned.len() => {
            let candidate_ext = &cleaned[dot + 1..];
            let candidate_stem =
                cleaned[..dot].trim_end_matches(|c: char| c.is_whitespace() || c == '.');
            if !candidate_stem.is_empty()
                && !candidate_ext.is_empty()
                && candidate_ext.chars().count() <= 20
                && !candidate_ext.chars().any(|c| c.is_whitespace())
            {
                (candidate_stem.to_string(), Some(candidate_ext.to_string()))
            } else {
                (cleaned, None)
            }
        }
        _ => (cleaned, None),
    };

    if is_windows_reserved_device_name(&stem) {
        stem = format!("_{stem}");
    }

    let result = match ext_opt {
        Some(ext) => {
            let ext_len = ext.chars().count();
            let max_stem_chars = MAX_ATTACHMENT_FILENAME_CHARS.saturating_sub(ext_len + 1);
            let truncated_stem: String = stem.chars().take(max_stem_chars).collect();
            let trimmed_stem =
                truncated_stem.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
            let final_stem = if trimmed_stem.is_empty() {
                "catlink_file"
            } else {
                trimmed_stem
            };
            format!("{final_stem}.{ext}")
        }
        None => {
            let truncated: String = stem.chars().take(MAX_ATTACHMENT_FILENAME_CHARS).collect();
            let trimmed = truncated.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
            if trimmed.is_empty() {
                FALLBACK.to_string()
            } else {
                trimmed.to_string()
            }
        }
    };

    if result.is_empty() {
        FALLBACK.to_string()
    } else {
        result
    }
}

fn path_exists_any(path: &Path) -> bool {
    path.exists() || path.symlink_metadata().is_ok()
}

fn resolve_unique_save_path(dir: &Path, safe_name: &str) -> PathBuf {
    let initial = dir.join(safe_name);
    if !path_exists_any(&initial) {
        return initial;
    }

    let (stem, ext_with_dot) = match safe_name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < safe_name.len() => {
            (&safe_name[..dot], Some(&safe_name[dot..]))
        }
        _ => (safe_name, None),
    };

    for idx in 1..=999u32 {
        let candidate_name = match ext_with_dot {
            Some(ext) => format!("{stem} ({idx}){ext}"),
            None => format!("{stem} ({idx})"),
        };
        let candidate = dir.join(candidate_name);
        if !path_exists_any(&candidate) {
            return candidate;
        }
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ATTACHMENT_DL_SEQ.fetch_add(1, Ordering::Relaxed);
    let fallback_name = match ext_with_dot {
        Some(ext) => format!("{stem} ({ts}-{seq}){ext}"),
        None => format!("{stem} ({ts}-{seq})"),
    };
    dir.join(fallback_name)
}

fn prune_preview_cache_dir(
    cache_root: &Path,
    max_total_bytes: u64,
    protect_path: Option<&Path>,
) {
    if !cache_root.is_dir() {
        return;
    }

    let mut stack = vec![cache_root.to_path_buf()];
    let mut subdirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                subdirs.push(path.clone());
                stack.push(path);
            } else if ft.is_file() {
                if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
                    if fname.starts_with(".cltmp.") && fname.ends_with(".tmp") {
                        continue;
                    }
                }
                if let Ok(meta) = entry.metadata() {
                    let len = meta.len();
                    let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    total_bytes = total_bytes.saturating_add(len);
                    files.push((path, len, mtime));
                }
            }
        }
    }

    if total_bytes > max_total_bytes {
        files.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.0.cmp(&b.0)));
        for (path, len, _) in files {
            if total_bytes <= max_total_bytes {
                break;
            }
            if protect_path.is_some_and(|p| p == path.as_path()) {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                total_bytes = total_bytes.saturating_sub(len);
            }
        }
    }

    subdirs.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    for dir in subdirs {
        let _ = fs::remove_dir(&dir);
    }
}

fn reveal_path_in_file_manager(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let clean = path.to_string_lossy().replace('"', "");
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{clean}\""))
            .spawn()
            .map_err(|e| format!("无法在资源管理器中定位文件：{e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn()
            .map_err(|e| format!("无法在访达中定位文件：{e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(parent) = path.parent() {
            std::process::Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| format!("无法打开文件所在目录：{e}"))?;
        }
        return Ok(());
    }
}

fn format_machine_display_label_for_error(raw: &str) -> String {
    let clean = raw.trim();
    if clean.is_empty() {
        return String::new();
    }
    match clean.to_ascii_lowercase().as_str() {
        "development" | "dev" => "开发机".to_string(),
        "training" | "train" => "训练机".to_string(),
        "android" | "phone" | "mobile" => "手机".to_string(),
        _ => clean.chars().take(32).collect(),
    }
}

fn format_gateway_download_http_error(http_code: u16, raw_body: &str) -> String {
    let mut code = String::new();
    let mut source_machine = String::new();
    let trimmed = raw_body.trim();
    if trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if let Some(s) = val.get("error_code").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                code = s.to_ascii_uppercase();
            } else if let Some(s) = val
                .get("data")
                .and_then(|d| d.get("error_code"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                code = s.to_ascii_uppercase();
            } else if let Some(s) = val.get("error").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                code = s.to_ascii_uppercase();
            }

            if let Some(m) = val.get("source_machine").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                source_machine = m.to_string();
            } else if let Some(m) = val
                .get("data")
                .and_then(|d| d.get("source_machine"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                source_machine = m.to_string();
            }
        }
    }

    let label = format_machine_display_label_for_error(&source_machine);
    let upper_body = raw_body.to_ascii_uppercase();

    if code == "SOURCE_MACHINE_OFFLINE"
        || code == "TARGET_MACHINE_OFFLINE"
        || code == "NO_ONLINE_BRIDGE"
        || (http_code == 503 && upper_body.contains("SOURCE_MACHINE_OFFLINE"))
    {
        return if label.is_empty() {
            "来源电脑当前离线，上线后可重试下载".to_string()
        } else {
            format!("来源电脑（{label}）当前离线，上线后可重试下载")
        };
    }

    // Bridge v3.1.13 origin rehydration errors (strictly ahead of generic 401/403/404/409; never echo local paths)
    if code == "ORIGIN_FILE_MODIFIED" || (http_code == 409 && upper_body.contains("ORIGIN_FILE_MODIFIED")) {
        return if label.is_empty() {
            "电脑上的原文件已被修改，为保障安全已拒绝重新拉取".to_string()
        } else {
            format!("{label} 上的原文件已被修改，为保障安全已拒绝重新拉取")
        };
    }
    if code == "ORIGIN_FILE_MISSING" || (http_code == 404 && upper_body.contains("ORIGIN_FILE_MISSING")) {
        return if label.is_empty() {
            "电脑上的原始文件已被删除或移动，无法重新下载".to_string()
        } else {
            format!("{label} 上的原始文件已被删除或移动，无法重新下载")
        };
    }
    if code == "ORIGIN_FILE_FORBIDDEN" || (http_code == 403 && upper_body.contains("ORIGIN_FILE_FORBIDDEN")) {
        return if label.is_empty() {
            "电脑上的原文件受安全策略保护，无法重新拉取".to_string()
        } else {
            format!("{label} 上的原文件受安全策略保护，无法重新拉取")
        };
    }

    if http_code == 410 || code == "ORIGINAL_EVICTED" || upper_body.contains("ORIGINAL_EVICTED") {
        return "该文件的电脑端原件已自动滚动清理".to_string();
    }
    if http_code == 404 {
        return "文件已不存在或已被清理".to_string();
    }
    if http_code == 409 {
        return "文件状态冲突，请稍后重试".to_string();
    }
    if http_code == 401 || http_code == 403 {
        return "访问权限不足或连接凭证已变化，请检查连接后重试".to_string();
    }
    if http_code == 503 {
        return "电脑网关当前离线或暂不可达，请稍后重试".to_string();
    }
    if http_code == 504 {
        return "拉取文件超时，请稍后重试".to_string();
    }
    format!("附件下载失败 (HTTP {http_code})")
}

fn download_attachment_via_curl(
    url: &str,
    auth_token: Option<&str>,
    dest_path: &Path,
) -> Result<u64, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (url, auth_token, dest_path);
        return Err("当前仅支持 Windows 桌面端原生附件下载".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const MAX_ATTACHMENT_DOWNLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;

        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建附件目标目录：{e}"))?;
        }

        let seq = ATTACHMENT_DL_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = dest_path.with_file_name(format!(
            ".cltmp.{}.{seq}.tmp",
            std::process::id()
        ));
        let _ = fs::remove_file(&tmp_path);

        let max_filesize_str = MAX_ATTACHMENT_DOWNLOAD_BYTES.to_string();
        let mut cmd = std::process::Command::new("curl.exe");
        cmd.args([
            "--silent",
            "--show-error",
            "--connect-timeout",
            "10",
            "--speed-limit",
            "16384",
            "--speed-time",
            "60",
            "--max-filesize",
            &max_filesize_str,
            "--proto",
            "=http,https",
            "--noproxy",
            "127.0.0.1,localhost,::1",
            "-w",
            "%{http_code}",
        ]);

        // Pass Bearer auth strictly via stdin --config - (never visible in Win32 process command line),
        // and only when requesting CatLink gateway attachment endpoints.
        let safe_bearer: Option<&str> = if is_catlink_api_attachment_path(url) {
            auth_token.map(str::trim).filter(|tok| {
                !tok.is_empty()
                    && tok.len() <= 512
                    && tok.bytes().all(|b| {
                        b.is_ascii_alphanumeric()
                            || matches!(b, b'.' | b'_' | b'-' | b'~' | b'+' | b'/' | b'=')
                    })
            })
        } else {
            None
        };

        if safe_bearer.is_some() {
            cmd.arg("--config").arg("-");
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }

        let mut child = cmd
            .arg("-o")
            .arg(&tmp_path)
            .arg("--")
            .arg(url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!("启动系统下载组件失败：{e}")
            })?;

        if let Some(tok) = safe_bearer {
            if let Some(mut stdin) = child.stdin.take() {
                let cfg = format!("header = \"Authorization: Bearer {tok}\"\n");
                let _ = stdin.write_all(cfg.as_bytes());
                let _ = stdin.flush();
            }
        }

        let output = child.wait_with_output().map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("等待附件下载组件异常：{e}")
        })?;

        if !output.status.success() {
            let _ = fs::remove_file(&tmp_path);
            let err_msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err_msg.is_empty() {
                format!("附件下载失败（退出码 {:?}）", output.status.code())
            } else {
                format!("附件下载失败：{err_msg}")
            });
        }

        let http_code: u16 = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse::<u16>()
            .unwrap_or(0);
        if http_code != 0 && !(200..=299).contains(&http_code) {
            let mut snippet_buf = vec![0u8; 4096];
            let snippet = fs::File::open(&tmp_path)
                .and_then(|mut f| {
                    use std::io::Read;
                    let n = f.read(&mut snippet_buf)?;
                    snippet_buf.truncate(n);
                    Ok(String::from_utf8_lossy(&snippet_buf).into_owned())
                })
                .unwrap_or_default();
            let _ = fs::remove_file(&tmp_path);
            return Err(format_gateway_download_http_error(http_code, &snippet));
        }

        let bytes = match fs::metadata(&tmp_path) {
            Ok(meta) => meta.len(),
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("无法读取已下载附件：{e}"));
            }
        };

        if bytes == 0 {
            let _ = fs::remove_file(&tmp_path);
            return Err("下载到的附件内容为空（0 字节）".to_string());
        }
        if bytes > MAX_ATTACHMENT_DOWNLOAD_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err("附件大小超过 4 GiB 上限，已取消保存".to_string());
        }

        if dest_path.exists() {
            let _ = fs::remove_file(dest_path);
        }
        if let Err(e) = fs::rename(&tmp_path, dest_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("附件落盘失败：{e}"));
        }

        Ok(bytes)
    }
}

#[tauri::command]
async fn open_attachment_with_system<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    file_name: String,
    auth_token: Option<String>,
) -> Result<DesktopAttachmentResult, String> {
    let clean_url = validate_attachment_download_url(&url)?;
    let safe_name = sanitize_attachment_filename(&file_name);

    let cache_url_key = strip_token_and_fragment_for_cache_key(&clean_url);
    let mut hasher = Sha256::new();
    hasher.update(cache_url_key.as_bytes());
    hasher.update(b"\0");
    hasher.update(safe_name.as_bytes());
    let cache_hash = hex::encode(hasher.finalize());
    let cache_key = &cache_hash[..16];

    let cache_root = app_data_dir(&app)?.join("preview-cache");
    let cached_path = cache_root.join(cache_key).join(&safe_name);

    let bytes = match fs::metadata(&cached_path) {
        Ok(meta) if meta.is_file() && meta.len() > 0 => {
            if let Ok(f) = fs::File::options().write(true).open(&cached_path) {
                let _ = f.set_modified(std::time::SystemTime::now());
            }
            meta.len()
        }
        _ => {
            let dl_dest = cached_path.clone();
            let downloaded = tokio::task::spawn_blocking(move || {
                download_attachment_via_curl(&clean_url, auth_token.as_deref(), &dl_dest)
            })
            .await
            .map_err(|e| format!("附件下载线程异常：{e}"))??;

            let prune_root = cache_root.clone();
            let protect = cached_path.clone();
            let effective_budget = if downloaded > MAX_PREVIEW_CACHE_BYTES {
                downloaded.saturating_add(MAX_PREVIEW_CACHE_BYTES)
            } else {
                MAX_PREVIEW_CACHE_BYTES
            };
            let _ = tokio::task::spawn_blocking(move || {
                prune_preview_cache_dir(&prune_root, effective_budget, Some(&protect));
            });
            downloaded
        }
    };

    // Never directly ShellExecute executable/script files via explorer.exe; reveal in folder safely instead
    if is_dangerous_executable_extension(&safe_name) {
        reveal_path_in_file_manager(&cached_path)?;
        return Ok(DesktopAttachmentResult {
            ok: true,
            local_path: cached_path.to_string_lossy().into_owned(),
            bytes,
        });
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&cached_path)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开附件：{e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&cached_path)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开附件：{e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&cached_path)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开附件：{e}"))?;
    }

    Ok(DesktopAttachmentResult {
        ok: true,
        local_path: cached_path.to_string_lossy().into_owned(),
        bytes,
    })
}

#[tauri::command]
async fn save_attachment_to_downloads<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    file_name: String,
    auth_token: Option<String>,
    reveal_in_folder: Option<bool>,
) -> Result<DesktopAttachmentResult, String> {
    let clean_url = validate_attachment_download_url(&url)?;
    let safe_name = sanitize_attachment_filename(&file_name);

    let downloads_dir = match std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        Some(profile) => PathBuf::from(profile).join("Downloads").join("CatLink"),
        None => app_data_dir(&app)?.join("downloads"),
    };
    fs::create_dir_all(&downloads_dir).map_err(|e| format!("无法创建下载目录：{e}"))?;

    let saved_path = resolve_unique_save_path(&downloads_dir, &safe_name);
    let dl_dest = saved_path.clone();
    let bytes = tokio::task::spawn_blocking(move || {
        download_attachment_via_curl(&clean_url, auth_token.as_deref(), &dl_dest)
    })
    .await
    .map_err(|e| format!("附件下载线程异常：{e}"))??;

    if reveal_in_folder == Some(true) {
        let _ = reveal_path_in_file_manager(&saved_path);
    }

    Ok(DesktopAttachmentResult {
        ok: true,
        local_path: saved_path.to_string_lossy().into_owned(),
        bytes,
    })
}

const MAX_LOCAL_FEEDBACK_ZIP_BYTES: usize = 8 * 1024 * 1024;

fn decode_and_validate_feedback_zip_base64(base64_data: &str) -> Result<Vec<u8>, String> {
    let compact: String = base64_data.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err("离线反馈包内容为空".to_string());
    }
    if compact.len() > (MAX_LOCAL_FEEDBACK_ZIP_BYTES * 4) / 3 + 16 {
        return Err("离线反馈包超过 8 MiB 安全上限".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| "离线反馈包 Base64 解码失败".to_string())?;
    if bytes.len() < 22 || bytes.len() > MAX_LOCAL_FEEDBACK_ZIP_BYTES {
        return Err("离线反馈包大小无效".to_string());
    }
    if &bytes[0..4] != b"PK\x03\x04" {
        return Err("离线反馈包缺少有效 ZIP 文件头".to_string());
    }
    Ok(bytes)
}

#[tauri::command]
async fn save_local_feedback_zip<R: Runtime>(
    app: AppHandle<R>,
    file_name: String,
    base64_data: String,
    reveal_in_folder: Option<bool>,
) -> Result<DesktopAttachmentResult, String> {
    let raw_bytes = decode_and_validate_feedback_zip_base64(&base64_data)?;
    let mut safe_name = sanitize_attachment_filename(&file_name);
    if !safe_name.to_ascii_lowercase().ends_with(".zip") {
        safe_name.push_str(".zip");
    }

    let downloads_dir = match std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        Some(profile) => PathBuf::from(profile).join("Downloads").join("CatLink"),
        None => match std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            Some(home) => PathBuf::from(home).join("Downloads").join("CatLink"),
            None => app_data_dir(&app)?.join("downloads"),
        },
    };
    fs::create_dir_all(&downloads_dir).map_err(|e| format!("无法创建下载目录：{e}"))?;

    let saved_path = resolve_unique_save_path(&downloads_dir, &safe_name);
    let tmp_path = saved_path.with_extension(format!(
        "zip.tmp.{}",
        ATTACHMENT_DL_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let write_res = (|| -> Result<(), String> {
        let mut f = fs::File::create(&tmp_path).map_err(|e| format!("写入反馈包失败：{e}"))?;
        f.write_all(&raw_bytes).map_err(|e| format!("写入反馈包失败：{e}"))?;
        f.sync_all().ok();
        drop(f);
        fs::rename(&tmp_path, &saved_path).map_err(|e| format!("落盘反馈包失败：{e}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if reveal_in_folder != Some(false) {
        let _ = reveal_path_in_file_manager(&saved_path);
    }

    Ok(DesktopAttachmentResult {
        ok: true,
        local_path: saved_path.to_string_lossy().into_owned(),
        bytes: raw_bytes.len() as u64,
    })
}

fn validate_https_url(raw_url: &str) -> Result<String, String> {
    let url = raw_url.trim();
    if !url.starts_with("https://") {
        return Err("更新下载地址必须使用 HTTPS 加密连接".to_string());
    }
    if url.len() > 2048 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("更新下载地址包含非法字符".to_string());
    }
    let after_scheme = &url["https://".len()..];
    let host_part = after_scheme.split('/').next().unwrap_or("");
    if host_part.is_empty() || !host_part.contains('.') || host_part.contains('@') {
        return Err("更新下载域名格式无效".to_string());
    }
    Ok(url.to_string())
}

fn validate_https_url_list(urls: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for raw in urls {
        if let Ok(clean) = validate_https_url(raw) {
            if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&clean)) {
                out.push(clean);
                if out.len() >= MAX_UPDATE_CANDIDATE_URLS {
                    break;
                }
            }
        }
    }
    if out.is_empty() {
        return Err("缺少有效的 HTTPS 更新地址".to_string());
    }
    Ok(out)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn describe_desktop_update_channel(url: &str) -> &'static str {
    let after_scheme = url
        .trim()
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("");
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_only = authority
        .rsplit_once(':')
        .map(|(h, _)| h)
        .unwrap_or(authority)
        .to_ascii_lowercase();
    if host_only == "github.com"
        || host_only.ends_with(".github.com")
        || host_only.ends_with(".githubusercontent.com")
    {
        "GitHub 官方直连"
    } else if host_only == "cdn.gh-proxy.org" {
        "优选加速通道 · CDN"
    } else if host_only == "edgeone.gh-proxy.com" {
        "优选加速通道 · EdgeOne"
    } else if host_only == "hk.gh-proxy.com" {
        "优选加速通道 · 香港"
    } else if host_only == "gh-proxy.com" || host_only == "gh-proxy.org" {
        "优选加速通道"
    } else if !host_only.is_empty() {
        "自定义加速通道"
    } else {
        "高速下载通道"
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn build_desktop_update_curl_args(
    dl_url: &str,
    target_path: &Path,
    is_last_channel: bool,
) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = vec![
        "--fail".into(),
        "--location".into(),
        "--silent".into(),
        "--show-error".into(),
        "--connect-timeout".into(),
        (if is_last_channel { "12" } else { "6" }).into(),
        "--max-time".into(),
        (if is_last_channel { "300" } else { "120" }).into(),
        "--max-filesize".into(),
        MAX_DESKTOP_UPDATE_BYTES.to_string().into(),
        "--proto".into(),
        "=https".into(),
        "--proto-redir".into(),
        "=https".into(),
    ];
    if !is_last_channel {
        args.push("--speed-limit".into());
        args.push(DESKTOP_UPDATE_LOW_SPEED_LIMIT_BPS.to_string().into());
        args.push("--speed-time".into());
        args.push(DESKTOP_UPDATE_LOW_SPEED_TIME_SECS.to_string().into());
    }
    args.push("-o".into());
    args.push(target_path.as_os_str().to_os_string());
    args.push("--".into());
    args.push(dl_url.into());
    args
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone)]
struct DesktopChannelProbe {
    url: String,
    original_index: usize,
    reachable: bool,
    bytes_read: u64,
    elapsed_ms: u64,
    throughput_bps: u64,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn rank_desktop_channel_probes_with_unprobed(
    probes: Vec<DesktopChannelProbe>,
    unprobed: &[String],
) -> Vec<String> {
    let (mut reachable, mut failed): (Vec<DesktopChannelProbe>, Vec<DesktopChannelProbe>) = probes
        .into_iter()
        .partition(|p| p.reachable && p.bytes_read > 0);
    reachable.sort_by(|a, b| {
        b.throughput_bps
            .cmp(&a.throughput_bps)
            .then_with(|| a.elapsed_ms.cmp(&b.elapsed_ms))
            .then_with(|| a.original_index.cmp(&b.original_index))
    });
    failed.sort_by(|a, b| a.original_index.cmp(&b.original_index));

    let mut ordered = Vec::with_capacity(reachable.len() + unprobed.len() + failed.len());
    for p in reachable {
        ordered.push(p.url);
    }
    for tail in unprobed {
        if !ordered
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(tail))
            && !failed.iter().any(|f| f.url.eq_ignore_ascii_case(tail))
        {
            ordered.push(tail.clone());
        }
    }
    for p in failed {
        if !ordered
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(p.url.as_str()))
        {
            ordered.push(p.url);
        }
    }
    ordered
}

#[cfg(test)]
fn rank_desktop_channel_probes(probes: Vec<DesktopChannelProbe>) -> Vec<String> {
    rank_desktop_channel_probes_with_unprobed(probes, &[])
}

#[cfg(target_os = "windows")]
fn probe_fastest_desktop_channels(candidates: &[String]) -> Vec<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const PROBE_MAX_CONCURRENCY: usize = MAX_UPDATE_CANDIDATE_URLS;
    const PROBE_LIMIT_BYTES: usize = 64 * 1024;

    if candidates.len() <= 1 {
        return candidates.to_vec();
    }

    let probe_count = candidates.len().min(PROBE_MAX_CONCURRENCY);
    let mut handles = Vec::with_capacity(probe_count);

    for (idx, raw_url) in candidates.iter().take(probe_count).enumerate() {
        let url_owned = raw_url.clone();
        handles.push(std::thread::spawn(move || {
            let started = std::time::Instant::now();
            let mut child = match std::process::Command::new("curl.exe")
                .args([
                    "--fail",
                    "--location",
                    "--silent",
                    "--connect-timeout",
                    "4",
                    "--max-time",
                    "6",
                    "--proto",
                    "=https",
                    "--proto-redir",
                    "=https",
                    "--range",
                    "0-65535",
                    "--",
                ])
                .arg(&url_owned)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
            {
                Ok(c) => c,
                Err(_) => {
                    return DesktopChannelProbe {
                        url: url_owned,
                        original_index: idx,
                        reachable: false,
                        bytes_read: 0,
                        elapsed_ms: 6000,
                        throughput_bps: 0,
                    };
                }
            };

            let mut total_read: usize = 0;
            let mut header = [0u8; 2];
            let mut header_filled: usize = 0;
            let mut header_valid = true;

            if let Some(mut stdout) = child.stdout.take() {
                let mut buf = [0u8; 16_384];
                while total_read < PROBE_LIMIT_BYTES {
                    let want = (PROBE_LIMIT_BYTES - total_read).min(buf.len());
                    match stdout.read(&mut buf[..want]) {
                        Ok(0) => break,
                        Ok(n) => {
                            if header_filled < 2 {
                                let take = (2 - header_filled).min(n);
                                header[header_filled..header_filled + take]
                                    .copy_from_slice(&buf[..take]);
                                header_filled += take;
                                if header_filled == 2 && (header[0] != b'M' || header[1] != b'Z') {
                                    header_valid = false;
                                    break;
                                }
                            }
                            total_read += n;
                        }
                        Err(_) => {
                            header_valid = false;
                            break;
                        }
                    }
                }
            }

            let _ = child.kill();
            let _ = child.wait();

            let elapsed_ms = started.elapsed().as_millis().max(1) as u64;
            let ok = header_valid && header_filled == 2 && total_read >= 2;
            let throughput_bps = if ok {
                (total_read as u64).saturating_mul(1000) / elapsed_ms
            } else {
                0
            };

            DesktopChannelProbe {
                url: url_owned,
                original_index: idx,
                reachable: ok,
                bytes_read: if ok { total_read as u64 } else { 0 },
                elapsed_ms,
                throughput_bps,
            }
        }));
    }

    let mut probes = Vec::with_capacity(probe_count);
    for (idx, handle) in handles.into_iter().enumerate() {
        match handle.join() {
            Ok(p) => probes.push(p),
            Err(_) => probes.push(DesktopChannelProbe {
                url: candidates[idx].clone(),
                original_index: idx,
                reachable: false,
                bytes_read: 0,
                elapsed_ms: 6000,
                throughput_bps: 0,
            }),
        }
    }

    rank_desktop_channel_probes_with_unprobed(probes, &candidates[probe_count..])
}

fn validate_desktop_update_request(download_url: &str, expected_sha256: &str) -> Result<(String, String), String> {
    let url = validate_https_url(download_url)?;
    let sha = expected_sha256.trim().to_ascii_lowercase();
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("缺少有效的 64 位 SHA-256 校验码，为保障安全已拦截安装".to_string());
    }
    Ok((url, sha))
}

#[tauri::command]
async fn fetch_https_text(urls: Vec<String>) -> Result<String, String> {
    let candidates = validate_https_url_list(&urls)?;
    #[cfg(not(target_os = "windows"))]
    {
        let _ = candidates;
        return Err("当前仅支持 Windows 原生安全拉取".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;

        let mut last_err = String::from("所有候选更新通道均无法连接");
        for url in candidates {
            let dl_url = url.clone();
            let curl_res = tokio::task::spawn_blocking(move || {
                std::process::Command::new("curl.exe")
                    .args([
                        "--fail",
                        "--location",
                        "--silent",
                        "--show-error",
                        "--connect-timeout",
                        "8",
                        "--max-time",
                        "18",
                        "--max-filesize",
                        "2097152",
                        "--proto",
                        "=https",
                        "--proto-redir",
                        "=https",
                        "-H",
                        "Accept: application/vnd.github+json, application/json, text/plain, */*",
                        "-H",
                        "User-Agent: CatLink-Desktop-Updater",
                        "--",
                    ])
                    .arg(&dl_url)
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
            })
            .await
            .map_err(|e| format!("网络拉取线程异常：{e}"))?;

            match curl_res {
                Ok(out) if out.status.success() && out.stdout.len() <= MAX_TEXT_BYTES => {
                    if let Ok(text) = String::from_utf8(out.stdout) {
                        if !text.trim().is_empty() {
                            return Ok(text);
                        }
                    }
                    last_err = "响应文本编码无效".to_string();
                }
                Ok(out) => {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    last_err = if msg.is_empty() {
                        format!("拉取失败（退出码 {:?}）", out.status.code())
                    } else {
                        msg
                    };
                }
                Err(e) => {
                    last_err = format!("启动系统网络组件失败：{e}");
                }
            }
        }
        Err(last_err)
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn constant_time_hex_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn verify_pe_and_sha256(path: &Path, expected_sha256_lower: &str) -> Result<u64, String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取已下载安装包：{e}"))?;
    let size = meta.len();
    if size < MIN_DESKTOP_UPDATE_BYTES || size > MAX_DESKTOP_UPDATE_BYTES {
        return Err(format!("下载文件大小异常（{size} 字节），已终止更新"));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("无法打开已下载安装包：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    let mut checked_header = false;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        if !checked_header {
            if n < 2 || buf[0] != b'M' || buf[1] != b'Z' {
                return Err("下载文件不是有效的 Windows 可执行程序（PE 文件头校验失败）".to_string());
            }
            checked_header = true;
        }
        hasher.update(&buf[..n]);
    }
    let actual = hex::encode(hasher.finalize());
    if !constant_time_hex_eq(&actual, expected_sha256_lower) {
        return Err("安装包 SHA-256 校验不匹配，已自动删除并中止更新".to_string());
    }
    Ok(size)
}

fn cleanup_stale_update_artifacts() {
    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe_path.parent() else {
        return;
    };
    let Some(base_name) = exe_path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let prev_name = format!("{base_name}.prev");
    let new_prefix = format!("{base_name}.new.");
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let fname = entry.file_name();
            let Some(name_str) = fname.to_str() else {
                continue;
            };
            if name_str.eq_ignore_ascii_case(&prev_name) || name_str.starts_with(&new_prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn emit_update_progress_detailed<R: Runtime>(
    app: &AppHandle<R>,
    phase: &str,
    percent: u8,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: impl Into<String>,
    speed_bytes_per_sec: Option<u64>,
    channel_label: Option<String>,
    channel_index: Option<u32>,
    channel_total: Option<u32>,
) {
    let _ = app.emit(
        "catlink://update-progress",
        UpdateProgressPayload {
            phase: phase.to_string(),
            percent,
            downloaded_bytes,
            total_bytes,
            message: message.into(),
            speed_bytes_per_sec,
            channel_label,
            channel_index,
            channel_total,
        },
    );
}

fn emit_update_progress<R: Runtime>(
    app: &AppHandle<R>,
    phase: &str,
    percent: u8,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: impl Into<String>,
) {
    emit_update_progress_detailed(
        app,
        phase,
        percent,
        downloaded_bytes,
        total_bytes,
        message,
        None,
        None,
        None,
        None,
    );
}

#[cfg(target_os = "windows")]
fn encode_powershell_utf16le_base64(script: &str) -> String {
    let utf16_bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(utf16_bytes)
}

#[cfg(target_os = "windows")]
const WINDOWS_UPDATER_CREATION_FLAGS: u32 = {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    // IMPORTANT: Never combine CREATE_NO_WINDOW with DETACHED_PROCESS (0x0000_0008).
    // On Windows 10/11, PowerShell 5.1 spawned with DETACHED_PROCESS exits silently with
    // exit code 0 right after EventID 40961 before executing a single line of -EncodedCommand.
    CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
};

#[cfg(target_os = "windows")]
fn spawn_windows_self_replace_and_restart(target_exe: &Path, staged_exe: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    let backup_exe = target_exe.with_file_name(format!(
        "{}.prev",
        target_exe
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("CatLink.exe")
    ));
    let work_dir = target_exe
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::env::temp_dir());
    let log_file = std::env::temp_dir().join("catlink-updater-last.log");
    let esc = |p: &Path| p.to_string_lossy().replace('\'', "''");
    let pid = std::process::id();
    let script = format!(
        "$ErrorActionPreference = 'Stop'\n\
         $pidToWait = {pid}\n\
         $target = '{target}'\n\
         $staged = '{staged}'\n\
         $backup = '{backup}'\n\
         $workDir = '{workdir}'\n\
         $logFile = '{logfile}'\n\
         function Write-UpdLog([string]$msg) {{\n\
           try {{\n\
             $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff')\n\
             [System.IO.File]::AppendAllText($logFile, \"[$ts] $msg`r`n\", [System.Text.UTF8Encoding]::new($false))\n\
           }} catch {{}}\n\
         }}\n\
         try {{ [System.IO.File]::WriteAllText($logFile, '', [System.Text.UTF8Encoding]::new($false)) }} catch {{}}\n\
         Write-UpdLog \"start pid=$pidToWait target=$target staged=$staged\"\n\
         for ($i = 0; $i -lt 60; $i++) {{\n\
           if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) {{ break }}\n\
           Start-Sleep -Milliseconds 500\n\
         }}\n\
         $swapped = $false\n\
         $lastErr = ''\n\
         for ($j = 0; $j -lt 20; $j++) {{\n\
           try {{\n\
             if (Test-Path -LiteralPath $backup) {{ Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }}\n\
             if (Test-Path -LiteralPath $target) {{ Move-Item -LiteralPath $target -Destination $backup -Force }}\n\
             Move-Item -LiteralPath $staged -Destination $target -Force\n\
             $swapped = $true\n\
             break\n\
           }} catch {{\n\
             $lastErr = $_.Exception.Message\n\
             if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {{\n\
               try {{ Move-Item -LiteralPath $backup -Destination $target -Force }} catch {{}}\n\
             }}\n\
             Start-Sleep -Milliseconds 500\n\
           }}\n\
         }}\n\
         if ($swapped) {{\n\
           Write-UpdLog 'swap=ok restarting target'\n\
           try {{ Start-Process -FilePath $target -WorkingDirectory $workDir }} catch {{ Write-UpdLog ('restart_err=' + $_.Exception.Message) }}\n\
           Start-Sleep -Seconds 2\n\
           if (Test-Path -LiteralPath $backup) {{ Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }}\n\
         }} else {{\n\
           Write-UpdLog \"swap=failed err=$lastErr\"\n\
           if (Test-Path -LiteralPath $staged) {{ Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }}\n\
           if (Test-Path -LiteralPath $target) {{ try {{ Start-Process -FilePath $target -WorkingDirectory $workDir }} catch {{}} }}\n\
         }}",
        pid = pid,
        target = esc(target_exe),
        staged = esc(staged_exe),
        backup = esc(&backup_exe),
        workdir = esc(&work_dir),
        logfile = esc(&log_file),
    );
    let encoded = encode_powershell_utf16le_base64(&script);
    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            &encoded,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(WINDOWS_UPDATER_CREATION_FLAGS)
        .spawn()
        .map_err(|e| format!("无法启动无缝替换重启助手：{e}"))?;
    Ok(())
}

#[tauri::command]
async fn install_desktop_update<R: Runtime>(
    app: AppHandle<R>,
    download_url: String,
    download_urls: Option<Vec<String>>,
    expected_sha256: String,
    expected_bytes: Option<u64>,
    version_tag: Option<String>,
) -> Result<(), String> {
    let (primary_url, sha_lower) = validate_desktop_update_request(&download_url, &expected_sha256)?;
    let mut raw_list = Vec::new();
    if let Some(extra) = download_urls {
        raw_list.extend(extra);
    }
    raw_list.push(primary_url);
    let candidate_urls = validate_https_url_list(&raw_list)?;
    if UPDATE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有版本更新正在下载或安装中，请稍候".to_string());
    }

    let result: Result<(), String> = async {
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (&app, &candidate_urls, &sha_lower, &expected_bytes, &version_tag);
            return Err("当前仅 Windows 桌面端支持原地自动热替换更新".to_string());
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let current_exe = std::env::current_exe()
                .map_err(|e| format!("无法定位当前程序路径：{e}"))?;
            let exe_name = current_exe
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("CatLink.exe");
            let staged_exe = current_exe.with_file_name(format!(
                "{exe_name}.new.{}",
                std::process::id()
            ));
            let _ = fs::remove_file(&staged_exe);

            let total_hint = expected_bytes.unwrap_or(0);
            let label = version_tag.unwrap_or_else(|| "最新版本".to_string());

            let ordered_urls = if candidate_urls.len() >= 2 {
                emit_update_progress_detailed(
                    &app,
                    "downloading",
                    1,
                    0,
                    total_hint,
                    "正在并发测速优选最快加速通道...",
                    None,
                    Some("通道并发测速中".to_string()),
                    Some(1),
                    Some(candidate_urls.len() as u32),
                );
                let probe_input = candidate_urls.clone();
                tokio::task::spawn_blocking(move || probe_fastest_desktop_channels(&probe_input))
                    .await
                    .unwrap_or(candidate_urls)
            } else {
                candidate_urls
            };

            struct PollerCancelGuard(std::sync::Arc<AtomicBool>);
            impl Drop for PollerCancelGuard {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::SeqCst);
                }
            }

            let total_channels = ordered_urls.len();
            let total_channels_u32 = total_channels as u32;
            let mut last_download_err = String::from("所有更新下载通道均失败");
            let mut verified_final_size: Option<u64> = None;

            for (idx, dl_url) in ordered_urls.iter().enumerate() {
                let _ = fs::remove_file(&staged_exe);
                let is_last_channel = idx + 1 == total_channels;
                let channel_label = describe_desktop_update_channel(dl_url);
                let channel_idx_u32 = (idx + 1) as u32;
                let channel_note = if idx == 0 {
                    format!("正在通过{channel_label}下载 {label} 安装包...")
                } else {
                    format!(
                        "正在通过{channel_label} ({channel_idx_u32}/{total_channels}) 下载 {label}..."
                    )
                };
                emit_update_progress_detailed(
                    &app,
                    "downloading",
                    2,
                    0,
                    total_hint,
                    channel_note,
                    None,
                    Some(channel_label.to_string()),
                    Some(channel_idx_u32),
                    Some(total_channels_u32),
                );

                let download_done = std::sync::Arc::new(AtomicBool::new(false));
                let _poller_cancel_guard = PollerCancelGuard(download_done.clone());
                let poller_done = download_done.clone();
                let poller_app = app.clone();
                let poller_staged = staged_exe.clone();
                let poller_label = label.clone();
                let poller_handle = std::thread::spawn(move || {
                    let mut window: std::collections::VecDeque<(std::time::Instant, u64)> =
                        std::collections::VecDeque::new();
                    while !poller_done.load(Ordering::SeqCst) {
                        if let Ok(meta) = fs::metadata(&poller_staged) {
                            let dl = meta.len();
                            let now = std::time::Instant::now();
                            window.push_back((now, dl));
                            while window.len() > 2 {
                                if let Some(&(second_ts, _)) = window.get(1) {
                                    if now.saturating_duration_since(second_ts)
                                        >= Duration::from_secs(3)
                                    {
                                        window.pop_front();
                                        continue;
                                    }
                                }
                                break;
                            }
                            let speed_bps = window.front().and_then(|&(base_ts, base_dl)| {
                                let dt_ms = now.saturating_duration_since(base_ts).as_millis() as u64;
                                if dt_ms >= 250 && dl > base_dl {
                                    Some((dl - base_dl).saturating_mul(1000) / dt_ms)
                                } else {
                                    None
                                }
                            });
                            let pct = if total_hint > 0 {
                                ((dl.saturating_mul(92)) / total_hint).min(92) as u8
                            } else {
                                ((dl / (80 * 1024)).min(88) as u8).max(4)
                            };
                            let msg = format!("正在通过{channel_label}下载 {poller_label}...");
                            emit_update_progress_detailed(
                                &poller_app,
                                "downloading",
                                pct,
                                dl,
                                total_hint,
                                msg,
                                speed_bps,
                                Some(channel_label.to_string()),
                                Some(channel_idx_u32),
                                Some(total_channels_u32),
                            );
                        }
                        std::thread::sleep(Duration::from_millis(250));
                    }
                });

                let dl_url_owned = dl_url.clone();
                let dl_target = staged_exe.clone();
                let join_res = tokio::task::spawn_blocking(move || {
                    let curl_args =
                        build_desktop_update_curl_args(&dl_url_owned, &dl_target, is_last_channel);
                    std::process::Command::new("curl.exe")
                        .args(&curl_args)
                        .creation_flags(CREATE_NO_WINDOW)
                        .output()
                })
                .await;

                download_done.store(true, Ordering::SeqCst);
                let _ = poller_handle.join();

                let curl_res = join_res.map_err(|e| {
                    let _ = fs::remove_file(&staged_exe);
                    format!("下载线程异常：{e}")
                })?;

                let output = match curl_res {
                    Ok(out) => out,
                    Err(e) => {
                        let _ = fs::remove_file(&staged_exe);
                        last_download_err = format!("启动系统下载组件失败：{e}");
                        continue;
                    }
                };
                if !output.status.success() {
                    let _ = fs::remove_file(&staged_exe);
                    let err_msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    let is_low_speed_abort = output.status.code() == Some(28)
                        || err_msg.to_ascii_lowercase().contains("too slow");
                    last_download_err = if err_msg.is_empty() {
                        format!("下载更新包失败（退出码 {:?}）", output.status.code())
                    } else {
                        format!("下载更新包失败：{err_msg}")
                    };
                    if !is_last_channel {
                        let next_label = describe_desktop_update_channel(&ordered_urls[idx + 1]);
                        let switch_msg = if is_low_speed_abort {
                            format!(
                                "当前通道偏慢，自动切换更优加速通道 ({}/{total_channels})...",
                                idx + 2
                            )
                        } else {
                            format!(
                                "当前通道连接异常，正在自动切换加速通道 ({}/{total_channels})...",
                                idx + 2
                            )
                        };
                        emit_update_progress_detailed(
                            &app,
                            "downloading",
                            2,
                            0,
                            total_hint,
                            switch_msg,
                            None,
                            Some(next_label.to_string()),
                            Some((idx + 2) as u32),
                            Some(total_channels_u32),
                        );
                    }
                    continue;
                }

                emit_update_progress(
                    &app,
                    "verifying",
                    95,
                    total_hint,
                    total_hint,
                    "下载完成，正在核验 PE 文件头与 SHA-256 完整性...",
                );

                let verify_path = staged_exe.clone();
                let verify_sha = sha_lower.clone();
                let verified_size = tokio::task::spawn_blocking(move || {
                    verify_pe_and_sha256(&verify_path, &verify_sha)
                })
                .await
                .map_err(|e| format!("校验线程异常：{e}"))?;

                match verified_size {
                    Ok(sz) => {
                        verified_final_size = Some(sz);
                        break;
                    }
                    Err(err) => {
                        let _ = fs::remove_file(&staged_exe);
                        last_download_err = err;
                        continue;
                    }
                }
            }

            let final_size = match verified_final_size {
                Some(sz) => sz,
                None => return Err(last_download_err),
            };

            emit_update_progress(
                &app,
                "installing",
                100,
                final_size,
                final_size,
                format!("校验通过，正在自动替换并重启至 {label}..."),
            );

            spawn_windows_self_replace_and_restart(&current_exe, &staged_exe).inspect_err(|_| {
                let _ = fs::remove_file(&staged_exe);
            })?;

            // Give frontend ~300ms to render 100% installing state, then remove tray icon & exit cleanly
            let app_for_exit = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(320));
                app_for_exit.state::<social::SocialState>().shutdown();
                app_for_exit
                    .state::<desktop_remote::DesktopRemoteState>()
                    .cleanup_sync_with_app(&app_for_exit);
                if let Some(tray) = app_for_exit.remove_tray_by_id(TRAY_ID) {
                    let _ = tray.set_visible(false);
                }
                app_for_exit.exit(0);
            });
            Ok(())
        }
    }
    .await;

    if let Err(ref err) = result {
        emit_update_progress(&app, "error", 0, 0, 0, err.clone());
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
    result
}

#[tauri::command]
async fn fetch_ip_geo_location() -> solar_geo::SolarGeoResult {
    solar_geo::fetch_ip_geo_location_singleflight().await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    cleanup_stale_update_artifacts();
    let launch_args: Vec<String> = std::env::args().skip(1).collect();
    let launch_uris = social::extract_catlink_uris_from_args(launch_args.iter().cloned());
    let start_minimized =
        autostart::should_start_minimized_from_args(&launch_args, !launch_uris.is_empty());

    let single_instance_listener =
        match acquire_single_instance_lock(&launch_uris, start_minimized) {
            SingleInstanceResult::Acquired(listener) => Some(listener),
            SingleInstanceResult::ExistingWoken => return,
            SingleInstanceResult::PortBusyProceed => None,
        };

    tauri::Builder::default()
        .manage(TrayRuntimeState::default())
        .manage(html_preview::HtmlPreviewStore::default())
        .manage(desktop_remote::DesktopRemoteState::default())
        .manage(social::SocialState::default())
        .register_uri_scheme_protocol(
            html_preview::PREVIEW_PROTOCOL_SCHEME,
            |ctx, request| {
                let store = ctx.app_handle().state::<html_preview::HtmlPreviewStore>();
                html_preview::handle_preview_http_request(&request, &store)
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            social::SOCIAL_MEDIA_PROTOCOL_SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    let resp = social::handle_social_media_protocol_request(&app, &request).await;
                    responder.respond(resp);
                });
            },
        )
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            // Forward cold-start catlink://f1# / catlink://d1# URIs to frontend once WebView mounts
            if !launch_uris.is_empty() {
                let social_state = app.state::<social::SocialState>();
                for uri in &launch_uris {
                    social_state.push_pending_open_uri(uri.clone());
                }
                let emit_handle = app.handle().clone();
                let uris_for_emit = launch_uris.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(900));
                    for uri in uris_for_emit {
                        let _ = emit_handle.emit(social::OPEN_URI_EVENT_NAME, uri);
                    }
                });
            }

            // Wake existing main window if user clicks desktop shortcut or opens a catlink:// URI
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
                        if reader.read_line(&mut line).is_ok() {
                            let trimmed = line.trim();
                            if trimmed == SINGLE_INSTANCE_TOKEN {
                                let _ = stream_clone.write_all(b"CATLINK_WAKE_OK\n");
                                let _ = stream_clone.flush();
                                show_main_window(&wake_handle);
                            } else if trimmed == SINGLE_INSTANCE_SILENT_TOKEN {
                                let _ = stream_clone.write_all(b"CATLINK_WAKE_OK\n");
                                let _ = stream_clone.flush();
                            } else if let Some(uri_raw) = trimmed.strip_prefix(SINGLE_INSTANCE_URI_PREFIX) {
                                let uri = uri_raw.trim();
                                let uris = social::extract_catlink_uris_from_args([uri.to_string()]);
                                if let Some(valid_uri) = uris.into_iter().next() {
                                    if valid_uri.len() <= 4096 {
                                        let _ = stream_clone.write_all(b"CATLINK_WAKE_OK\n");
                                        let _ = stream_clone.flush();
                                        show_main_window(&wake_handle);
                                        wake_handle
                                            .state::<social::SocialState>()
                                            .push_pending_open_uri(valid_uri.clone());
                                        let _ = wake_handle.emit(social::OPEN_URI_EVENT_NAME, valid_uri);
                                    }
                                }
                            }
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
                    "open_updates" => {
                        show_main_window(app);
                        let _ = app.emit("catlink://tray-action", "open_updates");
                    }
                    "clear_cache" => {
                        let _ = app.emit("catlink://tray-action", "clear_cache");
                    }
                    "quit" => {
                        app.state::<social::SocialState>().shutdown();
                        app.state::<desktop_remote::DesktopRemoteState>()
                            .cleanup_sync_with_app(app);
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

            if !start_minimized {
                show_main_window(app.handle());
            }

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
            autostart::get_desktop_autostart_status,
            autostart::set_desktop_autostart,
            set_tray_state,
            load_user_config,
            save_user_config,
            read_local_gateway_bootstrap,
            send_desktop_notification,
            open_external_url,
            open_attachment_with_system,
            save_attachment_to_downloads,
            save_local_feedback_zip,
            fetch_https_text,
            fetch_ip_geo_location,
            install_desktop_update,
            html_preview::register_html_preview,
            html_preview::revoke_html_preview,
            desktop_remote::desktop_remote_get_status,
            desktop_remote::desktop_remote_ensure_runtime,
            desktop_remote::desktop_remote_launch,
            desktop_remote::desktop_remote_stop,
            desktop_remote::desktop_remote_sync_theme,
            desktop_remote::desktop_remote_toolbar_state,
            desktop_remote::desktop_remote_toolbar_disconnect,
            desktop_remote::desktop_remote_begin_drag,
            desktop_remote::desktop_remote_drag_tick,
            desktop_remote::desktop_remote_end_drag,
            desktop_remote::desktop_remote_move_window,
            desktop_remote::desktop_remote_toggle_maximize,
            desktop_remote::desktop_remote_toggle_fullscreen,
            desktop_remote::desktop_remote_minimize,
            desktop_remote::desktop_remote_focus_main,
            desktop_remote::desktop_remote_set_toolbar_pinned,
            desktop_remote::desktop_remote_set_toolbar_expanded,
            desktop_remote::desktop_remote_notify_clipboard,
            desktop_remote::desktop_remote_toggle_privacy,
            desktop_remote::desktop_remote_sync_privacy,
            social::social_invoke,
            social::social_local_http_proxy
        ])
        .build(tauri::generate_context!())
        .expect("error while building CatLink desktop application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                app_handle.state::<social::SocialState>().shutdown();
                app_handle
                    .state::<desktop_remote::DesktopRemoteState>()
                    .cleanup_sync_with_app(app_handle);
            }
        });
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
        assert!(build_tray_tooltip("online", 0, false).contains("云阵列在线"));
        assert!(build_tray_tooltip("offline", 5, true).contains("勿扰中"));
        assert!(build_tray_tooltip("offline", 5, true).contains("5 条未读"));
    }

    #[test]
    fn update_request_validation_enforces_https_and_sha256() {
        let valid_sha = "a".repeat(64);
        assert!(validate_desktop_update_request(
            "https://github.com/JuryBu/CatLink/releases/download/v0.3.0/catlink-desktop.exe",
            &valid_sha
        )
        .is_ok());
        assert!(validate_desktop_update_request(
            "http://github.com/JuryBu/CatLink/releases/download/v0.3.0/catlink-desktop.exe",
            &valid_sha
        )
        .is_err());
        assert!(validate_desktop_update_request(
            "https://github.com/JuryBu/CatLink/releases/download/v0.3.0/catlink-desktop.exe",
            "short_hash"
        )
        .is_err());
        assert!(validate_desktop_update_request(
            "https://github.com/a\nb",
            &valid_sha
        )
        .is_err());
        let list = validate_https_url_list(&[
            "http://insecure.example/a".to_string(),
            "https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-desktop.exe".to_string(),
            "https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-desktop.exe".to_string(),
            "https://gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-desktop.exe".to_string(),
        ])
        .expect("should keep deduplicated valid https urls");
        assert_eq!(list.len(), 2);
        assert!(validate_external_url("https://github.com/JuryBu/CatLink/releases").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///C:/Windows/win.ini").is_err());
    }

    #[test]
    fn verify_pe_and_sha256_accepts_valid_and_rejects_bad_header_or_hash() {
        let mut dir = std::env::temp_dir();
        dir.push(format!("catlink-pe-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let good_path = dir.join("good.exe");
        let mut bytes = vec![0u8; (MIN_DESKTOP_UPDATE_BYTES + 128) as usize];
        bytes[0] = b'M';
        bytes[1] = b'Z';
        fs::write(&good_path, &bytes).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));

        assert_eq!(verify_pe_and_sha256(&good_path, &digest).unwrap(), bytes.len() as u64);
        assert!(verify_pe_and_sha256(&good_path, &"0".repeat(64)).is_err());

        bytes[0] = b'X';
        fs::write(&good_path, &bytes).unwrap();
        let bad_hdr_digest = hex::encode(Sha256::digest(&bytes));
        assert!(verify_pe_and_sha256(&good_path, &bad_hdr_digest).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn attachment_url_validation_allows_https_and_lan_http_only() {
        let lan_c = std::net::Ipv4Addr::new(192, 168, 1, 25);
        let lan_a = std::net::Ipv4Addr::new(10, 0, 0, 8);
        let lan_b = std::net::Ipv4Addr::new(172, 16, 5, 2);
        let link_local = std::net::Ipv4Addr::new(169, 254, 169, 254);

        assert!(validate_attachment_download_url("https://example.com/files/report.pdf").is_ok());
        assert!(validate_attachment_download_url("https://127.0.0.1:8443/preview.html").is_ok());
        assert!(validate_attachment_download_url("http://127.0.0.1:19800/api/files/123").is_ok());
        assert!(validate_attachment_download_url("http://localhost:8080/demo.docx").is_ok());
        assert!(validate_attachment_download_url("http://[::1]:19800/deck.pptx").is_ok());
        assert!(validate_attachment_download_url(&format!("http://{lan_c}:19800/sheet.xlsx")).is_ok());
        assert!(validate_attachment_download_url(&format!("http://{lan_a}/archive.zip")).is_ok());
        assert!(validate_attachment_download_url(&format!("http://{lan_b}:9000/model.html")).is_ok());

        assert!(validate_attachment_download_url("http://example.com/public.pdf").is_err());
        assert!(validate_attachment_download_url(&format!("http://{link_local}/latest/meta")).is_err());
        assert!(validate_attachment_download_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_attachment_download_url("javascript:alert(1)").is_err());
        assert!(validate_attachment_download_url("https://example.com/files/../secret").is_err());
        assert!(validate_attachment_download_url("https://example.com/files/%2e%2e/secret").is_err());
        assert!(validate_attachment_download_url("https://example.com/files/.%2e/secret").is_err());
        assert!(validate_attachment_download_url("https://example.com/files/report..v2.xlsx").is_ok());
        assert!(validate_attachment_download_url("https://example.com/a b.pdf").is_err());
        assert!(validate_attachment_download_url("https://example.com/a\nb.pdf").is_err());
        assert!(validate_attachment_download_url("http://127.0.0.1@evil.com/a.pdf").is_err());
        let too_long = format!("https://example.com/{}", "a".repeat(MAX_ATTACHMENT_URL_LEN));
        assert!(validate_attachment_download_url(&too_long).is_err());

        assert!(is_dangerous_executable_extension("setup.exe"));
        assert!(is_dangerous_executable_extension("script.PS1"));
        assert!(is_dangerous_executable_extension("app.js"));
        assert!(is_dangerous_executable_extension("evil.bat."));
        assert!(!is_dangerous_executable_extension("showcase_3d.html"));
        assert!(!is_dangerous_executable_extension("report.pdf"));

        assert_eq!(
            strip_token_and_fragment_for_cache_key("http://127.0.0.1:19800/api/v1/files/f1?variant=original&token=abc#top"),
            "http://127.0.0.1:19800/api/v1/files/f1?variant=original"
        );
        assert_eq!(
            strip_token_and_fragment_for_cache_key("http://127.0.0.1:19800/api/v1/files/f1?token=abc"),
            "http://127.0.0.1:19800/api/v1/files/f1"
        );
    }

    #[test]
    fn attachment_filename_sanitization_and_unique_save_path() {
        assert_eq!(sanitize_attachment_filename("../../etc/passwd"), "passwd");
        assert_eq!(
            sanitize_attachment_filename(r"C:\Users\demo\报告.docx"),
            "报告.docx"
        );
        assert_eq!(sanitize_attachment_filename("../.."), "catlink_file.bin");
        assert_eq!(sanitize_attachment_filename("   "), "catlink_file.bin");
        assert_eq!(
            sanitize_attachment_filename("a<b>c:d\"e|f?g*h\r\n.pdf"),
            "abcdefgh.pdf"
        );
        assert_eq!(sanitize_attachment_filename("report..v2.xlsx"), "report.v2.xlsx");
        assert_eq!(sanitize_attachment_filename("CON"), "_CON");
        assert_eq!(sanitize_attachment_filename("con.txt"), "_con.txt");
        assert_eq!(sanitize_attachment_filename("NUL.pdf"), "_NUL.pdf");
        assert_eq!(sanitize_attachment_filename("COM1.tar.gz"), "_COM1.tar.gz");
        assert_eq!(sanitize_attachment_filename("LPT9"), "_LPT9");

        let long_cn = format!("{}.html", "测".repeat(200));
        let sanitized_long = sanitize_attachment_filename(&long_cn);
        assert!(sanitized_long.ends_with(".html"));
        assert!(sanitized_long.chars().count() <= MAX_ATTACHMENT_FILENAME_CHARS);

        let dir = std::env::temp_dir().join(format!(
            "catlink-unique-save-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let p0 = resolve_unique_save_path(&dir, "report.pdf");
        assert_eq!(p0, dir.join("report.pdf"));
        fs::write(&p0, b"v0").unwrap();

        let p1 = resolve_unique_save_path(&dir, "report.pdf");
        assert_eq!(p1, dir.join("report (1).pdf"));
        fs::write(&p1, b"v1").unwrap();

        let p2 = resolve_unique_save_path(&dir, "report.pdf");
        assert_eq!(p2, dir.join("report (2).pdf"));

        let no_ext0 = resolve_unique_save_path(&dir, "README");
        fs::write(&no_ext0, b"r0").unwrap();
        let no_ext1 = resolve_unique_save_path(&dir, "README");
        assert_eq!(no_ext1, dir.join("README (1)"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_cache_pruning_evicts_oldest_files_first() {
        let dir = std::env::temp_dir().join(format!(
            "catlink-preview-prune-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let old_dir = dir.join("aaaa1111bbbb2222");
        let mid_dir = dir.join("cccc3333dddd4444");
        let new_dir = dir.join("eeee5555ffff6666");
        fs::create_dir_all(&old_dir).unwrap();
        fs::create_dir_all(&mid_dir).unwrap();
        fs::create_dir_all(&new_dir).unwrap();

        let now = std::time::SystemTime::now();
        let write_with_age = |path: &Path, secs_ago: u64| {
            let mut f = fs::File::create(path).unwrap();
            f.write_all(&[7u8; 1024]).unwrap();
            f.flush().unwrap();
            let target_time = now
                .checked_sub(Duration::from_secs(secs_ago))
                .unwrap_or(std::time::UNIX_EPOCH);
            f.set_modified(target_time).unwrap();
        };

        let old_file = old_dir.join("old.pdf");
        let mid_file = mid_dir.join("mid.docx");
        let new_file = new_dir.join("new.html");
        write_with_age(&old_file, 300);
        write_with_age(&mid_file, 200);
        write_with_age(&new_file, 100);

        let inflight_tmp = new_dir.join(".cltmp.999.1.tmp");
        write_with_age(&inflight_tmp, 999);

        prune_preview_cache_dir(&dir, 1500, Some(&new_file));

        assert!(!old_file.exists());
        assert!(!mid_file.exists());
        assert!(!old_dir.exists());
        assert!(!mid_dir.exists());
        assert!(new_file.exists());
        assert!(inflight_tmp.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_update_curl_args_enable_low_speed_breaker_only_before_last_channel() {
        let target = Path::new("CatLink.exe.new.123");
        let url = "https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/catlink-desktop.exe";

        let limit_str = DESKTOP_UPDATE_LOW_SPEED_LIMIT_BPS.to_string();
        let time_str = DESKTOP_UPDATE_LOW_SPEED_TIME_SECS.to_string();
        let non_last: Vec<String> = build_desktop_update_curl_args(url, target, false)
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(non_last.iter().any(|a| a == "--speed-limit"));
        assert!(non_last.iter().any(|a| a == &limit_str));
        assert!(non_last.iter().any(|a| a == "--speed-time"));
        assert!(non_last.iter().any(|a| a == &time_str));
        assert!(non_last.iter().any(|a| a == "=https"));

        let last_fallback: Vec<String> = build_desktop_update_curl_args(url, target, true)
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(!last_fallback.iter().any(|a| a == "--speed-limit"));
        assert!(!last_fallback.iter().any(|a| a == "--speed-time"));
    }

    #[test]
    fn desktop_channel_probe_ranking_and_labels_work() {
        assert_eq!(
            describe_desktop_update_channel("https://cdn.gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.exe"),
            "优选加速通道 · CDN"
        );
        assert_eq!(
            describe_desktop_update_channel("https://edgeone.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.exe"),
            "优选加速通道 · EdgeOne"
        );
        assert_eq!(
            describe_desktop_update_channel("https://hk.gh-proxy.com/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.exe"),
            "优选加速通道 · 香港"
        );
        assert_eq!(
            describe_desktop_update_channel("https://gh-proxy.org/https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.exe"),
            "优选加速通道"
        );
        assert_eq!(
            describe_desktop_update_channel("https://github.com/JuryBu/CatLink/releases/download/v0.4.1/a.exe"),
            "GitHub 官方直连"
        );

        let ranked = rank_desktop_channel_probes(vec![
            DesktopChannelProbe {
                url: "https://hk.gh-proxy.com/a.exe".to_string(),
                original_index: 0,
                reachable: true,
                bytes_read: 65_536,
                elapsed_ms: 340,
                throughput_bps: 192_000,
            },
            DesktopChannelProbe {
                url: "https://broken.example/a.exe".to_string(),
                original_index: 1,
                reachable: false,
                bytes_read: 0,
                elapsed_ms: 4000,
                throughput_bps: 0,
            },
            DesktopChannelProbe {
                url: "https://cdn.gh-proxy.org/a.exe".to_string(),
                original_index: 2,
                reachable: true,
                bytes_read: 65_536,
                elapsed_ms: 82,
                throughput_bps: 800_000,
            },
            DesktopChannelProbe {
                url: "https://github.com/a.exe".to_string(),
                original_index: 3,
                reachable: false,
                bytes_read: 0,
                elapsed_ms: 4000,
                throughput_bps: 0,
            },
        ]);
        assert_eq!(
            ranked,
            vec![
                "https://cdn.gh-proxy.org/a.exe".to_string(),
                "https://hk.gh-proxy.com/a.exe".to_string(),
                "https://broken.example/a.exe".to_string(),
                "https://github.com/a.exe".to_string(),
            ]
        );

        let ranked_with_unprobed = rank_desktop_channel_probes_with_unprobed(
            vec![
                DesktopChannelProbe {
                    url: "https://broken.example/a.exe".to_string(),
                    original_index: 0,
                    reachable: false,
                    bytes_read: 0,
                    elapsed_ms: 4000,
                    throughput_bps: 0,
                },
                DesktopChannelProbe {
                    url: "https://cdn.gh-proxy.org/a.exe".to_string(),
                    original_index: 1,
                    reachable: true,
                    bytes_read: 65_536,
                    elapsed_ms: 90,
                    throughput_bps: 720_000,
                },
            ],
            &[
                "https://unprobed.example/a.exe".to_string(),
                "https://github.com/a.exe".to_string(),
            ],
        );
        assert_eq!(
            ranked_with_unprobed,
            vec![
                "https://cdn.gh-proxy.org/a.exe".to_string(),
                "https://unprobed.example/a.exe".to_string(),
                "https://github.com/a.exe".to_string(),
                "https://broken.example/a.exe".to_string(),
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_updater_creation_flags_avoids_detached_process_and_runs_ps_script() {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;

        const DETACHED_PROCESS: u32 = 0x0000_0008;
        assert_eq!(WINDOWS_UPDATER_CREATION_FLAGS, 0x0800_0200);
        assert_eq!(WINDOWS_UPDATER_CREATION_FLAGS & DETACHED_PROCESS, 0);

        let marker = std::env::temp_dir().join(format!(
            "catlink_updater_flag_test_{}.txt",
            std::process::id()
        ));
        let _ = fs::remove_file(&marker);
        let esc = marker.to_string_lossy().replace('\'', "''");
        let script = format!(
            "[System.IO.File]::WriteAllText('{esc}', 'ok', [System.Text.UTF8Encoding]::new($false))"
        );
        let encoded = encode_powershell_utf16le_base64(&script);
        let status = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(WINDOWS_UPDATER_CREATION_FLAGS)
            .status()
            .expect("spawn powershell updater helper");
        assert!(status.success(), "powershell exited with {status:?}");
        let body = fs::read_to_string(&marker).expect("script must execute and write marker file");
        let _ = fs::remove_file(&marker);
        assert_eq!(body, "ok");
    }

    #[test]
    fn feedback_zip_base64_validation_accepts_valid_zip_and_rejects_bad_headers() {
        let mut fake_zip = vec![0x50, 0x4b, 0x03, 0x04];
        fake_zip.extend_from_slice(&[0u8; 24]);
        let valid_b64 = base64::engine::general_purpose::STANDARD.encode(&fake_zip);
        let decoded = decode_and_validate_feedback_zip_base64(&valid_b64).expect("valid zip header");
        assert_eq!(decoded.len(), 28);

        let bad_b64 = base64::engine::general_purpose::STANDARD.encode(b"not a zip archive at all!!");
        assert!(decode_and_validate_feedback_zip_base64(&bad_b64).is_err());
        assert!(decode_and_validate_feedback_zip_base64("").is_err());
    }

    #[test]
    fn user_config_atomic_write_creates_backup_and_recovers_from_corrupt_primary() {
        let dir = std::env::temp_dir().join(format!(
            "catlink_cfg_atomic_test_{}_{}",
            std::process::id(),
            CONFIG_SAVE_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        let primary = dir.join("catlink-ui-config.json");

        // Reject invalid non-object JSON
        assert!(write_user_config_atomic(&primary, "not-json").is_err());
        assert!(write_user_config_atomic(&primary, "[1,2,3]").is_err());

        // First write succeeds
        let v1 = r#"{"connection":{"endpoints":[]},"personalization":{"theme_mode":"light"}}"#;
        write_user_config_atomic(&primary, v1).expect("write v1");
        assert_eq!(read_user_config_with_backup(&primary).unwrap().as_deref(), Some(v1));

        // Second write creates .bak holding v1
        let v2 = r#"{"connection":{"endpoints":[]},"personalization":{"theme_mode":"dark"}}"#;
        write_user_config_atomic(&primary, v2).expect("write v2");
        assert_eq!(read_user_config_with_backup(&primary).unwrap().as_deref(), Some(v2));
        let bak = config_backup_path(&primary);
        assert!(bak.exists(), ".bak file must exist after overwrite");
        assert_eq!(fs::read_to_string(&bak).unwrap(), v1);

        // Corrupt primary -> read automatically recovers from .bak and self-heals primary
        fs::write(&primary, b"{truncated").expect("corrupt primary");
        assert_eq!(read_user_config_with_backup(&primary).unwrap().as_deref(), Some(v1));
        assert_eq!(fs::read_to_string(&primary).unwrap(), v1);

        // Non-object primary with no valid backup must return Ok(None) so UI falls back cleanly
        let _ = fs::remove_file(&bak);
        fs::write(&primary, b"[1,2,3]").expect("write non-object primary");
        assert_eq!(read_user_config_with_backup(&primary).unwrap(), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gateway_download_http_error_distinguishes_v3113_origin_codes_before_generic_status() {
        let modified = r#"{"ok":false,"error":"conflict","error_code":"ORIGIN_FILE_MODIFIED","source_machine":"development"}"#;
        let missing = r#"{"ok":false,"error_code":"ORIGIN_FILE_MISSING","source_machine":"training"}"#;
        let forbidden = r#"{"ok":false,"error":"forbidden","error_code":"ORIGIN_FILE_FORBIDDEN","source_machine":"development"}"#;
        let generic_403 = r#"{"ok":false,"error_code":"FORBIDDEN"}"#;

        assert_eq!(
            format_gateway_download_http_error(409, modified),
            "开发机 上的原文件已被修改，为保障安全已拒绝重新拉取"
        );
        assert_eq!(
            format_gateway_download_http_error(404, missing),
            "训练机 上的原始文件已被删除或移动，无法重新下载"
        );
        assert_eq!(
            format_gateway_download_http_error(403, forbidden),
            "开发机 上的原文件受安全策略保护，无法重新拉取"
        );
        assert_eq!(
            format_gateway_download_http_error(403, generic_403),
            "访问权限不足或连接凭证已变化，请检查连接后重试"
        );
        assert_eq!(
            format_gateway_download_http_error(410, r#"{"error_code":"ORIGINAL_EVICTED"}"#),
            "该文件的电脑端原件已自动滚动清理"
        );
        assert_eq!(
            format_gateway_download_http_error(404, r#"{"error_code":"FILE_NOT_FOUND"}"#),
            "文件已不存在或已被清理"
        );
    }
}
