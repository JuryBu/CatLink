use serde::{Deserialize, Serialize};
use std::path::Path;

pub const ARG_AUTOSTART: &str = "--autostart";
pub const ARG_MINIMIZED: &str = "--minimized";
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const RUN_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const RUN_VALUE_NAME: &str = "CatLink";
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const MAX_REG_VALUE_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopAutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub start_minimized: bool,
    pub current_exe: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registered_command: Option<String>,
    pub path_matches_current: bool,
    pub launched_from_autostart: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRunCommand {
    pub exe_path: String,
    pub has_autostart_flag: bool,
    pub start_minimized: bool,
}

/// Strips standard Windows extended-length prefixes (`\\?\C:\...` -> `C:\...`,
/// `\\?\UNC\server\share` -> `\\server\share`) for canonical path comparison & registry writes.
pub fn normalize_windows_exe_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("\\\\?\\") {
        if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC\\") {
            return format!("\\\\{}", &rest[4..]);
        }
        return rest.to_string();
    }
    trimmed.to_string()
}

/// Formats a quoted Windows Run registry command to defend against unquoted-path hijacking (CWE-428).
pub fn format_run_command(exe_path: &str, start_minimized: bool) -> Result<String, String> {
    let clean = normalize_windows_exe_path(exe_path);
    if clean.is_empty() {
        return Err("无法解析当前可执行文件路径".to_string());
    }
    if clean
        .chars()
        .any(|c| matches!(c, '\0' | '\r' | '\n' | '"'))
    {
        return Err("当前可执行文件路径包含非法字符，拒绝写入开机自启".to_string());
    }
    if start_minimized {
        Ok(format!("\"{clean}\" {ARG_AUTOSTART} {ARG_MINIMIZED}"))
    } else {
        Ok(format!("\"{clean}\" {ARG_AUTOSTART}"))
    }
}

/// Parses a Windows `HKCU\...\Run` command line into its executable path and launch flags.
pub fn parse_run_command(raw: &str) -> Option<ParsedRunCommand> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (exe_raw, rest) = if let Some(after_open) = trimmed.strip_prefix('"') {
        let end_quote = after_open.find('"')?;
        (&after_open[..end_quote], after_open[end_quote + 1..].trim())
    } else {
        match trimmed.find(|c: char| c.is_whitespace()) {
            Some(idx) => (&trimmed[..idx], trimmed[idx..].trim()),
            None => (trimmed, ""),
        }
    };

    let exe_path = normalize_windows_exe_path(exe_raw);
    if exe_path.is_empty() {
        return None;
    }

    let mut has_autostart_flag = false;
    let mut start_minimized = false;
    for token in rest.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if lower == ARG_AUTOSTART {
            has_autostart_flag = true;
        } else if lower == ARG_MINIMIZED || lower == "--silent" || lower == "--background" {
            start_minimized = true;
        }
    }

    Some(ParsedRunCommand {
        exe_path,
        has_autostart_flag,
        start_minimized,
    })
}

/// Compares two Windows executable paths case-insensitively after separator and prefix normalization.
pub fn exe_paths_equivalent(a: &str, b: &str) -> bool {
    let na = normalize_windows_exe_path(a).replace('/', "\\");
    let nb = normalize_windows_exe_path(b).replace('/', "\\");
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    na.eq_ignore_ascii_case(&nb)
}

pub fn is_autostart_launch_from_args<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .any(|arg| arg.as_ref().trim().eq_ignore_ascii_case(ARG_AUTOSTART))
}

/// Returns true only when launched with `--minimized` and no explicit `catlink://` deep-link URI.
pub fn should_start_minimized_from_args<I, S>(args: I, has_launch_uris: bool) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    if has_launch_uris {
        return false;
    }
    args.into_iter().any(|arg| {
        let lower = arg.as_ref().trim().to_ascii_lowercase();
        lower == ARG_MINIMIZED || lower == "--silent" || lower == "--background"
    })
}

fn current_exe_display_path() -> Result<String, String> {
    let pb = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {e}"))?;
    let canonical = pb.canonicalize().unwrap_or(pb);
    path_to_clean_string(&canonical)
}

fn path_to_clean_string(path: &Path) -> Result<String, String> {
    let s = path
        .to_str()
        .ok_or_else(|| "当前程序路径不是有效的 UTF-8 字符串".to_string())?;
    let clean = normalize_windows_exe_path(s);
    if clean.is_empty() {
        return Err("当前程序路径为空".to_string());
    }
    Ok(clean)
}

#[cfg(target_os = "windows")]
mod win32_reg {
    use super::{MAX_REG_VALUE_BYTES, RUN_SUBKEY, RUN_VALUE_NAME};
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};

    type HKEY = *mut c_void;

    // Matches Win32 `((HKEY)(ULONG_PTR)((LONG)0x80000001))` sign-extended definition on 64-bit Windows.
    const HKEY_CURRENT_USER: HKEY = (-2147483647i32 as isize) as HKEY;
    const KEY_QUERY_VALUE: u32 = 0x0001;
    const KEY_SET_VALUE: u32 = 0x0002;
    const REG_OPTION_NON_VOLATILE: u32 = 0x0000_0000;
    const REG_SZ: u32 = 1;
    const REG_EXPAND_SZ: u32 = 2;
    const ERROR_SUCCESS: i32 = 0;
    const ERROR_FILE_NOT_FOUND: i32 = 2;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegOpenKeyExW(
            hkey: HKEY,
            lp_sub_key: *const u16,
            ul_options: u32,
            sam_desired: u32,
            phk_result: *mut HKEY,
        ) -> i32;
        fn RegCreateKeyExW(
            hkey: HKEY,
            lp_sub_key: *const u16,
            reserved: u32,
            lp_class: *const u16,
            dw_options: u32,
            sam_desired: u32,
            lp_security_attributes: *const c_void,
            phk_result: *mut HKEY,
            lpdw_disposition: *mut u32,
        ) -> i32;
        fn RegQueryValueExW(
            hkey: HKEY,
            lp_value_name: *const u16,
            lp_reserved: *mut u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegSetValueExW(
            hkey: HKEY,
            lp_value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            lp_data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegDeleteValueW(hkey: HKEY, lp_value_name: *const u16) -> i32;
        fn RegCloseKey(hkey: HKEY) -> i32;
    }

    struct RegKeyGuard(HKEY);

    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = RegCloseKey(self.0);
                }
            }
        }
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0u16)).collect()
    }

    pub fn read_run_value() -> Result<Option<String>, String> {
        read_hkcu_string_value(RUN_SUBKEY, RUN_VALUE_NAME)
    }

    pub fn write_run_value(command: &str) -> Result<(), String> {
        write_hkcu_string_value(RUN_SUBKEY, RUN_VALUE_NAME, command)
    }

    pub fn delete_run_value() -> Result<(), String> {
        delete_hkcu_value(RUN_SUBKEY, RUN_VALUE_NAME)
    }

    pub(super) fn read_hkcu_string_value(
        subkey: &str,
        value_name: &str,
    ) -> Result<Option<String>, String> {
        let subkey_w = to_wide_nul(subkey);
        let value_w = to_wide_nul(value_name);
        let mut hkey: HKEY = null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc != ERROR_SUCCESS {
            return Err(format!("读取 Windows 启动项键失败 (code={rc})"));
        }
        let _guard = RegKeyGuard(hkey);

        let mut reg_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let rc1 = unsafe {
            RegQueryValueExW(
                hkey,
                value_w.as_ptr(),
                null_mut(),
                &mut reg_type,
                null_mut(),
                &mut byte_len,
            )
        };
        if rc1 == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc1 != ERROR_SUCCESS {
            return Err(format!("读取开机自启状态失败 (code={rc1})"));
        }
        if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
            return Ok(None);
        }
        if byte_len == 0 {
            return Ok(Some(String::new()));
        }
        if byte_len as usize > MAX_REG_VALUE_BYTES {
            return Err("开机自启注册表值异常过大".to_string());
        }

        let words_needed = (byte_len as usize).div_ceil(2);
        let mut buf = vec![0u16; words_needed];
        let mut actual_bytes = u32::try_from(buf.len().saturating_mul(2))
            .map_err(|_| "开机自启缓冲区长度溢出".to_string())?;
        let rc2 = unsafe {
            RegQueryValueExW(
                hkey,
                value_w.as_ptr(),
                null_mut(),
                &mut reg_type,
                buf.as_mut_ptr() as *mut u8,
                &mut actual_bytes,
            )
        };
        if rc2 == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc2 != ERROR_SUCCESS {
            return Err(format!("读取开机自启命令失败 (code={rc2})"));
        }
        if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
            return Ok(None);
        }

        let word_count = (actual_bytes as usize / 2).min(buf.len());
        let slice = &buf[..word_count];
        let nul_pos = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Ok(Some(String::from_utf16_lossy(&slice[..nul_pos])))
    }

    pub(super) fn write_hkcu_string_value(
        subkey: &str,
        value_name: &str,
        value: &str,
    ) -> Result<(), String> {
        let subkey_w = to_wide_nul(subkey);
        let value_w = to_wide_nul(value_name);
        let data_w = to_wide_nul(value);
        let cb_data = u32::try_from(data_w.len().saturating_mul(2))
            .map_err(|_| "开机自启命令过长".to_string())?;

        let mut hkey: HKEY = null_mut();
        let mut disposition: u32 = 0;
        let rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                null(),
                &mut hkey,
                &mut disposition,
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(format!("打开当前用户启动项失败 (code={rc})"));
        }
        let _guard = RegKeyGuard(hkey);

        let rc_set = unsafe {
            RegSetValueExW(
                hkey,
                value_w.as_ptr(),
                0,
                REG_SZ,
                data_w.as_ptr() as *const u8,
                cb_data,
            )
        };
        if rc_set != ERROR_SUCCESS {
            return Err(format!("写入开机自启失败 (code={rc_set})"));
        }
        Ok(())
    }

    pub(super) fn delete_hkcu_value(subkey: &str, value_name: &str) -> Result<(), String> {
        let subkey_w = to_wide_nul(subkey);
        let value_w = to_wide_nul(value_name);
        let mut hkey: HKEY = null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if rc != ERROR_SUCCESS {
            return Err(format!("打开当前用户启动项失败 (code={rc})"));
        }
        let _guard = RegKeyGuard(hkey);

        let rc_del = unsafe { RegDeleteValueW(hkey, value_w.as_ptr()) };
        if rc_del != ERROR_SUCCESS && rc_del != ERROR_FILE_NOT_FOUND {
            return Err(format!("关闭开机自启失败 (code={rc_del})"));
        }
        Ok(())
    }
}

pub fn get_status_snapshot() -> Result<DesktopAutostartStatus, String> {
    let launched_from_autostart = is_autostart_launch_from_args(std::env::args().skip(1));
    let current_exe = current_exe_display_path().unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        let raw_opt = win32_reg::read_run_value()?;
        match raw_opt.and_then(|raw| {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }) {
            Some(raw) => {
                let parsed = parse_run_command(&raw);
                let path_matches_current = parsed
                    .as_ref()
                    .map(|p| exe_paths_equivalent(&p.exe_path, &current_exe))
                    .unwrap_or(false);
                let start_minimized = parsed.as_ref().map(|p| p.start_minimized).unwrap_or(false);
                Ok(DesktopAutostartStatus {
                    supported: true,
                    enabled: true,
                    start_minimized,
                    current_exe,
                    registered_command: Some(raw),
                    path_matches_current,
                    launched_from_autostart,
                })
            }
            None => Ok(DesktopAutostartStatus {
                supported: true,
                enabled: false,
                start_minimized: true,
                current_exe,
                registered_command: None,
                path_matches_current: true,
                launched_from_autostart,
            }),
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(DesktopAutostartStatus {
            supported: false,
            enabled: false,
            start_minimized: true,
            current_exe,
            registered_command: None,
            path_matches_current: true,
            launched_from_autostart,
        })
    }
}

pub fn set_autostart_enabled(
    enabled: bool,
    start_minimized: bool,
) -> Result<DesktopAutostartStatus, String> {
    #[cfg(target_os = "windows")]
    {
        if enabled {
            let exe = current_exe_display_path()?;
            let command = format_run_command(&exe, start_minimized)?;
            win32_reg::write_run_value(&command)?;
        } else {
            win32_reg::delete_run_value()?;
        }
        let mut status = get_status_snapshot()?;
        if !enabled {
            status.start_minimized = start_minimized;
        }
        Ok(status)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (enabled, start_minimized);
        Err("当前系统暂不支持一键配置桌面开机自启".to_string())
    }
}

#[tauri::command]
pub fn get_desktop_autostart_status() -> Result<DesktopAutostartStatus, String> {
    get_status_snapshot()
}

#[tauri::command]
pub fn set_desktop_autostart(
    enabled: bool,
    start_minimized: Option<bool>,
) -> Result<DesktopAutostartStatus, String> {
    set_autostart_enabled(enabled, start_minimized.unwrap_or(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_and_parse_run_command_preserves_spaces_and_flags() {
        let exe = r"\\?\C:\Users\Demo User\AppData\Local\CatLink Portable\CatLink.exe";
        let cmd_min = format_run_command(exe, true).expect("format minimized");
        assert_eq!(
            cmd_min,
            r#""C:\Users\Demo User\AppData\Local\CatLink Portable\CatLink.exe" --autostart --minimized"#
        );
        let parsed = parse_run_command(&cmd_min).expect("parse minimized");
        assert_eq!(
            parsed.exe_path,
            r"C:\Users\Demo User\AppData\Local\CatLink Portable\CatLink.exe"
        );
        assert!(parsed.has_autostart_flag);
        assert!(parsed.start_minimized);
        assert!(exe_paths_equivalent(&parsed.exe_path, exe));

        let cmd_normal = format_run_command(exe, false).expect("format normal");
        assert_eq!(
            cmd_normal,
            r#""C:\Users\Demo User\AppData\Local\CatLink Portable\CatLink.exe" --autostart"#
        );
        let parsed_normal = parse_run_command(&cmd_normal).expect("parse normal");
        assert!(parsed_normal.has_autostart_flag);
        assert!(!parsed_normal.start_minimized);
    }

    #[test]
    fn format_run_command_rejects_injection_characters() {
        assert!(format_run_command("", true).is_err());
        assert!(format_run_command("C:\\CatLink.exe\" --evil", true).is_err());
        assert!(format_run_command("C:\\CatLink.exe\n--evil", true).is_err());
        assert!(format_run_command("C:\\CatLink.exe\0", true).is_err());
    }

    #[test]
    fn parse_run_command_handles_unquoted_and_legacy_flags() {
        let parsed = parse_run_command(r"C:\Tools\CatLink.exe --silent").expect("parse unquoted");
        assert_eq!(parsed.exe_path, r"C:\Tools\CatLink.exe");
        assert!(!parsed.has_autostart_flag);
        assert!(parsed.start_minimized);
        assert!(parse_run_command("   ").is_none());
        assert!(parse_run_command("\"unclosed").is_none());
    }

    #[test]
    fn exe_paths_equivalent_handles_case_and_separators() {
        assert!(exe_paths_equivalent(
            r"\\?\C:\App\CatLink.exe",
            r"c:/app/catlink.exe"
        ));
        assert!(!exe_paths_equivalent(
            r"C:\Old\CatLink.exe",
            r"C:\New\CatLink.exe"
        ));
        assert_eq!(
            normalize_windows_exe_path(r"\\?\UNC\server\share\CatLink.exe"),
            r"\\server\share\CatLink.exe"
        );
        assert!(exe_paths_equivalent(
            r"\\?\UNC\server\share\CatLink.exe",
            r"\\SERVER\share\catlink.exe"
        ));
    }

    #[test]
    fn minimized_launch_respects_deep_link_override() {
        assert!(should_start_minimized_from_args(
            ["--autostart", "--minimized"],
            false
        ));
        assert!(!should_start_minimized_from_args(
            ["--autostart", "--minimized"],
            true
        ));
        assert!(!should_start_minimized_from_args(["--autostart"], false));
        assert!(is_autostart_launch_from_args(["--AUTOSTART"]));
        assert!(!is_autostart_launch_from_args(["--minimized"]));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn win32_hkcu_isolated_test_key_roundtrip_and_cleanup() {
        let subkey = "Software\\CatLinkTestAutostartUnit";
        let val_name = format!("TestRun_{}", std::process::id());
        let expected = r#""C:\Temp\CatLink Test\CatLink.exe" --autostart --minimized"#;

        // Clean slate
        win32_reg::delete_hkcu_value(subkey, &val_name).expect("pre-clean");
        assert_eq!(
            win32_reg::read_hkcu_string_value(subkey, &val_name).expect("read absent"),
            None
        );

        // Write & read back
        win32_reg::write_hkcu_string_value(subkey, &val_name, expected).expect("write");
        let got = win32_reg::read_hkcu_string_value(subkey, &val_name).expect("read back");
        assert_eq!(got.as_deref(), Some(expected));

        // Delete & idempotent re-delete
        win32_reg::delete_hkcu_value(subkey, &val_name).expect("delete");
        win32_reg::delete_hkcu_value(subkey, &val_name).expect("idempotent delete");
        assert_eq!(
            win32_reg::read_hkcu_string_value(subkey, &val_name).expect("read deleted"),
            None
        );
    }
}
