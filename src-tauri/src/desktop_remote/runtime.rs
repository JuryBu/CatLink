use super::{DesktopRemoteEvent, emit_desktop_remote_event};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Runtime};
use tokio::sync::watch;

pub const MOONLIGHT_VERSION: &str = "6.2.0";
pub const MOONLIGHT_ZIP_URL: &str =
    "https://github.com/moonlight-stream/moonlight-qt/releases/download/v6.2.0/MoonlightPortable-x64-6.2.0.zip";
pub const MOONLIGHT_ZIP_BYTES: u64 = 37_242_232;
pub const MOONLIGHT_ZIP_SHA256: &str =
    "6f91d268b41ed5ca8066d9d7578dc403b8db190991ff48f00b1700465f8f7ebf";

const VERIFIED_MARKER_FILE: &str = ".catlink-verified";
const PORTABLE_MARKER_FILE: &str = "portable.dat";
const MOONLIGHT_EXE_NAME: &str = "Moonlight.exe";
const DEFAULT_MIRROR_GHFAST: &str = "https://ghfast.top/";
const DEFAULT_MIRROR_GHPROXY: &str = "https://gh-proxy.com/";
const MAX_ZIP_DOWNLOAD_BYTES_STR: &str = "52428800"; // 50 MiB hard cap
const RUNTIME_LOW_SPEED_LIMIT_BPS: &str = "10240"; // 10 KiB/s low-speed breaker
const RUNTIME_LOW_SPEED_TIME_SECS: &str = "10";
const RENAME_RETRY_DELAYS_MS: [u64; 5] = [150, 300, 500, 800, 1200];
const MAX_ZIP_ENTRIES: usize = 4_096;
const MAX_EXTRACTED_TOTAL_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB anti-zip-bomb cap

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct ResolvedRuntimePaths {
    pub install_dir: PathBuf,
    pub exe_path: PathBuf,
    pub installed: bool,
}

fn runtime_subdir_name() -> String {
    format!("moonlight-{MOONLIGHT_VERSION}")
}

fn verified_marker_content() -> String {
    format!("version={MOONLIGHT_VERSION}\nsha256={MOONLIGHT_ZIP_SHA256}\n")
}

fn is_dir_writable(target: &Path) -> bool {
    let probe_parent = if target.is_dir() {
        target.to_path_buf()
    } else {
        let mut cur = target.parent();
        let mut existing = None;
        while let Some(p) = cur {
            if p.is_dir() {
                existing = Some(p.to_path_buf());
                break;
            }
            cur = p.parent();
        }
        match existing {
            Some(p) => p,
            None => return false,
        }
    };

    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe = probe_parent.join(format!(
        ".catlink-write-probe.{}.{seq}",
        std::process::id()
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(mut f) => {
            let write_ok = f.write_all(b"ok").is_ok();
            drop(f);
            let _ = fs::remove_file(&probe);
            write_ok
        }
        Err(_) => false,
    }
}

fn fallback_install_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(local_app_data)
                .join("CatLink-Portable")
                .join("runtime")
                .join(runtime_subdir_name());
        }
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Local")
                .join("CatLink-Portable")
                .join("runtime")
                .join(runtime_subdir_name());
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("CatLink-Portable")
                .join("runtime")
                .join(runtime_subdir_name());
        }
    }

    std::env::temp_dir()
        .join("CatLink-Portable")
        .join("runtime")
        .join(runtime_subdir_name())
}

/// Resolves the Moonlight Portable installation directory:
/// 1. Prefer `<current_exe_dir>/runtime/moonlight-6.2.0` when writable.
/// 2. Fall back to `%LOCALAPPDATA%/CatLink-Portable/runtime/moonlight-6.2.0`.
pub fn resolve_install_dir() -> PathBuf {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let sibling_candidate = exe_dir.join("runtime").join(runtime_subdir_name());
            if is_dir_writable(&sibling_candidate) {
                return sibling_candidate;
            }
        }
    }
    fallback_install_dir()
}

pub fn is_runtime_installed(install_dir: &Path) -> bool {
    let exe = install_dir.join(MOONLIGHT_EXE_NAME);
    let portable = install_dir.join(PORTABLE_MARKER_FILE);
    let verified = install_dir.join(VERIFIED_MARKER_FILE);
    if !exe.is_file() || !portable.is_file() || !verified.is_file() {
        return false;
    }
    match fs::read_to_string(&verified) {
        Ok(text) => {
            text.contains(MOONLIGHT_VERSION)
                && text
                    .to_ascii_lowercase()
                    .contains(&MOONLIGHT_ZIP_SHA256.to_ascii_lowercase())
        }
        Err(_) => false,
    }
}

pub fn inspect_runtime() -> ResolvedRuntimePaths {
    let install_dir = resolve_install_dir();
    let exe_path = install_dir.join(MOONLIGHT_EXE_NAME);
    let installed = is_runtime_installed(&install_dir);
    ResolvedRuntimePaths {
        install_dir,
        exe_path,
        installed,
    }
}

fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || o[0] == 0
        || (o[0] == 100 && (64..=127).contains(&o[1]))
}

fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_non_public_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    let is_ula = (seg0 & 0xfe00) == 0xfc00;
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || is_ula || is_link_local
}

fn is_valid_public_mirror_domain(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return false;
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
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

pub fn normalize_https_mirror_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '\\' | '?' | '#' | '@')
    }) {
        return None;
    }
    let after_scheme = trimmed.strip_prefix("https://")?;
    let (authority, rest_path) = match after_scheme.split_once('/') {
        Some((auth, path)) => (auth, path),
        None => (after_scheme, ""),
    };
    if authority.is_empty() {
        return None;
    }
    if rest_path.split('/').any(|seg| seg == "..") {
        return None;
    }

    let (host, is_bracketed_ipv6) = if authority.starts_with('[') {
        let close_idx = authority.find(']')?;
        let inner = &authority[1..close_idx];
        let rest = &authority[close_idx + 1..];
        if !rest.is_empty() {
            let port_str = rest.strip_prefix(':')?;
            let port: u16 = port_str.parse().ok()?;
            if port == 0 {
                return None;
            }
        }
        (inner, true)
    } else {
        if authority.contains('[') || authority.contains(']') {
            return None;
        }
        match authority.rsplit_once(':') {
            Some((h, port_str)) => {
                if h.contains(':') {
                    return None;
                }
                let port: u16 = port_str.parse().ok()?;
                if port == 0 {
                    return None;
                }
                (h, false)
            }
            None => (authority, false),
        }
    };

    let host_lower = host.to_ascii_lowercase();
    if is_bracketed_ipv6 {
        let ipv6: Ipv6Addr = host_lower.parse().ok()?;
        if is_non_public_ipv6(ipv6) {
            return None;
        }
    } else if let Ok(ipv4) = host_lower.parse::<Ipv4Addr>() {
        if is_non_public_ipv4(ipv4) {
            return None;
        }
    } else if !is_valid_public_mirror_domain(&host_lower) {
        return None;
    }

    if trimmed.ends_with('/') {
        Some(trimmed.to_string())
    } else {
        Some(format!("{trimmed}/"))
    }
}

pub fn build_mirror_candidates(mirror_prefix: Option<&str>) -> Vec<String> {
    let mut out = Vec::with_capacity(4);
    let mut push_unique = |url: String| {
        if !out
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(&url))
        {
            out.push(url);
        }
    };

    if let Some(prefix) = mirror_prefix.and_then(normalize_https_mirror_prefix) {
        push_unique(format!("{prefix}{MOONLIGHT_ZIP_URL}"));
    }
    push_unique(format!("{DEFAULT_MIRROR_GHFAST}{MOONLIGHT_ZIP_URL}"));
    push_unique(format!("{DEFAULT_MIRROR_GHPROXY}{MOONLIGHT_ZIP_URL}"));
    push_unique(MOONLIGHT_ZIP_URL.to_string());
    out
}

fn describe_mirror_label(url: &str) -> &'static str {
    if url.starts_with(DEFAULT_MIRROR_GHFAST) {
        "ghfast 镜像"
    } else if url.starts_with(DEFAULT_MIRROR_GHPROXY) {
        "gh-proxy 镜像"
    } else if url.eq_ignore_ascii_case(MOONLIGHT_ZIP_URL) {
        "GitHub 直连"
    } else {
        "自定义镜像"
    }
}

pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub fn verify_zip_size_and_sha256(
    path: &Path,
    expected_bytes: u64,
    expected_sha256_hex: &str,
) -> Result<(), String> {
    let expected_digest = hex::decode(expected_sha256_hex.trim())
        .map_err(|_| "内置 Moonlight SHA-256 校验码格式无效".to_string())?;
    if expected_digest.len() != 32 {
        return Err("内置 Moonlight SHA-256 长度无效".to_string());
    }

    let meta = fs::metadata(path).map_err(|e| format!("无法读取已下载压缩包元数据：{e}"))?;
    if meta.len() != expected_bytes {
        return Err(format!(
            "压缩包大小不匹配：期望 {expected_bytes} 字节，实际 {} 字节",
            meta.len()
        ));
    }

    let mut file = fs::File::open(path).map_err(|e| format!("无法打开已下载压缩包：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    let mut total_read: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("流式校验读取压缩包失败：{e}"))?;
        if n == 0 {
            break;
        }
        total_read = total_read.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }

    if total_read != expected_bytes {
        return Err(format!(
            "压缩包流式读取字节数不匹配：期望 {expected_bytes}，实际 {total_read}"
        ));
    }

    let actual_digest = hasher.finalize();
    if !constant_time_eq_bytes(actual_digest.as_slice(), &expected_digest) {
        return Err("Moonlight 压缩包 SHA-256 常量时间校验不匹配".to_string());
    }
    Ok(())
}

/// Validates a single ZIP entry path against ZipSlip / traversal / absolute / drive-prefixed paths.
pub fn validate_zip_entry_rel_path(
    raw_name: &str,
    enclosed: Option<&Path>,
) -> Result<PathBuf, String> {
    if raw_name.is_empty() || raw_name.contains('\0') {
        return Err(format!("压缩包包含空路径或 NUL 非法路径：{raw_name:?}"));
    }
    if raw_name.starts_with('/') || raw_name.starts_with('\\') {
        return Err(format!("拦截 ZipSlip 绝对路径条目：{raw_name}"));
    }
    if raw_name.contains(':') {
        return Err(format!("拦截含盘符或非法冒号的压缩包路径：{raw_name}"));
    }
    for segment in raw_name.split(['/', '\\']) {
        if segment == ".." {
            return Err(format!("拦截 ZipSlip 父目录穿越条目：{raw_name}"));
        }
    }

    let rel = enclosed.ok_or_else(|| format!("拦截 ZipSlip 非法条目路径：{raw_name}"))?;
    if rel.is_absolute() {
        return Err(format!("拦截 ZipSlip 绝对路径条目：{raw_name}"));
    }
    let mut clean = PathBuf::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("拦截 ZipSlip 危险路径组件：{raw_name}"));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(format!("压缩包条目路径为空：{raw_name}"));
    }
    Ok(clean)
}

fn find_moonlight_root_in_dir(staging_dir: &Path) -> Option<PathBuf> {
    if staging_dir.join(MOONLIGHT_EXE_NAME).is_file() {
        return Some(staging_dir.to_path_buf());
    }
    let entries: Vec<PathBuf> = fs::read_dir(staging_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .collect();
    if entries.len() == 1 && entries[0].is_dir() && entries[0].join(MOONLIGHT_EXE_NAME).is_file() {
        return Some(entries[0].clone());
    }
    None
}

pub fn extract_zip_safely(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("无法打开压缩包进行解压：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("无法解析 Moonlight ZIP 压缩包：{e}"))?;

    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "压缩包条目数（{}）超出安全上限 {MAX_ZIP_ENTRIES}",
            archive.len()
        ));
    }

    fs::create_dir_all(dest_dir).map_err(|e| format!("无法创建解压目标目录：{e}"))?;

    let mut total_extracted: u64 = 0;
    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("读取压缩包第 {idx} 个条目失败：{e}"))?;

        if entry.is_symlink() {
            return Err(format!(
                "安全策略拒绝解压压缩包内的符号链接条目：{}",
                entry.name()
            ));
        }

        let raw_name = entry.name().to_string();
        let enclosed_opt = entry.enclosed_name();
        let rel_path = validate_zip_entry_rel_path(&raw_name, enclosed_opt.as_deref())?;
        let out_path = dest_dir.join(&rel_path);

        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("创建解压目录 {} 失败：{e}", rel_path.display()))?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建解压父目录失败：{e}"))?;
        }

        let remaining = MAX_EXTRACTED_TOTAL_BYTES.saturating_sub(total_extracted);
        let mut out_file = fs::File::create(&out_path)
            .map_err(|e| format!("创建解压文件 {} 失败：{e}", rel_path.display()))?;
        let mut limited = (&mut entry).take(remaining.saturating_add(1));
        let written = io::copy(&mut limited, &mut out_file)
            .map_err(|e| format!("写入解压文件 {} 失败：{e}", rel_path.display()))?;
        total_extracted = total_extracted.saturating_add(written);
        if total_extracted > MAX_EXTRACTED_TOTAL_BYTES {
            return Err("压缩包解压总大小超过 256 MiB 安全上限，已中止".to_string());
        }
    }
    Ok(())
}

struct TempPathGuard {
    path: PathBuf,
    is_dir: bool,
    armed: bool,
}

impl TempPathGuard {
    fn file(path: PathBuf) -> Self {
        Self {
            path,
            is_dir: false,
            armed: true,
        }
    }

    fn dir(path: PathBuf) -> Self {
        Self {
            path,
            is_dir: true,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if self.is_dir {
            let _ = fs::remove_dir_all(&self.path);
        } else {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn is_retryable_rename_err(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied || matches!(err.raw_os_error(), Some(5) | Some(32))
}

fn rename_dir_with_defender_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut last_err = match fs::rename(from, to) {
        Ok(()) => return Ok(()),
        Err(e) if !is_retryable_rename_err(&e) => return Err(e),
        Err(e) => e,
    };
    for delay_ms in RENAME_RETRY_DELAYS_MS {
        std::thread::sleep(Duration::from_millis(delay_ms));
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if !is_retryable_rename_err(&e) => return Err(e),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn is_cancelled(cancel_rx: &Option<watch::Receiver<bool>>) -> bool {
    cancel_rx.as_ref().is_some_and(|rx| *rx.borrow())
}

async fn wait_cancelled(cancel_rx: &mut Option<watch::Receiver<bool>>) {
    match cancel_rx {
        Some(rx) => loop {
            if *rx.borrow_and_update() {
                return;
            }
            if rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        },
        None => std::future::pending::<()>().await,
    }
}

pub(crate) fn build_runtime_curl_args(url: &str, tmp_zip: &Path) -> Vec<OsString> {
    vec![
        OsString::from("-fSL"),
        OsString::from("--connect-timeout"),
        OsString::from("15"),
        OsString::from("--max-time"),
        OsString::from("180"),
        OsString::from("--speed-limit"),
        OsString::from(RUNTIME_LOW_SPEED_LIMIT_BPS),
        OsString::from("--speed-time"),
        OsString::from(RUNTIME_LOW_SPEED_TIME_SECS),
        OsString::from("--proto"),
        OsString::from("=https"),
        OsString::from("--proto-redir"),
        OsString::from("=https"),
        OsString::from("--max-filesize"),
        OsString::from(MAX_ZIP_DOWNLOAD_BYTES_STR),
        OsString::from("-o"),
        tmp_zip.as_os_str().to_os_string(),
        OsString::from("--"),
        OsString::from(url),
    ]
}

struct PollerCancelGuard {
    done: Arc<AtomicBool>,
    abort_handle: tokio::task::AbortHandle,
}

impl Drop for PollerCancelGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::SeqCst);
        self.abort_handle.abort();
    }
}

enum DownloadCandidateError {
    Failed(String),
    Cancelled,
}

async fn download_candidate_via_curl<R: Runtime>(
    app: &AppHandle<R>,
    url: &str,
    tmp_zip: &Path,
    channel_idx: usize,
    channel_total: usize,
    mut cancel_rx: Option<watch::Receiver<bool>>,
) -> Result<(), DownloadCandidateError> {
    if is_cancelled(&cancel_rx) {
        return Err(DownloadCandidateError::Cancelled);
    }

    let _ = fs::remove_file(tmp_zip);
    let label = describe_mirror_label(url);

    emit_desktop_remote_event(
        app,
        DesktopRemoteEvent {
            phase: "downloading".to_string(),
            percent: Some(1),
            message: Some(format!(
                "正在通过{label} ({channel_idx}/{channel_total}) 下载 Moonlight {MOONLIGHT_VERSION} 便携引擎..."
            )),
            device_id: None,
            session_id: None,
            transport: None,
            exit_code: None,
        },
    );

    let done_flag = Arc::new(AtomicBool::new(false));
    let poller_done = Arc::clone(&done_flag);
    let poller_app = app.clone();
    let poller_path = tmp_zip.to_path_buf();
    let poller_task = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(250));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !poller_done.load(Ordering::SeqCst) {
            ticker.tick().await;
            if poller_done.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(meta) = fs::metadata(&poller_path) {
                let dl = meta.len();
                let pct = ((dl.saturating_mul(85)) / MOONLIGHT_ZIP_BYTES).min(85) as u8;
                let mb_done = (dl as f64) / (1024.0 * 1024.0);
                let mb_total = (MOONLIGHT_ZIP_BYTES as f64) / (1024.0 * 1024.0);
                emit_desktop_remote_event(
                    &poller_app,
                    DesktopRemoteEvent {
                        phase: "downloading".to_string(),
                        percent: Some(pct.max(1)),
                        message: Some(format!(
                            "正在通过{label}下载 Moonlight 便携引擎 ({mb_done:.1} / {mb_total:.1} MiB)..."
                        )),
                        device_id: None,
                        session_id: None,
                        transport: None,
                        exit_code: None,
                    },
                );
            }
        }
    });
    let _cancel_guard = PollerCancelGuard {
        done: Arc::clone(&done_flag),
        abort_handle: poller_task.abort_handle(),
    };

    #[cfg(windows)]
    let curl_bin = "curl.exe";
    #[cfg(not(windows))]
    let curl_bin = "curl";

    let curl_args = build_runtime_curl_args(url, tmp_zip);
    let mut cmd = tokio::process::Command::new(curl_bin);
    cmd.args(&curl_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| DownloadCandidateError::Failed(format!("启动系统下载组件 ({curl_bin}) 失败：{e}")))?;

    let output = tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_rx) => {
            drop(_cancel_guard);
            let _ = fs::remove_file(tmp_zip);
            return Err(DownloadCandidateError::Cancelled);
        }
        res = child.wait_with_output() => {
            res.map_err(|e| DownloadCandidateError::Failed(format!("等待系统下载组件 ({curl_bin}) 异常：{e}")))?
        }
    };

    drop(_cancel_guard);

    if !output.status.success() {
        let _ = fs::remove_file(tmp_zip);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(DownloadCandidateError::Failed(if stderr.is_empty() {
            format!("{label}下载失败（退出码 {:?}）", output.status.code())
        } else {
            format!("{label}下载失败：{stderr}")
        }));
    }
    Ok(())
}

/// Ensures Moonlight Portable 6.2.0 is downloaded, SHA-256 verified, and safely extracted.
/// Serialized by `ensure_lock` so concurrent requests never trigger duplicate downloads.
pub async fn ensure_runtime<R: Runtime>(
    app: &AppHandle<R>,
    ensure_lock: &tokio::sync::Mutex<()>,
    mirror_prefix: Option<&str>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
) -> Result<ResolvedRuntimePaths, String> {
    if is_cancelled(&cancel_rx) {
        return Err("远控引擎准备已取消".to_string());
    }

    let _guard = tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err("远控引擎准备已取消".to_string());
        }
        g = ensure_lock.lock() => g,
    };

    if is_cancelled(&cancel_rx) {
        return Err("远控引擎准备已取消".to_string());
    }

    let initial = inspect_runtime();
    if initial.installed {
        return Ok(initial);
    }

    let install_dir = initial.install_dir;
    let runtime_root = install_dir
        .parent()
        .ok_or_else(|| "无法确定 Moonlight 运行时父目录".to_string())?
        .to_path_buf();
    fs::create_dir_all(&runtime_root).map_err(|e| format!("无法创建运行时目录：{e}"))?;

    let candidates = build_mirror_candidates(mirror_prefix);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_zip = runtime_root.join(format!(
        ".moonlight-{MOONLIGHT_VERSION}.{}.{seq}.zip.tmp",
        std::process::id()
    ));
    let _tmp_zip_guard = TempPathGuard::file(tmp_zip.clone());

    let mut last_err = String::from("所有候选镜像均下载失败");
    let mut verified_ok = false;

    for (idx, url) in candidates.iter().enumerate() {
        if is_cancelled(&cancel_rx) {
            return Err("远控引擎下载已取消".to_string());
        }

        match download_candidate_via_curl(
            app,
            url,
            &tmp_zip,
            idx + 1,
            candidates.len(),
            cancel_rx.clone(),
        )
        .await
        {
            Ok(()) => {}
            Err(DownloadCandidateError::Cancelled) => {
                return Err("远控引擎下载已取消".to_string());
            }
            Err(DownloadCandidateError::Failed(err)) => {
                last_err = err;
                continue;
            }
        }

        if is_cancelled(&cancel_rx) {
            return Err("远控引擎下载已取消".to_string());
        }

        emit_desktop_remote_event(
            app,
            DesktopRemoteEvent {
                phase: "verifying".to_string(),
                percent: Some(88),
                message: Some("下载完成，正在流式校验文件大小与 SHA-256 安全指纹...".to_string()),
                device_id: None,
                session_id: None,
                transport: None,
                exit_code: None,
            },
        );

        let verify_path = tmp_zip.clone();
        let verify_res = tokio::task::spawn_blocking(move || {
            verify_zip_size_and_sha256(&verify_path, MOONLIGHT_ZIP_BYTES, MOONLIGHT_ZIP_SHA256)
        })
        .await
        .map_err(|e| format!("校验线程异常：{e}"))?;

        match verify_res {
            Ok(()) => {
                verified_ok = true;
                break;
            }
            Err(err) => {
                let _ = fs::remove_file(&tmp_zip);
                last_err = err;
                continue;
            }
        }
    }

    if !verified_ok {
        emit_desktop_remote_event(
            app,
            DesktopRemoteEvent {
                phase: "error".to_string(),
                percent: Some(0),
                message: Some(format!("Moonlight 便携引擎下载校验失败：{last_err}")),
                device_id: None,
                session_id: None,
                transport: None,
                exit_code: None,
            },
        );
        return Err(last_err);
    }

    if is_cancelled(&cancel_rx) {
        return Err("远控引擎安装已取消".to_string());
    }

    emit_desktop_remote_event(
        app,
        DesktopRemoteEvent {
            phase: "extracting".to_string(),
            percent: Some(93),
            message: Some("校验通过，正在安全解压 Moonlight 便携运行时...".to_string()),
            device_id: None,
            session_id: None,
            transport: None,
            exit_code: None,
        },
    );

    let staging_dir = runtime_root.join(format!(
        ".moonlight-{MOONLIGHT_VERSION}.staging.{}.{seq}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&staging_dir);
    let mut staging_guard = TempPathGuard::dir(staging_dir.clone());

    let extract_zip_path = tmp_zip.clone();
    let extract_staging = staging_dir.clone();
    let extract_install = install_dir.clone();
    let install_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut inner_staging_guard = TempPathGuard::dir(extract_staging.clone());
        extract_zip_safely(&extract_zip_path, &extract_staging)?;

        let payload_root = find_moonlight_root_in_dir(&extract_staging)
            .ok_or_else(|| "解压后的目录中未找到 Moonlight.exe".to_string())?;

        let portable_path = payload_root.join(PORTABLE_MARKER_FILE);
        if !portable_path.is_file() {
            fs::File::create(&portable_path)
                .map_err(|e| format!("创建 portable.dat 便携模式标记失败：{e}"))?;
        }

        let marker_path = payload_root.join(VERIFIED_MARKER_FILE);
        fs::write(&marker_path, verified_marker_content().as_bytes())
            .map_err(|e| format!("写入校验标记失败：{e}"))?;

        if extract_install.exists() {
            fs::remove_dir_all(&extract_install)
                .map_err(|e| format!("清理旧版不完整运行时目录失败：{e}"))?;
        }
        rename_dir_with_defender_retry(&payload_root, &extract_install)
            .map_err(|e| format!("提交 Moonlight 运行时目录失败：{e}"))?;

        if payload_root == extract_staging {
            inner_staging_guard.disarm();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("解压线程异常：{e}"))?;

    if let Err(err) = install_res {
        emit_desktop_remote_event(
            app,
            DesktopRemoteEvent {
                phase: "error".to_string(),
                percent: Some(0),
                message: Some(format!("Moonlight 解压安装失败：{err}")),
                device_id: None,
                session_id: None,
                transport: None,
                exit_code: None,
            },
        );
        return Err(err);
    }

    staging_guard.disarm();
    if staging_dir.exists() {
        let _ = fs::remove_dir_all(&staging_dir);
    }

    let exe_path = install_dir.join(MOONLIGHT_EXE_NAME);
    let installed = is_runtime_installed(&install_dir);
    if !installed {
        return Err("Moonlight 运行时安装校验未通过，请重试".to_string());
    }

    emit_desktop_remote_event(
        app,
        DesktopRemoteEvent {
            phase: "extracting".to_string(),
            percent: Some(100),
            message: Some(format!("Moonlight {MOONLIGHT_VERSION} 便携引擎已就绪")),
            device_id: None,
            session_id: None,
            transport: None,
            exit_code: None,
        },
    );

    Ok(ResolvedRuntimePaths {
        install_dir,
        exe_path,
        installed: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    #[test]
    fn mirror_candidates_order_dedup_and_validation() {
        let list = build_mirror_candidates(Some("https://mirror.example.org"));
        assert_eq!(
            list,
            vec![
                format!("https://mirror.example.org/{MOONLIGHT_ZIP_URL}"),
                format!("https://ghfast.top/{MOONLIGHT_ZIP_URL}"),
                format!("https://gh-proxy.com/{MOONLIGHT_ZIP_URL}"),
                MOONLIGHT_ZIP_URL.to_string(),
            ]
        );

        // Duplicate of built-in ghfast should not be repeated
        let dedup = build_mirror_candidates(Some("https://ghfast.top/"));
        assert_eq!(dedup.len(), 3);
        assert_eq!(dedup[0], format!("https://ghfast.top/{MOONLIGHT_ZIP_URL}"));

        // Insecure http:// or malformed prefix is ignored safely
        let ignored = build_mirror_candidates(Some("http://insecure.example.com/"));
        assert_eq!(ignored.len(), 3);
        assert_eq!(ignored[0], format!("https://ghfast.top/{MOONLIGHT_ZIP_URL}"));
        assert!(normalize_https_mirror_prefix("https://bad host.example/").is_none());
        assert!(normalize_https_mirror_prefix("https://user@evil.example/").is_none());
        assert!(normalize_https_mirror_prefix("https://localhost/").is_none());

        // Reject query strings, fragments, embedded '@', path traversal, and private/loopback IPs
        assert!(normalize_https_mirror_prefix("https://mirror.example.org/?foo=1").is_none());
        assert!(normalize_https_mirror_prefix("https://mirror.example.org/#frag").is_none());
        assert!(normalize_https_mirror_prefix("https://mirror.example.org/path@x/").is_none());
        assert!(normalize_https_mirror_prefix("https://mirror.example.org/a/../b/").is_none());
        assert!(normalize_https_mirror_prefix("https://127.0.0.1/").is_none());
        assert!(normalize_https_mirror_prefix("https://[::1]/").is_none());
        assert!(normalize_https_mirror_prefix("https://[fc00::1]/").is_none());
        assert!(normalize_https_mirror_prefix("https://[fe80::1]/").is_none());

        let lan_a = Ipv4Addr::new(10, 0, 0, 5);
        let lan_b = Ipv4Addr::new(172, 16, 1, 9);
        let lan_c = Ipv4Addr::new(192, 168, 1, 20);
        let cgnat = Ipv4Addr::new(100, 64, 0, 12);
        let link_local = Ipv4Addr::new(169, 254, 169, 254);
        assert!(normalize_https_mirror_prefix(&format!("https://{lan_a}/")).is_none());
        assert!(normalize_https_mirror_prefix(&format!("https://{lan_b}:8443/")).is_none());
        assert!(normalize_https_mirror_prefix(&format!("https://{lan_c}/mirror/")).is_none());
        assert!(normalize_https_mirror_prefix(&format!("https://{cgnat}/")).is_none());
        assert!(normalize_https_mirror_prefix(&format!("https://{link_local}/")).is_none());
        assert!(normalize_https_mirror_prefix("https://mirror.example.org:8443/proxy").is_some());

        // Curl args include 10 KiB/s for 10s low-speed breaker
        let args: Vec<String> = build_runtime_curl_args(MOONLIGHT_ZIP_URL, Path::new("tmp.zip"))
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--speed-limit", "10240"]));
        assert!(args.windows(2).any(|w| w == ["--speed-time", "10"]));
        assert!(args.windows(2).any(|w| w == ["--proto", "=https"]));
    }

    #[test]
    fn temp_path_guard_cleans_up_unless_disarmed() {
        let root = std::env::temp_dir().join(format!(
            "catlink-moonlight-guard-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let auto_file = root.join("temp.zip.tmp");
        fs::write(&auto_file, b"tmp").unwrap();
        {
            let _guard = TempPathGuard::file(auto_file.clone());
        }
        assert!(!auto_file.exists());

        let kept_dir = root.join("committed");
        fs::create_dir_all(&kept_dir).unwrap();
        {
            let mut guard = TempPathGuard::dir(kept_dir.clone());
            guard.disarm();
        }
        assert!(kept_dir.is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn zip_size_and_constant_time_sha256_verification() {
        let dir = std::env::temp_dir().join(format!(
            "catlink-moonlight-sha-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let sample = dir.join("sample.zip");
        let payload = b"moonlight-portable-test-bytes-1234567890";
        fs::write(&sample, payload).unwrap();
        let sha_hex = hex::encode(Sha256::digest(payload));

        assert!(verify_zip_size_and_sha256(&sample, payload.len() as u64, &sha_hex).is_ok());
        assert!(verify_zip_size_and_sha256(&sample, (payload.len() + 1) as u64, &sha_hex).is_err());

        let mut wrong_sha = sha_hex.clone();
        wrong_sha.replace_range(0..2, if sha_hex.starts_with("00") { "ff" } else { "00" });
        assert!(verify_zip_size_and_sha256(&sample, payload.len() as u64, &wrong_sha).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_slip_validator_rejects_traversal_and_accepts_normal_entries() {
        assert!(validate_zip_entry_rel_path("../evil.exe", Some(Path::new("../evil.exe"))).is_err());
        assert!(validate_zip_entry_rel_path("a/../../evil.dll", None).is_err());
        assert!(validate_zip_entry_rel_path(r"..\evil.exe", Some(Path::new(r"..\evil.exe"))).is_err());
        assert!(validate_zip_entry_rel_path("/etc/passwd", Some(Path::new("/etc/passwd"))).is_err());
        assert!(validate_zip_entry_rel_path(r"\Windows\System32\x.dll", None).is_err());
        assert!(validate_zip_entry_rel_path("C:/evil.exe", Some(Path::new("C:/evil.exe"))).is_err());
        assert!(validate_zip_entry_rel_path("ok\0evil", Some(Path::new("ok"))).is_err());
        assert!(validate_zip_entry_rel_path("foo.dll", None).is_err());

        let ok = validate_zip_entry_rel_path(
            "platforms/qwindows.dll",
            Some(Path::new("platforms/qwindows.dll")),
        )
        .expect("nested safe path should pass");
        assert_eq!(ok, PathBuf::from("platforms").join("qwindows.dll"));
    }

    #[test]
    fn extract_zip_safely_accepts_clean_archive_and_rejects_zipslip_archive() {
        let root = std::env::temp_dir().join(format!(
            "catlink-moonlight-zip-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        // 1. Clean archive extracts cleanly
        let clean_zip = root.join("clean.zip");
        {
            let f = fs::File::create(&clean_zip).unwrap();
            let mut writer = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            writer.start_file("Moonlight.exe", opts).unwrap();
            writer.write_all(b"MZ_FAKE").unwrap();
            writer.start_file("platforms/qwindows.dll", opts).unwrap();
            writer.write_all(b"DLL").unwrap();
            writer.finish().unwrap();
        }
        let clean_out = root.join("out_clean");
        extract_zip_safely(&clean_zip, &clean_out).expect("clean zip must extract");
        assert!(clean_out.join("Moonlight.exe").is_file());
        assert!(clean_out.join("platforms").join("qwindows.dll").is_file());

        // 2. ZipSlip archive must be rejected without writing outside destination
        let evil_zip = root.join("evil.zip");
        {
            let f = fs::File::create(&evil_zip).unwrap();
            let mut writer = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            writer.start_file("../escaped.txt", opts).unwrap();
            writer.write_all(b"pwn").unwrap();
            writer.finish().unwrap();
        }
        let evil_out = root.join("out_evil");
        assert!(extract_zip_safely(&evil_zip, &evil_out).is_err());
        assert!(!root.join("escaped.txt").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn runtime_installed_requires_exe_portable_and_matching_marker() {
        let dir = std::env::temp_dir().join(format!(
            "catlink-moonlight-marker-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert!(!is_runtime_installed(&dir));
        fs::write(dir.join(MOONLIGHT_EXE_NAME), b"MZ").unwrap();
        assert!(!is_runtime_installed(&dir));
        fs::write(dir.join(PORTABLE_MARKER_FILE), b"").unwrap();
        assert!(!is_runtime_installed(&dir));
        fs::write(dir.join(VERIFIED_MARKER_FILE), b"version=6.2.0\nsha256=wrong\n").unwrap();
        assert!(!is_runtime_installed(&dir));
        fs::write(dir.join(VERIFIED_MARKER_FILE), verified_marker_content().as_bytes()).unwrap();
        assert!(is_runtime_installed(&dir));

        let _ = fs::remove_dir_all(&dir);
    }
}
