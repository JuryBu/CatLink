use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

const USER_AGENT: &str = "CatLink/0.4.4";
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_PLACE_TEXT_CHARS: usize = 64;
const TOTAL_BUDGET_MS: u64 = 9_500;
const MIN_REMAINING_BUDGET_MS: u64 = 800;
const SINGLE_SOURCE_MAX_TIME_SECS: u64 = 3;
const SINGLE_SOURCE_CONNECT_TIMEOUT_SECS: u64 = 2;

const URL_BILIBILI: &str = "https://api.live.bilibili.com/xlive/web-room/v1/index/getIpInfo";
const URL_IP9: &str = "https://ip9.com.cn/get";
const URL_TENCENT: &str = "https://r.inews.qq.com/api/ip2city";
const URL_IPWHO: &str = "https://ipwho.is/";
const URL_GEOJS: &str = "https://get.geojs.io/v1/ip/geo.json";

const SOURCE_BILIBILI: &str = "bilibili";
const SOURCE_IP9: &str = "ip9";
const SOURCE_TENCENT: &str = "tencent";
const SOURCE_IPWHO: &str = "ipwho";
const SOURCE_GEOJS: &str = "geojs";

const ERROR_ALL_FAILED: &str = "所有位置探测源均不可用，请检查网络连接";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SolarGeoResult {
    pub ok: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub city: String,
    pub region: String,
    pub country: String,
    pub source: String,
    pub fetched_at_ms: i64,
    pub error: Option<String>,
}

impl SolarGeoResult {
    pub fn success(
        latitude: Option<f64>,
        longitude: Option<f64>,
        city: String,
        region: String,
        country: String,
        source: &str,
        fetched_at_ms: i64,
    ) -> Self {
        Self {
            ok: true,
            latitude,
            longitude,
            city,
            region,
            country,
            source: source.to_string(),
            fetched_at_ms,
            error: None,
        }
    }

    pub fn failure(error: impl Into<String>) -> Self {
        Self::failure_at(error, now_unix_ms())
    }

    pub fn failure_at(error: impl Into<String>, fetched_at_ms: i64) -> Self {
        Self {
            ok: false,
            latitude: None,
            longitude: None,
            city: String::new(),
            region: String::new(),
            country: String::new(),
            source: String::new(),
            fetched_at_ms,
            error: Some(error.into()),
        }
    }

    fn has_coordinates(&self) -> bool {
        self.latitude.is_some() && self.longitude.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CoordValue {
    Present(f64),
    Missing,
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CoordPair {
    Valid(f64, f64),
    Absent,
    Invalid,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

type InFlightGeoSlot = StdMutex<Option<watch::Receiver<Option<SolarGeoResult>>>>;

static IN_FLIGHT_GEO: OnceLock<Arc<InFlightGeoSlot>> = OnceLock::new();

fn global_in_flight_slot() -> Arc<InFlightGeoSlot> {
    IN_FLIGHT_GEO
        .get_or_init(|| Arc::new(StdMutex::new(None)))
        .clone()
}

struct InFlightSlotGuard {
    slot: Arc<InFlightGeoSlot>,
}

impl Drop for InFlightSlotGuard {
    fn drop(&mut self) {
        let mut guard = self
            .slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }
}

/// Process-wide single-flight async wrapper around the blocking IP geolocation probe chain.
/// Concurrent callers share one in-flight probe so frontend retries never stack `curl` processes.
pub async fn fetch_ip_geo_location_singleflight() -> SolarGeoResult {
    run_singleflight_with(global_in_flight_slot(), fetch_ip_geo_location_blocking).await
}

async fn run_singleflight_with<F>(slot: Arc<InFlightGeoSlot>, blocking_fn: F) -> SolarGeoResult
where
    F: FnOnce() -> SolarGeoResult + Send + 'static,
{
    let mut rx = {
        let mut guard = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing_rx) = guard.as_ref() {
            existing_rx.clone()
        } else {
            let (tx, rx) = watch::channel::<Option<SolarGeoResult>>(None);
            *guard = Some(rx.clone());
            let slot_for_task = Arc::clone(&slot);
            tokio::spawn(async move {
                let slot_guard = InFlightSlotGuard {
                    slot: slot_for_task,
                };
                let result = tokio::task::spawn_blocking(blocking_fn)
                    .await
                    .unwrap_or_else(|_| {
                        SolarGeoResult::failure("位置探测线程异常，请稍后重试")
                    });
                drop(slot_guard);
                let _ = tx.send(Some(result));
            });
            rx
        }
    };

    loop {
        let current = rx.borrow().clone();
        if let Some(res) = current {
            return res;
        }
        if rx.changed().await.is_err() {
            return SolarGeoResult::failure("位置探测线程异常，请稍后重试");
        }
    }
}

fn compute_curl_max_time_secs(remaining_ms: u64) -> Option<u64> {
    if remaining_ms < MIN_REMAINING_BUDGET_MS {
        return None;
    }
    Some(
        remaining_ms
            .div_ceil(1000)
            .clamp(1, SINGLE_SOURCE_MAX_TIME_SECS),
    )
}

fn remaining_max_time_secs<E: Fn() -> u64>(
    elapsed_ms_fn: &E,
    total_budget_ms: u64,
) -> Option<u64> {
    let remaining_ms = total_budget_ms.saturating_sub(elapsed_ms_fn());
    compute_curl_max_time_secs(remaining_ms)
}

/// Executes the domestic-first coarse IP geolocation probe chain via system `curl`.
///
/// Domestic sources pass `--noproxy "*"` to avoid location drift caused by local proxies.
/// Enforces a strict total deadline (`TOTAL_BUDGET_MS`) so degraded networks converge quickly.
/// Public IP addresses are never stored, returned, or logged.
pub fn fetch_ip_geo_location_blocking() -> SolarGeoResult {
    let started = Instant::now();
    fetch_location_with_budget(
        fetch_url_utf8,
        now_unix_ms,
        || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        TOTAL_BUDGET_MS,
    )
}

#[cfg(test)]
fn fetch_location_with<F, T>(mut fetch_fn: F, clock_fn: T) -> SolarGeoResult
where
    F: FnMut(&str, bool) -> Option<String>,
    T: Fn() -> i64,
{
    fetch_location_with_budget(
        |url, no_proxy, _| fetch_fn(url, no_proxy),
        clock_fn,
        || 0,
        TOTAL_BUDGET_MS,
    )
}

fn fetch_location_with_budget<F, T, E>(
    mut fetch_fn: F,
    clock_fn: T,
    elapsed_ms_fn: E,
    total_budget_ms: u64,
) -> SolarGeoResult
where
    F: FnMut(&str, bool, u64) -> Option<String>,
    T: Fn() -> i64,
    E: Fn() -> u64,
{
    let mut domestic_city_fallback: Option<SolarGeoResult> = None;

    // Tier 1: bilibili (domestic direct, bypass local proxy)
    let Some(max_time_secs) = remaining_max_time_secs(&elapsed_ms_fn, total_budget_ms) else {
        return SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn());
    };
    if let Some(body) = fetch_fn(URL_BILIBILI, true, max_time_secs) {
        if let Some(parsed) = parse_bilibili(&body, clock_fn()) {
            if parsed.has_coordinates() {
                return parsed;
            }
            domestic_city_fallback = Some(parsed);
        }
    }

    // Tier 2: ip9 (domestic direct, bypass local proxy)
    let Some(max_time_secs) = remaining_max_time_secs(&elapsed_ms_fn, total_budget_ms) else {
        if let Some(fallback) = domestic_city_fallback {
            return fallback;
        }
        return SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn());
    };
    if let Some(body) = fetch_fn(URL_IP9, true, max_time_secs) {
        if let Some(parsed) = parse_ip9(&body, clock_fn()) {
            if parsed.has_coordinates() {
                return parsed;
            }
            if domestic_city_fallback.is_none() {
                domestic_city_fallback = Some(parsed);
            }
        }
    }

    if let Some(fallback) = domestic_city_fallback {
        return fallback;
    }

    // Tier 3: tencent (domestic direct city/province fallback, bypass local proxy)
    let Some(max_time_secs) = remaining_max_time_secs(&elapsed_ms_fn, total_budget_ms) else {
        return SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn());
    };
    if let Some(body) = fetch_fn(URL_TENCENT, true, max_time_secs) {
        if let Some(parsed) = parse_tencent(&body, clock_fn()) {
            return parsed;
        }
    }

    // Tier 4: ipwho (overseas fallback using system default network routing)
    let Some(max_time_secs) = remaining_max_time_secs(&elapsed_ms_fn, total_budget_ms) else {
        return SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn());
    };
    if let Some(body) = fetch_fn(URL_IPWHO, false, max_time_secs) {
        if let Some(parsed) = parse_ipwho(&body, clock_fn()) {
            return parsed;
        }
    }

    // Tier 5: geojs (overseas fallback using system default network routing)
    let Some(max_time_secs) = remaining_max_time_secs(&elapsed_ms_fn, total_budget_ms) else {
        return SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn());
    };
    if let Some(body) = fetch_fn(URL_GEOJS, false, max_time_secs) {
        if let Some(parsed) = parse_geojs(&body, clock_fn()) {
            return parsed;
        }
    }

    SolarGeoResult::failure_at(ERROR_ALL_FAILED, clock_fn())
}

fn fetch_url_utf8(url: &str, direct_no_proxy: bool, max_time_secs: u64) -> Option<String> {
    #[cfg(target_os = "windows")]
    use std::os::windows::process::CommandExt;

    #[cfg(target_os = "windows")]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[cfg(target_os = "windows")]
    let mut cmd = Command::new("curl.exe");
    #[cfg(not(target_os = "windows"))]
    let mut cmd = Command::new("curl");

    let max_time_arg = max_time_secs
        .clamp(1, SINGLE_SOURCE_MAX_TIME_SECS)
        .to_string();
    let connect_timeout_arg = SINGLE_SOURCE_CONNECT_TIMEOUT_SECS.to_string();

    cmd.args([
        "-fsSL",
        "--max-time",
        max_time_arg.as_str(),
        "--connect-timeout",
        connect_timeout_arg.as_str(),
        "--max-filesize",
        "65536",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-redirs",
        "2",
        "-A",
        USER_AGENT,
        "-H",
        "Accept: application/json, text/plain, */*",
    ]);

    if direct_no_proxy {
        cmd.args(["--noproxy", "*"]);
    }

    cmd.arg("--")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    let mut buf = Vec::with_capacity(4096);
    let mut exceeded = false;

    if let Some(stdout) = child.stdout.take() {
        let limit = (MAX_RESPONSE_BYTES as u64).saturating_add(1);
        if stdout.take(limit).read_to_end(&mut buf).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        if buf.len() > MAX_RESPONSE_BYTES {
            exceeded = true;
        }
    }

    if exceeded {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }

    let status = child.wait().ok()?;
    if !status.success() || buf.is_empty() {
        return None;
    }

    String::from_utf8(buf).ok()
}

pub fn parse_bilibili(raw: &str, fetched_at_ms: i64) -> Option<SolarGeoResult> {
    let root = parse_json_object(raw)?;
    if !matches_int_code(&root, "code", 0) {
        return None;
    }
    let data = root.get("data")?.as_object()?;

    let coords = parse_coord_pair(data.get("latitude"), data.get("longitude"));
    let country = opt_clean_place_map(data, &["country"]);
    let region = opt_clean_place_map(data, &["province"]);
    let city = opt_clean_place_map(data, &["city"]);

    match coords {
        CoordPair::Valid(lat, lon) => Some(SolarGeoResult::success(
            Some(lat),
            Some(lon),
            city,
            region,
            country,
            SOURCE_BILIBILI,
            fetched_at_ms,
        )),
        CoordPair::Absent => {
            if is_domestic_country(&country) && (contains_cjk(&city) || contains_cjk(&region)) {
                Some(SolarGeoResult::success(
                    None,
                    None,
                    city,
                    region,
                    country,
                    SOURCE_BILIBILI,
                    fetched_at_ms,
                ))
            } else {
                None
            }
        }
        CoordPair::Invalid => None,
    }
}

pub fn parse_ip9(raw: &str, fetched_at_ms: i64) -> Option<SolarGeoResult> {
    let root = parse_json_object(raw)?;
    if !matches_int_code(&root, "ret", 200) {
        return None;
    }
    let data = root.get("data")?.as_object()?;

    let lat_val = first_non_null_map(data, &["lat", "latitude"]);
    let lon_val = first_non_null_map(data, &["lng", "lon", "longitude"]);
    let coords = parse_coord_pair(lat_val, lon_val);

    let country = opt_clean_place_map(data, &["country"]);
    let region = opt_clean_place_map(data, &["prov", "province"]);
    let city = opt_clean_place_map(data, &["city"]);

    match coords {
        CoordPair::Valid(lat, lon) => Some(SolarGeoResult::success(
            Some(lat),
            Some(lon),
            city,
            region,
            country,
            SOURCE_IP9,
            fetched_at_ms,
        )),
        CoordPair::Absent => {
            if is_domestic_country(&country) && (contains_cjk(&city) || contains_cjk(&region)) {
                Some(SolarGeoResult::success(
                    None,
                    None,
                    city,
                    region,
                    country,
                    SOURCE_IP9,
                    fetched_at_ms,
                ))
            } else {
                None
            }
        }
        CoordPair::Invalid => None,
    }
}

pub fn parse_tencent(raw: &str, fetched_at_ms: i64) -> Option<SolarGeoResult> {
    let root = parse_json_object(raw)?;
    if !matches_int_code(&root, "ret", 0) {
        return None;
    }
    let obj = root.as_object()?;

    let country = opt_clean_place_map(obj, &["country"]);
    let region = opt_clean_place_map(obj, &["province"]);
    let city = opt_clean_place_map(obj, &["city"]);

    if !is_domestic_country(&country) {
        return None;
    }
    if !contains_cjk(&city) && !contains_cjk(&region) {
        return None;
    }

    Some(SolarGeoResult::success(
        None,
        None,
        city,
        region,
        country,
        SOURCE_TENCENT,
        fetched_at_ms,
    ))
}

pub fn parse_ipwho(raw: &str, fetched_at_ms: i64) -> Option<SolarGeoResult> {
    let root = parse_json_object(raw)?;
    if root.get("success").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let obj = root.as_object()?;

    let CoordPair::Valid(lat, lon) = parse_coord_pair(obj.get("latitude"), obj.get("longitude"))
    else {
        return None;
    };

    let country = opt_clean_place_map(obj, &["country"]);
    let region = opt_clean_place_map(obj, &["region"]);
    let city = opt_clean_place_map(obj, &["city"]);

    Some(SolarGeoResult::success(
        Some(lat),
        Some(lon),
        city,
        region,
        country,
        SOURCE_IPWHO,
        fetched_at_ms,
    ))
}

pub fn parse_geojs(raw: &str, fetched_at_ms: i64) -> Option<SolarGeoResult> {
    let root = parse_json_object(raw)?;
    let obj = root.as_object()?;

    let CoordPair::Valid(lat, lon) = parse_coord_pair(obj.get("latitude"), obj.get("longitude"))
    else {
        return None;
    };

    let country = opt_clean_place_map(obj, &["country"]);
    let region = opt_clean_place_map(obj, &["region"]);
    let city = opt_clean_place_map(obj, &["city"]);

    Some(SolarGeoResult::success(
        Some(lat),
        Some(lon),
        city,
        region,
        country,
        SOURCE_GEOJS,
        fetched_at_ms,
    ))
}

fn parse_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim().trim_start_matches('\u{FEFF}').trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    if val.is_object() {
        Some(val)
    } else {
        None
    }
}

fn matches_int_code(root: &Value, key: &str, expected: i64) -> bool {
    let Some(val) = root.get(key) else {
        return false;
    };
    match val {
        Value::Number(n) => n.as_i64() == Some(expected),
        Value::String(s) => s.trim().parse::<i64>().ok() == Some(expected),
        _ => false,
    }
}

fn first_non_null_map<'a>(
    map: &'a serde_json::Map<String, Value>,
    keys: &[&str],
) -> Option<&'a Value> {
    for &key in keys {
        if let Some(val) = map.get(key) {
            if !val.is_null() {
                return Some(val);
            }
        }
    }
    None
}

fn parse_coord_value(val: Option<&Value>) -> CoordValue {
    let Some(v) = val else {
        return CoordValue::Missing;
    };
    match v {
        Value::Null => CoordValue::Missing,
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => CoordValue::Present(f),
            _ => CoordValue::Invalid,
        },
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("null")
                || trimmed.eq_ignore_ascii_case("none")
                || trimmed == "-"
            {
                return CoordValue::Missing;
            }
            match trimmed.parse::<f64>() {
                Ok(f) if f.is_finite() => CoordValue::Present(f),
                _ => CoordValue::Invalid,
            }
        }
        _ => CoordValue::Invalid,
    }
}

fn round_coord_2dp(value: f64) -> f64 {
    let rounded = (value * 100.0).round() / 100.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn parse_coord_pair(lat_val: Option<&Value>, lon_val: Option<&Value>) -> CoordPair {
    match (parse_coord_value(lat_val), parse_coord_value(lon_val)) {
        (CoordValue::Missing, CoordValue::Missing) => CoordPair::Absent,
        (CoordValue::Present(lat), CoordValue::Present(lon)) => {
            if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                return CoordPair::Invalid;
            }
            if lat.abs() < 1e-6 && lon.abs() < 1e-6 {
                return CoordPair::Absent;
            }
            let rounded_lat = round_coord_2dp(lat);
            let rounded_lon = round_coord_2dp(lon);
            if rounded_lat == 0.0 && rounded_lon == 0.0 {
                return CoordPair::Absent;
            }
            CoordPair::Valid(rounded_lat, rounded_lon)
        }
        _ => CoordPair::Invalid,
    }
}

fn opt_clean_place_map(map: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for &key in keys {
        if let Some(Value::String(s)) = map.get(key) {
            let cleaned = clean_place_text(s);
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
    }
    String::new()
}

fn clean_place_text(raw: &str) -> String {
    let filtered: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_PLACE_TEXT_CHARS)
        .collect();
    let cleaned = filtered.trim();
    if cleaned.is_empty() {
        return String::new();
    }
    let lower = cleaned.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "null"
            | "none"
            | "unknown"
            | "undefined"
            | "localhost"
            | "n/a"
            | "na"
            | "-"
            | "--"
            | "0"
            | "内网"
            | "内网ip"
            | "未知"
            | "本机地址"
            | "保留地址"
            | "局域网"
    ) {
        return String::new();
    }
    if looks_like_or_contains_ip(cleaned) {
        return String::new();
    }
    cleaned.to_string()
}

fn contains_cjk(text: &str) -> bool {
    text.chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
}

fn is_domestic_country(country: &str) -> bool {
    if country.is_empty() {
        return true;
    }
    country.contains("中国")
        || country.contains("香港")
        || country.contains("澳门")
        || country.contains("台湾")
        || country.eq_ignore_ascii_case("cn")
        || country.eq_ignore_ascii_case("china")
        || country.eq_ignore_ascii_case("prc")
}

fn looks_like_or_contains_ip(text: &str) -> bool {
    if text.parse::<IpAddr>().is_ok() {
        return true;
    }
    for token in text.split(|c: char| !c.is_ascii_digit() && c != '.') {
        if !token.is_empty() && token.parse::<Ipv4Addr>().is_ok() {
            return true;
        }
    }
    for part in text.split(|c: char| !c.is_ascii_hexdigit() && c != ':' && c != '.') {
        if part.contains(':') && part.parse::<Ipv6Addr>().is_ok() {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_bilibili_rounds_coords_and_never_leaks_ip() {
        let raw = r#"{
            "code": 0,
            "data": {
                "addr": "203.0.113.42",
                "country": "中国",
                "province": "江苏",
                "city": "南京",
                "latitude": "32.060255",
                "longitude": "118.796877"
            }
        }"#;
        let parsed = parse_bilibili(raw, 1_796_684_800_000).expect("should parse bilibili");
        assert!(parsed.ok);
        assert_eq!(parsed.latitude, Some(32.06));
        assert_eq!(parsed.longitude, Some(118.8));
        assert_eq!(parsed.city, "南京");
        assert_eq!(parsed.region, "江苏");
        assert_eq!(parsed.country, "中国");
        assert_eq!(parsed.source, "bilibili");
        assert_eq!(parsed.fetched_at_ms, 1_796_684_800_000);
        assert_eq!(parsed.error, None);

        let serialized = serde_json::to_string(&parsed).expect("serialize");
        assert!(!serialized.contains("203.0.113.42"));
        assert!(!serialized.contains("\"ip\""));
        assert!(!serialized.contains("\"addr\""));
        assert!(serialized.contains("\"error\":null"));
    }

    #[test]
    fn parse_bilibili_handles_numeric_coords_and_zero_zero_fallback() {
        let num_raw = r#"{"code":0,"data":{"country":"中国","province":"北京","city":"北京","latitude":39.9042,"longitude":116.4074}}"#;
        let parsed = parse_bilibili(num_raw, 10).expect("numeric coords");
        assert_eq!(parsed.latitude, Some(39.9));
        assert_eq!(parsed.longitude, Some(116.41));

        let zero_with_city = r#"{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"0","longitude":"0"}}"#;
        let city_only = parse_bilibili(zero_with_city, 20).expect("domestic city fallback");
        assert_eq!(city_only.latitude, None);
        assert_eq!(city_only.longitude, None);
        assert_eq!(city_only.city, "南京");

        let zero_empty = r#"{"code":0,"data":{"country":"中国","province":"","city":"","latitude":0,"longitude":0}}"#;
        assert!(parse_bilibili(zero_empty, 30).is_none());
    }

    #[test]
    fn rejects_out_of_range_and_malformed_coordinates() {
        let lat_too_high = r#"{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"90.5","longitude":"118.8"}}"#;
        assert!(parse_bilibili(lat_too_high, 1).is_none());

        let lon_too_low = r#"{"ret":200,"data":{"country":"中国","prov":"浙江","city":"杭州","lat":"30.27","lng":"-181.2"}}"#;
        assert!(parse_ip9(lon_too_low, 1).is_none());

        let half_missing = r#"{"success":true,"country":"US","region":"CA","city":"SF","latitude":37.77}"#;
        assert!(parse_ipwho(half_missing, 1).is_none());

        let nan_str = r#"{"country":"JP","region":"Tokyo","city":"Tokyo","latitude":"NaN","longitude":"139.65"}"#;
        assert!(parse_geojs(nan_str, 1).is_none());
    }

    #[test]
    fn parse_ip9_and_tencent_contract_and_privacy() {
        let ip9_raw = r#"{"ret":200,"data":{"ip":"198.51.100.7","country":"中国","prov":"浙江","city":"杭州","lat":"30.27415","lng":"120.15515"}}"#;
        let ip9 = parse_ip9(ip9_raw, 100).expect("should parse ip9");
        assert_eq!(ip9.latitude, Some(30.27));
        assert_eq!(ip9.longitude, Some(120.16));
        assert_eq!(ip9.region, "浙江");
        assert_eq!(ip9.city, "杭州");
        assert_eq!(ip9.source, "ip9");
        let ip9_json = serde_json::to_string(&ip9).expect("serialize");
        assert!(!ip9_json.contains("198.51.100.7"));

        let tencent_raw = r#"{"ret":0,"ip":"192.0.2.88","country":"中国","province":"江苏省","city":"南京市"}"#;
        let tencent = parse_tencent(tencent_raw, 200).expect("should parse tencent");
        assert!(tencent.ok);
        assert_eq!(tencent.latitude, None);
        assert_eq!(tencent.longitude, None);
        assert_eq!(tencent.city, "南京市");
        assert_eq!(tencent.region, "江苏省");
        assert_eq!(tencent.source, "tencent");
        let tencent_json = serde_json::to_string(&tencent).expect("serialize");
        assert!(!tencent_json.contains("192.0.2.88"));
        assert!(tencent_json.contains("\"latitude\":null"));
        assert!(tencent_json.contains("\"longitude\":null"));

        let tencent_overseas = r#"{"ret":0,"country":"日本","province":"东京","city":"东京"}"#;
        assert!(parse_tencent(tencent_overseas, 200).is_none());
    }

    #[test]
    fn parse_ipwho_and_geojs_and_malformed_json_return_none() {
        let ipwho_raw = r#"{"ip":"198.51.100.55","success":true,"country":"Japan","region":"Tokyo","city":"Tokyo","latitude":35.6762,"longitude":139.6503}"#;
        let ipwho = parse_ipwho(ipwho_raw, 300).expect("should parse ipwho");
        assert_eq!(ipwho.latitude, Some(35.68));
        assert_eq!(ipwho.longitude, Some(139.65));
        assert_eq!(ipwho.source, "ipwho");
        assert!(!serde_json::to_string(&ipwho).unwrap().contains("198.51.100.55"));

        assert!(parse_ipwho(r#"{"success":false,"latitude":35.68,"longitude":139.65}"#, 300).is_none());
        assert!(parse_ipwho(r#"{"success":true,"latitude":0,"longitude":0,"city":"Nowhere"}"#, 300).is_none());

        let geojs_raw = r#"{"ip":"2001:db8::1","country":"United Kingdom","region":"England","city":"London","latitude":"51.5074","longitude":"0.0"}"#;
        let geojs = parse_geojs(geojs_raw, 400).expect("should parse geojs");
        assert_eq!(geojs.latitude, Some(51.51));
        assert_eq!(geojs.longitude, Some(0.0));
        assert_eq!(geojs.city, "London");
        assert_eq!(geojs.source, "geojs");
        assert!(!serde_json::to_string(&geojs).unwrap().contains("2001:db8::1"));

        // Malformed inputs safely return None
        assert!(parse_bilibili("not-json", 1).is_none());
        assert!(parse_ip9("{truncated", 1).is_none());
        assert!(parse_tencent("[]", 1).is_none());
        assert!(parse_ipwho("<html>502</html>", 1).is_none());
        assert!(parse_geojs("", 1).is_none());
    }

    #[test]
    fn place_text_sanitizer_and_chain_routing_respect_domestic_priority() {
        assert_eq!(clean_place_text("203.0.113.10"), "");
        assert_eq!(clean_place_text("2001:db8::1"), "");
        assert_eq!(clean_place_text("null"), "");
        assert_eq!(clean_place_text("未知"), "");
        assert_eq!(clean_place_text("  南京\n "), "南京");

        let mut calls: Vec<(String, bool)> = Vec::new();
        let res = fetch_location_with(
            |url, no_proxy| {
                calls.push((url.to_string(), no_proxy));
                if url == URL_TENCENT {
                    Some(r#"{"ret":0,"country":"中国","province":"江苏省","city":"南京市"}"#.to_string())
                } else {
                    None
                }
            },
            || 1_796_684_800_000,
        );
        assert!(res.ok);
        assert_eq!(res.source, "tencent");
        assert_eq!(res.city, "南京市");
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|(_, no_proxy)| *no_proxy));

        let mut overseas_calls: Vec<(String, bool)> = Vec::new();
        let overseas = fetch_location_with(
            |url, no_proxy| {
                overseas_calls.push((url.to_string(), no_proxy));
                if url == URL_GEOJS {
                    Some(r#"{"country":"Japan","region":"Tokyo","city":"Tokyo","latitude":"35.681","longitude":"139.767"}"#.to_string())
                } else {
                    None
                }
            },
            || 1_796_684_800_000,
        );
        assert!(overseas.ok);
        assert_eq!(overseas.source, "geojs");
        assert_eq!(overseas.latitude, Some(35.68));
        assert_eq!(overseas.longitude, Some(139.77));
        assert_eq!(overseas_calls.len(), 5);
        assert!(overseas_calls[0].1 && overseas_calls[1].1 && overseas_calls[2].1);
        assert!(!overseas_calls[3].1 && !overseas_calls[4].1);

        let failed = fetch_location_with(|_, _| None, || 1_796_684_800_000);
        assert!(!failed.ok);
        assert_eq!(failed.latitude, None);
        assert_eq!(failed.longitude, None);
        assert_eq!(failed.city, "");
        assert_eq!(failed.region, "");
        assert_eq!(failed.country, "");
        assert_eq!(failed.source, "");
        assert_eq!(failed.fetched_at_ms, 1_796_684_800_000);
        assert!(failed.error.as_deref().is_some_and(|s| !s.is_empty()));
    }

    #[test]
    fn parse_json_strips_bom_with_whitespace_and_rejects_intranet_placeholders() {
        let bom_with_spaces = "\u{FEFF}   \n{\"code\":0,\"data\":{\"country\":\"中国\",\"province\":\"江苏\",\"city\":\"南京\",\"latitude\":\"32.06\",\"longitude\":\"118.8\"}}";
        let parsed = parse_bilibili(bom_with_spaces, 500).expect("should strip BOM and spaces");
        assert_eq!(parsed.city, "南京");
        assert_eq!(parsed.latitude, Some(32.06));
        assert_eq!(parsed.longitude, Some(118.8));

        let spaces_then_bom_then_spaces =
            "  \u{FEFF}  {\"ret\":0,\"country\":\"中国\",\"province\":\"浙江省\",\"city\":\"杭州市\"}";
        let tencent = parse_tencent(spaces_then_bom_then_spaces, 600)
            .expect("should strip whitespace around BOM");
        assert_eq!(tencent.city, "杭州市");

        for placeholder in [
            "内网",
            "内网IP",
            "内网ip",
            "未知",
            "本机地址",
            "保留地址",
            "局域网",
            "localhost",
            "undefined",
            "南京 2001:db8::1",
            "南京2001:db8::1",
            "[::1]",
            "fe80::1%eth0",
            "::ffff:203.0.113.10",
        ] {
            assert_eq!(
                clean_place_text(placeholder),
                "",
                "placeholder or IPv6 should be rejected: {placeholder}"
            );
        }

        // Near-zero coordinates that round to (0.0, 0.0) without domestic CJK city must be rejected
        let near_zero = r#"{"success":true,"country":"US","region":"CA","city":"Nowhere","latitude":0.001,"longitude":0.001}"#;
        assert!(parse_ipwho(near_zero, 700).is_none());
    }

    #[test]
    fn total_budget_tightens_max_time_and_converges_early() {
        use std::cell::Cell;

        assert_eq!(compute_curl_max_time_secs(9_500), Some(3));
        assert_eq!(compute_curl_max_time_secs(2_001), Some(3));
        assert_eq!(compute_curl_max_time_secs(2_000), Some(2));
        assert_eq!(compute_curl_max_time_secs(1_001), Some(2));
        assert_eq!(compute_curl_max_time_secs(1_000), Some(1));
        assert_eq!(compute_curl_max_time_secs(800), Some(1));
        assert_eq!(compute_curl_max_time_secs(799), None);
        assert_eq!(compute_curl_max_time_secs(0), None);

        // Exhausting total budget stops probing remaining tiers and clamps final max-time dynamically
        let elapsed = Cell::new(0u64);
        let mut calls: Vec<(&'static str, bool, u64)> = Vec::new();
        let failed = fetch_location_with_budget(
            |url, no_proxy, max_time_secs| {
                let tag = match url {
                    URL_BILIBILI => SOURCE_BILIBILI,
                    URL_IP9 => SOURCE_IP9,
                    URL_TENCENT => SOURCE_TENCENT,
                    URL_IPWHO => SOURCE_IPWHO,
                    _ => SOURCE_GEOJS,
                };
                calls.push((tag, no_proxy, max_time_secs));
                let next_elapsed = match calls.len() {
                    1 => 3_000,
                    2 => 8_000, // remaining = 1500ms -> next max_time_secs must tighten to 2s
                    _ => 9_000, // remaining = 500ms < 800ms -> must stop before overseas tiers
                };
                elapsed.set(next_elapsed);
                None
            },
            || 1_796_684_800_000,
            || elapsed.get(),
            TOTAL_BUDGET_MS,
        );
        assert!(!failed.ok);
        assert_eq!(
            calls,
            vec![
                (SOURCE_BILIBILI, true, 3),
                (SOURCE_IP9, true, 3),
                (SOURCE_TENCENT, true, 2),
            ]
        );

        // When Tier 1 yields a domestic city fallback and remaining budget drops below 800ms,
        // converge immediately and return the staged domestic result instead of failing.
        let elapsed_fallback = Cell::new(0u64);
        let mut fallback_calls = 0usize;
        let converged = fetch_location_with_budget(
            |url, _, _| {
                fallback_calls += 1;
                elapsed_fallback.set(8_800); // remaining = 700ms < 800ms
                if url == URL_BILIBILI {
                    Some(
                        r#"{"code":0,"data":{"country":"中国","province":"江苏","city":"南京","latitude":"0","longitude":"0"}}"#
                            .to_string(),
                    )
                } else {
                    None
                }
            },
            || 1_796_684_800_000,
            || elapsed_fallback.get(),
            TOTAL_BUDGET_MS,
        );
        assert!(converged.ok);
        assert_eq!(fallback_calls, 1);
        assert_eq!(converged.source, SOURCE_BILIBILI);
        assert_eq!(converged.city, "南京");
        assert_eq!(converged.latitude, None);
        assert_eq!(converged.longitude, None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn singleflight_coalesces_concurrent_calls_and_clears_slot() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let slot: Arc<InFlightGeoSlot> = Arc::new(StdMutex::new(None));
        let invocations = Arc::new(AtomicUsize::new(0));

        let make_probe = |counter: Arc<AtomicUsize>, city: &'static str| {
            move || {
                counter.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(80));
                SolarGeoResult::success(
                    Some(32.06),
                    Some(118.8),
                    city.to_string(),
                    "江苏".to_string(),
                    "中国".to_string(),
                    SOURCE_BILIBILI,
                    1_796_684_800_000,
                )
            }
        };

        let s1 = Arc::clone(&slot);
        let c1 = Arc::clone(&invocations);
        let s2 = Arc::clone(&slot);
        let c2 = Arc::clone(&invocations);

        let (r1, r2) = tokio::join!(
            run_singleflight_with(s1, make_probe(c1, "南京")),
            run_singleflight_with(s2, make_probe(c2, "杭州")),
        );

        assert!(r1.ok && r2.ok);
        assert_eq!(r1, r2);
        assert_eq!(invocations.load(Ordering::SeqCst), 1);

        let r3 = run_singleflight_with(
            Arc::clone(&slot),
            make_probe(Arc::clone(&invocations), "苏州"),
        )
        .await;
        assert!(r3.ok);
        assert_eq!(r3.city, "苏州");
        assert_eq!(invocations.load(Ordering::SeqCst), 2);
    }
}
