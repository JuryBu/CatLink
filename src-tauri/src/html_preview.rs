use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;
use tauri::http::{Request, Response, StatusCode, header};

pub const PREVIEW_PROTOCOL_SCHEME: &str = "catlink-preview";
pub const MAX_PREVIEW_ENTRIES: usize = 8;
pub const MAX_PREVIEW_HTML_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PREVIEW_TOTAL_BYTES: usize = 48 * 1024 * 1024;
pub const PREVIEW_TTL: Duration = Duration::from_secs(5 * 60);

const PREVIEW_PATH_PREFIX: &str = "/preview/";
const MAX_PREVIEW_URI_LEN: usize = 2048;
const MAX_PREVIEW_FILENAME_CHARS: usize = 180;

pub const PREVIEW_CSP: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src data: blob:; worker-src blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*;";

pub const PREVIEW_CSP_ALLOW_HTTPS: &str = "default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob: data:; style-src 'self' 'unsafe-inline' https: data: blob:; img-src 'self' https: data: blob:; font-src 'self' https: data: blob:; media-src 'self' https: data: blob:; connect-src https: data: blob:; worker-src blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*;";

static PREVIEW_ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RegisteredHtmlPreview {
    pub id: String,
    pub url: String,
}

struct PreviewEntry {
    html: Arc<[u8]>,
    #[allow(dead_code)]
    filename: Option<String>,
    allow_external_https: bool,
    last_accessed_at: Instant,
    seq: u64,
}

#[derive(Default)]
struct HtmlPreviewInner {
    entries: HashMap<String, PreviewEntry>,
    next_seq: u64,
}

impl HtmlPreviewInner {
    fn total_bytes(&self) -> usize {
        self.entries
            .values()
            .fold(0usize, |acc, entry| acc.saturating_add(entry.html.len()))
    }
}

/// Thread-safe, bounded, memory-only HTML preview store backing the isolated
/// `catlink-preview` custom URI scheme protocol. Never persists HTML to disk.
pub struct HtmlPreviewStore {
    inner: Mutex<HtmlPreviewInner>,
    max_entries: usize,
    max_bytes: usize,
    max_total_bytes: usize,
    ttl: Duration,
}

impl Default for HtmlPreviewStore {
    fn default() -> Self {
        Self::with_total_limit(
            MAX_PREVIEW_ENTRIES,
            MAX_PREVIEW_HTML_BYTES,
            MAX_PREVIEW_TOTAL_BYTES,
            PREVIEW_TTL,
        )
    }
}

impl HtmlPreviewStore {
    pub fn with_limits(max_entries: usize, max_bytes: usize, ttl: Duration) -> Self {
        Self::with_total_limit(
            max_entries,
            max_bytes,
            MAX_PREVIEW_TOTAL_BYTES.max(max_bytes),
            ttl,
        )
    }

    pub fn with_total_limit(
        max_entries: usize,
        max_bytes: usize,
        max_total_bytes: usize,
        ttl: Duration,
    ) -> Self {
        Self {
            inner: Mutex::new(HtmlPreviewInner::default()),
            max_entries: max_entries.max(1),
            max_bytes,
            max_total_bytes,
            ttl,
        }
    }

    pub fn register(
        &self,
        html: String,
        filename: Option<String>,
    ) -> Result<RegisteredHtmlPreview, String> {
        self.register_at_with_options(html, filename, false, Instant::now())
    }

    pub fn register_with_options(
        &self,
        html: String,
        filename: Option<String>,
        allow_external_https: bool,
    ) -> Result<RegisteredHtmlPreview, String> {
        self.register_at_with_options(html, filename, allow_external_https, Instant::now())
    }

    #[allow(dead_code)]
    pub(crate) fn register_at(
        &self,
        html: String,
        filename: Option<String>,
        now: Instant,
    ) -> Result<RegisteredHtmlPreview, String> {
        self.register_at_with_options(html, filename, false, now)
    }

    pub(crate) fn register_at_with_options(
        &self,
        html: String,
        filename: Option<String>,
        allow_external_https: bool,
        now: Instant,
    ) -> Result<RegisteredHtmlPreview, String> {
        let new_len = html.len();
        let effective_single_limit = self.max_bytes.min(self.max_total_bytes);
        if new_len > effective_single_limit {
            return Err(format!(
                "HTML 预览体积超过上限（{} 字节，最大允许 {} 字节）",
                new_len, effective_single_limit
            ));
        }

        let html_bytes: Arc<[u8]> = Arc::from(html.into_bytes());

        let clean_filename = sanitize_preview_filename(filename);

        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .entries
            .retain(|_, entry| now.saturating_duration_since(entry.last_accessed_at) < self.ttl);

        while inner.entries.len() >= self.max_entries
            || inner.total_bytes().saturating_add(new_len) > self.max_total_bytes
        {
            let oldest_id = inner
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.seq)
                .map(|(k, _)| k.clone());
            if let Some(key) = oldest_id {
                inner.entries.remove(&key);
            } else {
                break;
            }
        }

        let mut id = generate_preview_id(new_len);
        while inner.entries.contains_key(&id) {
            id = generate_preview_id(new_len);
        }

        inner.next_seq = inner.next_seq.wrapping_add(1);
        let seq = inner.next_seq;
        inner.entries.insert(
            id.clone(),
            PreviewEntry {
                html: html_bytes,
                filename: clean_filename,
                allow_external_https,
                last_accessed_at: now,
                seq,
            },
        );

        let url = build_preview_url(&id);
        Ok(RegisteredHtmlPreview { id, url })
    }

    pub fn revoke(&self, id: &str) -> bool {
        if !is_valid_preview_id(id) {
            return false;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.entries.remove(id).is_some()
    }

    #[allow(dead_code)]
    pub(crate) fn get_at(&self, id: &str, now: Instant) -> Option<Arc<[u8]>> {
        self.get_entry_at(id, now).map(|(bytes, _)| bytes)
    }

    pub(crate) fn get_entry_at(&self, id: &str, now: Instant) -> Option<(Arc<[u8]>, bool)> {
        if !is_valid_preview_id(id) {
            return None;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.entries.get_mut(id) {
            if now.saturating_duration_since(entry.last_accessed_at) < self.ttl {
                // Sliding TTL renewal so fullscreen/source toggles after 5 minutes of active viewing never 404
                entry.last_accessed_at = now;
                return Some((Arc::clone(&entry.html), entry.allow_external_https));
            }
        }
        inner.entries.remove(id);
        None
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.entries.len()
    }

    #[cfg(test)]
    pub(crate) fn total_bytes(&self) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.total_bytes()
    }
}

pub fn build_preview_url(id: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://{PREVIEW_PROTOCOL_SCHEME}.localhost/preview/{id}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{PREVIEW_PROTOCOL_SCHEME}://localhost/preview/{id}")
    }
}

pub fn is_valid_preview_id(id: &str) -> bool {
    (16..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn sanitize_preview_filename(filename: Option<String>) -> Option<String> {
    let raw = filename?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_PREVIEW_FILENAME_CHARS)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn os_random_u64(salt: u64) -> u64 {
    let state = RandomState::new();
    let mut hasher = state.build_hasher();
    hasher.write_u64(salt);
    hasher.finish()
}

fn generate_preview_id(payload_len: usize) -> String {
    let seq = PREVIEW_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let r1 = os_random_u64(seq);
    let r2 = os_random_u64(seq ^ 0x9e37_79b9_7f4a_7c15);
    let r3 = os_random_u64(r1 ^ r2);
    let stack_addr = (&seq as *const u64) as usize;

    let mut hasher = Sha256::new();
    hasher.update(b"catlink-html-preview-v1:");
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(pid.to_le_bytes());
    hasher.update(payload_len.to_le_bytes());
    hasher.update(stack_addr.to_le_bytes());
    hasher.update(r1.to_le_bytes());
    hasher.update(r2.to_le_bytes());
    hasher.update(r3.to_le_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..16])
}

fn is_valid_preview_authority(scheme: &str, authority: &str) -> bool {
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('[')
        || authority.contains(']')
    {
        return false;
    }
    let host = match authority.split_once(':') {
        Some((h, port_str)) => {
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            match port_str.parse::<u16>() {
                Ok(port) if port > 0 => h,
                _ => return false,
            }
        }
        None => authority,
    };

    if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
        host.eq_ignore_ascii_case("catlink-preview.localhost")
    } else if scheme.eq_ignore_ascii_case(PREVIEW_PROTOCOL_SCHEME) {
        host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("catlink-preview.localhost")
    } else {
        false
    }
}

fn extract_preview_path(uri: &str) -> Option<&str> {
    let trimmed = uri.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_PREVIEW_URI_LEN
        || trimmed
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || b == b'\\')
    {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next()?;
    if let Some((scheme, rest)) = without_query.split_once("://") {
        let slash_idx = rest.find('/')?;
        let authority = &rest[..slash_idx];
        if !is_valid_preview_authority(scheme, authority) {
            return None;
        }
        Some(&rest[slash_idx..])
    } else if without_query.starts_with('/') && !without_query.starts_with("//") {
        Some(without_query)
    } else {
        None
    }
}

fn build_text_response(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn build_html_response_with_policy(body: Vec<u8>, allow_external_https: bool) -> Response<Vec<u8>> {
    let csp = if allow_external_https {
        PREVIEW_CSP_ALLOW_HTTPS
    } else {
        PREVIEW_CSP
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .body(body)
        .unwrap_or_else(|_| {
            build_text_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to build preview response",
            )
        })
}

pub fn handle_preview_protocol_request(uri: &str, store: &HtmlPreviewStore) -> Response<Vec<u8>> {
    handle_preview_protocol_request_at(uri, store, Instant::now())
}

pub(crate) fn handle_preview_protocol_request_at(
    uri: &str,
    store: &HtmlPreviewStore,
    now: Instant,
) -> Response<Vec<u8>> {
    handle_preview_request_inner(uri, store, now, true)
}

fn handle_preview_request_inner(
    uri: &str,
    store: &HtmlPreviewStore,
    now: Instant,
    include_body: bool,
) -> Response<Vec<u8>> {
    let Some(path) = extract_preview_path(uri) else {
        let mut resp = build_text_response(StatusCode::BAD_REQUEST, "Invalid preview request URI");
        if !include_body {
            resp.body_mut().clear();
        }
        return resp;
    };
    let Some(raw_id) = path.strip_prefix(PREVIEW_PATH_PREFIX) else {
        let mut resp = build_text_response(StatusCode::NOT_FOUND, "Preview route not found");
        if !include_body {
            resp.body_mut().clear();
        }
        return resp;
    };
    if !is_valid_preview_id(raw_id) {
        let mut resp = build_text_response(StatusCode::BAD_REQUEST, "Invalid preview id");
        if !include_body {
            resp.body_mut().clear();
        }
        return resp;
    }
    match store.get_entry_at(raw_id, now) {
        Some((html_bytes, allow_external_https)) => {
            let body = if include_body {
                html_bytes.as_ref().to_vec()
            } else {
                Vec::new()
            };
            build_html_response_with_policy(body, allow_external_https)
        }
        None => {
            let mut resp =
                build_text_response(StatusCode::NOT_FOUND, "Preview not found or expired");
            if !include_body {
                resp.body_mut().clear();
            }
            resp
        }
    }
}

pub fn handle_preview_http_request(
    request: &Request<Vec<u8>>,
    store: &HtmlPreviewStore,
) -> Response<Vec<u8>> {
    let uri = request.uri().to_string();
    match request.method().as_str() {
        "GET" => handle_preview_request_inner(&uri, store, Instant::now(), true),
        "HEAD" => handle_preview_request_inner(&uri, store, Instant::now(), false),
        _ => build_text_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    }
}

#[tauri::command]
pub fn register_html_preview(
    html: String,
    filename: Option<String>,
    allow_external_https: Option<bool>,
    state: State<'_, HtmlPreviewStore>,
) -> Result<RegisteredHtmlPreview, String> {
    state.register_with_options(html, filename, allow_external_https.unwrap_or(false))
}

#[tauri::command]
pub fn revoke_html_preview(id: String, state: State<'_, HtmlPreviewStore>) -> bool {
    state.revoke(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_and_serve_html_with_isolated_security_headers() {
        let store = HtmlPreviewStore::default();
        let html = "<!doctype html><html><body><canvas id='gl'></canvas><script>console.log('ok')</script></body></html>";
        let registered = store
            .register(html.to_string(), Some("showcase_3d.html".to_string()))
            .expect("should register html preview");

        assert!(is_valid_preview_id(&registered.id));
        assert_eq!(registered.id.len(), 32);
        assert_eq!(registered.url, build_preview_url(&registered.id));
        assert_eq!(store.len(), 1);

        #[cfg(target_os = "windows")]
        assert_eq!(
            registered.url,
            format!("http://catlink-preview.localhost/preview/{}", registered.id)
        );
        #[cfg(not(target_os = "windows"))]
        assert_eq!(
            registered.url,
            format!("catlink-preview://localhost/preview/{}", registered.id)
        );

        let resp = handle_preview_protocol_request(&registered.url, &store);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.body().as_slice(), html.as_bytes());
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            resp.headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp.headers()
                .get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
        let csp = resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("CSP header must exist");
        assert_eq!(csp, PREVIEW_CSP);
        assert!(csp.contains("script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:;"));
        assert!(csp.contains("connect-src data: blob:;"));
        assert!(csp.contains("worker-src blob: data:;"));
        assert!(csp.contains("object-src 'none';"));
        assert!(csp.contains("base-uri 'none';"));
        assert!(csp.contains("form-action 'none';"));
        assert!(csp.contains(
            "frame-ancestors 'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*;"
        ));
        let connect_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("connect-src "))
            .expect("connect-src directive must exist");
        assert_eq!(connect_src, "connect-src data: blob:");
        assert!(!connect_src.contains("http:"));
        assert!(!connect_src.contains("https:"));
        assert!(!connect_src.contains("ws:"));
        assert!(!connect_src.contains("wss:"));
        assert!(!connect_src.contains("ipc.localhost"));
        assert!(!connect_src.contains("'self'"));

        // Shared Arc<[u8]> backing avoids copying stored HTML under the mutex
        let now = Instant::now();
        let cached_a = store
            .get_at(&registered.id, now)
            .expect("cached entry should exist");
        let cached_b = store
            .get_at(&registered.id, now)
            .expect("cached entry should still exist");
        assert!(Arc::ptr_eq(&cached_a, &cached_b));
        assert_eq!(cached_a.as_ref(), html.as_bytes());

        // Cross-platform URI variants with query/fragment should also resolve cleanly
        let alt_uri = format!(
            "catlink-preview://localhost/preview/{}?v=2#stage",
            registered.id
        );
        let alt_resp = handle_preview_protocol_request(&alt_uri, &store);
        assert_eq!(alt_resp.status(), StatusCode::OK);
        assert_eq!(alt_resp.body().as_slice(), html.as_bytes());

        // Revoking removes entry immediately and subsequent reads return 404
        assert!(store.revoke(&registered.id));
        assert!(!store.revoke(&registered.id));
        assert_eq!(store.len(), 0);
        let after_revoke = handle_preview_protocol_request(&registered.url, &store);
        assert_eq!(after_revoke.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            after_revoke
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
    }

    #[test]
    fn rejects_payload_exceeding_32_mib_limit() {
        let store = HtmlPreviewStore::default();
        let existing = store
            .register("<h1>ok</h1>".to_string(), None)
            .expect("small html should succeed");

        let oversized = "a".repeat(MAX_PREVIEW_HTML_BYTES + 1);
        let err = store
            .register(oversized, Some("huge.html".to_string()))
            .expect_err("payload above 32 MiB must be rejected");
        assert!(err.contains("超过上限"));
        assert_eq!(store.len(), 1);
        assert_eq!(
            handle_preview_protocol_request(&existing.url, &store).status(),
            StatusCode::OK
        );
    }

    #[test]
    fn evicts_oldest_entry_beyond_8_entry_capacity() {
        let store = HtmlPreviewStore::default();
        let mut ids = Vec::new();
        for idx in 0..(MAX_PREVIEW_ENTRIES + 3) {
            let reg = store
                .register(format!("<p>doc-{idx}</p>"), Some(format!("doc-{idx}.html")))
                .expect("registration should succeed");
            ids.push(reg);
        }

        assert_eq!(store.len(), MAX_PREVIEW_ENTRIES);

        // Oldest 3 entries must have been evicted
        for evicted in &ids[..3] {
            let resp = handle_preview_protocol_request(&evicted.url, &store);
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        }

        // Most recent 8 entries must still be served with exact payload
        for (offset, kept) in ids[3..].iter().enumerate() {
            let expected_idx = offset + 3;
            let resp = handle_preview_protocol_request(&kept.url, &store);
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(
                resp.body().as_slice(),
                format!("<p>doc-{expected_idx}</p>").as_bytes()
            );
        }
    }

    #[test]
    fn expires_entries_after_5_minute_idle_ttl_with_sliding_renewal() {
        let store = HtmlPreviewStore::default();
        let t0 = Instant::now();
        let reg = store
            .register_at("<h1>ttl</h1>".to_string(), None, t0)
            .expect("should register at t0");

        // Active read right before expiry slides TTL forward
        let t1 = t0 + PREVIEW_TTL - Duration::from_secs(1);
        let before_expiry = handle_preview_protocol_request_at(&reg.url, &store, t1);
        assert_eq!(before_expiry.status(), StatusCode::OK);

        // Still valid right after original t0 + PREVIEW_TTL because t1 refreshed the sliding window
        let after_original = handle_preview_protocol_request_at(&reg.url, &store, t0 + PREVIEW_TTL + Duration::from_secs(10));
        assert_eq!(after_original.status(), StatusCode::OK);

        // Idle beyond full PREVIEW_TTL after last access expires cleanly
        let last_hit = t0 + PREVIEW_TTL + Duration::from_secs(10);
        let at_expiry = handle_preview_protocol_request_at(&reg.url, &store, last_hit + PREVIEW_TTL);
        assert_eq!(at_expiry.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            at_expiry
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(store.len(), 0);
    }

    #[test]
    fn allow_external_https_opt_in_relaxes_https_only_while_blocking_http_and_ipc() {
        let store = HtmlPreviewStore::default();
        let reg = store
            .register_with_options("<h1>cdn</h1>".to_string(), Some("cdn.html".to_string()), true)
            .expect("should register opt-in external https preview");

        let resp = handle_preview_protocol_request(&reg.url, &store);
        assert_eq!(resp.status(), StatusCode::OK);
        let csp = resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("CSP header must exist");
        assert_eq!(csp, PREVIEW_CSP_ALLOW_HTTPS);
        assert!(csp.contains("script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob: data:;"));
        assert!(csp.contains("connect-src https: data: blob:;"));
        assert!(csp.contains("object-src 'none';"));
        assert!(csp.contains("base-uri 'none';"));
        assert!(csp.contains("form-action 'none';"));
        let connect_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("connect-src "))
            .expect("connect-src directive must exist");
        assert!(!connect_src.contains("http:"));
        assert!(!connect_src.contains("ws:"));
        assert!(!connect_src.contains("wss:"));
        assert!(!connect_src.contains("ipc.localhost"));
    }

    #[test]
    fn evicts_oldest_entries_when_total_bytes_budget_exceeded() {
        assert_eq!(MAX_PREVIEW_TOTAL_BYTES, 48 * 1024 * 1024);
        assert!(MAX_PREVIEW_TOTAL_BYTES >= MAX_PREVIEW_HTML_BYTES);

        // Scaled budget matching 8 entries / 32 single-entry cap / 48 total cap
        let store = HtmlPreviewStore::with_total_limit(8, 32, 48, PREVIEW_TTL);

        let doc1 = store
            .register("1".repeat(20), Some("doc1.html".to_string()))
            .expect("doc1 should fit");
        let doc2 = store
            .register("2".repeat(20), Some("doc2.html".to_string()))
            .expect("doc2 should fit");
        assert_eq!(store.len(), 2);
        assert_eq!(store.total_bytes(), 40);

        // Inserting 20 more bytes exceeds 48-byte total budget => evicts oldest (doc1)
        let doc3 = store
            .register("3".repeat(20), Some("doc3.html".to_string()))
            .expect("doc3 should evict doc1");
        assert_eq!(store.len(), 2);
        assert_eq!(store.total_bytes(), 40);
        assert_eq!(
            handle_preview_protocol_request(&doc1.url, &store).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            handle_preview_protocol_request(&doc2.url, &store).status(),
            StatusCode::OK
        );
        assert_eq!(
            handle_preview_protocol_request(&doc3.url, &store).status(),
            StatusCode::OK
        );

        // Inserting 32-byte payload requires evicting both doc2 and doc3 (20 + 32 > 48)
        let doc4 = store
            .register("4".repeat(32), Some("doc4.html".to_string()))
            .expect("doc4 should evict doc2 and doc3");
        assert_eq!(store.len(), 1);
        assert_eq!(store.total_bytes(), 32);
        assert_eq!(
            handle_preview_protocol_request(&doc2.url, &store).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            handle_preview_protocol_request(&doc3.url, &store).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            handle_preview_protocol_request(&doc4.url, &store).status(),
            StatusCode::OK
        );

        // 16-byte payload fits right on the 48-byte ceiling without evicting doc4
        let doc5 = store
            .register("5".repeat(16), Some("doc5.html".to_string()))
            .expect("doc5 should fit alongside doc4");
        assert_eq!(store.len(), 2);
        assert_eq!(store.total_bytes(), 48);
        assert_eq!(
            handle_preview_protocol_request(&doc4.url, &store).status(),
            StatusCode::OK
        );
        assert_eq!(
            handle_preview_protocol_request(&doc5.url, &store).status(),
            StatusCode::OK
        );

        // Single payload above 32-byte cap is rejected without evicting existing entries
        let err = store
            .register("x".repeat(33), Some("too-big.html".to_string()))
            .expect_err("payload above single limit must fail");
        assert!(err.contains("超过上限"));
        assert_eq!(store.len(), 2);
        assert_eq!(store.total_bytes(), 48);
    }

    #[test]
    fn rejects_untrusted_hosts_and_malformed_authorities_with_400() {
        let store = HtmlPreviewStore::default();
        let reg = store
            .register("<h1>host-guard</h1>".to_string(), None)
            .expect("should register");

        let allowed_uris = [
            format!("http://catlink-preview.localhost/preview/{}", reg.id),
            format!("https://CATLINK-PREVIEW.LOCALHOST/preview/{}", reg.id),
            format!("http://catlink-preview.localhost:80/preview/{}", reg.id),
            format!("catlink-preview://localhost/preview/{}", reg.id),
            format!(
                "catlink-preview://catlink-preview.localhost/preview/{}",
                reg.id
            ),
            format!("/preview/{}", reg.id),
        ];
        for allowed in allowed_uris {
            let resp = handle_preview_protocol_request(&allowed, &store);
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "expected allowed URI to return 200: {allowed}"
            );
            assert_eq!(resp.body().as_slice(), b"<h1>host-guard</h1>");
        }

        let bad_host_uris = [
            format!("http://evil.com/preview/{}", reg.id),
            format!("https://evil.com/preview/{}", reg.id),
            format!("http://localhost/preview/{}", reg.id),
            format!("http://tauri.localhost/preview/{}", reg.id),
            format!("http://catlink-preview.localhost.evil.com/preview/{}", reg.id),
            format!("http://catlink-preview.localhost@evil.com/preview/{}", reg.id),
            format!("http://user@catlink-preview.localhost/preview/{}", reg.id),
            format!("http://catlink-preview.localhost:0/preview/{}", reg.id),
            format!("http://catlink-preview.localhost:/preview/{}", reg.id),
            format!("http://catlink-preview.localhost:abc/preview/{}", reg.id),
            format!("http://catlink-preview.localhost:99999/preview/{}", reg.id),
            format!("catlink-preview://evil.com/preview/{}", reg.id),
            format!("catlink-preview://tauri.localhost/preview/{}", reg.id),
            format!("//evil.com/preview/{}", reg.id),
        ];
        for bad in bad_host_uris {
            let resp = handle_preview_protocol_request(&bad, &store);
            assert_eq!(
                resp.status(),
                StatusCode::BAD_REQUEST,
                "expected untrusted host URI to return 400: {bad}"
            );
            assert_eq!(
                resp.headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok()),
                Some("text/plain; charset=utf-8")
            );
            assert!(resp.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
        }
    }

    #[test]
    fn rejects_invalid_ids_and_unknown_routes_and_non_get_methods() {
        let store = HtmlPreviewStore::default();
        let reg = store
            .register("<h1>safe</h1>".to_string(), None)
            .expect("should register");

        // Unknown but syntactically valid ID => 404 plain text
        let missing_id = "0".repeat(32);
        let missing = handle_preview_protocol_request(
            &format!("http://catlink-preview.localhost/preview/{missing_id}"),
            &store,
        );
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            missing
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );

        // Non-preview path => 404 plain text
        let favicon =
            handle_preview_protocol_request("http://catlink-preview.localhost/favicon.ico", &store);
        assert_eq!(favicon.status(), StatusCode::NOT_FOUND);

        // Illegal / traversal / malformed IDs => 400 plain text
        let bad_uris = [
            "http://catlink-preview.localhost/preview/",
            "http://catlink-preview.localhost/preview/short",
            "http://catlink-preview.localhost/preview/../etc/passwd",
            "http://catlink-preview.localhost/preview/0123456789abcdef%2f0123456789abcdef",
            "http://catlink-preview.localhost/preview/0123456789ABCDEF0123456789ABCDEF",
            "http://catlink-preview.localhost/preview/0123456789abcdef0123456789abcdef/nested",
            "http://catlink-preview.localhost/preview/0123456789abcdef!@#$%^&*()123456",
            "http://catlink-preview.localhost/preview/0123456789abcdef\\bad",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ];
        for bad in bad_uris {
            let resp = handle_preview_protocol_request(bad, &store);
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "failed for URI: {bad}");
            assert_eq!(
                resp.headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok()),
                Some("text/plain; charset=utf-8")
            );
            assert!(resp.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
        }

        // Revoke rejects invalid IDs without affecting valid entries
        assert!(!store.revoke("../bad"));
        assert!(!store.revoke(""));
        assert_eq!(store.len(), 1);

        // HTTP wrapper supports GET, HEAD (empty body), and rejects POST with 405
        let get_req = Request::builder()
            .method("GET")
            .uri(reg.url.as_str())
            .body(Vec::new())
            .expect("valid GET request");
        let get_resp = handle_preview_http_request(&get_req, &store);
        assert_eq!(get_resp.status(), StatusCode::OK);
        assert_eq!(get_resp.body().as_slice(), b"<h1>safe</h1>");

        let head_req = Request::builder()
            .method("HEAD")
            .uri(reg.url.as_str())
            .body(Vec::new())
            .expect("valid HEAD request");
        let head_resp = handle_preview_http_request(&head_req, &store);
        assert_eq!(head_resp.status(), StatusCode::OK);
        assert!(head_resp.body().is_empty());
        assert_eq!(
            head_resp
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some(PREVIEW_CSP)
        );

        let post_req = Request::builder()
            .method("POST")
            .uri(reg.url.as_str())
            .body(Vec::new())
            .expect("valid POST request");
        let post_resp = handle_preview_http_request(&post_req, &store);
        assert_eq!(post_resp.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[test]
    fn generated_preview_ids_are_unique_and_high_entropy_hex() {
        let store = HtmlPreviewStore::with_limits(64, MAX_PREVIEW_HTML_BYTES, PREVIEW_TTL);
        let mut seen = std::collections::HashSet::new();
        for _ in 0..32 {
            let reg = store
                .register("<html></html>".to_string(), None)
                .expect("should register");
            assert!(is_valid_preview_id(&reg.id));
            assert!(seen.insert(reg.id), "duplicate preview id generated");
        }
    }
}
