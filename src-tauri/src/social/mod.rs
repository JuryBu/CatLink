pub mod array_pass;
pub mod crypto;
pub mod store;
pub mod tenant_admin;
pub mod wire;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::{mpsc, Semaphore};
use tokio::task::AbortHandle;

use crypto::{
    canonical_dm_id, decode_device_migration_d1_uri, decode_friend_card_f1_bytes,
    decode_friend_card_f1_uri_raw, decode_recovery_code, decrypt_cbin_v2_file,
    decrypt_social_envelope, derive_account_identity, derive_dm_root_key, derive_safety_code,
    ed25519_pk_from_seed, encode_device_migration_d1, encode_friend_card_f1, encode_recovery_code,
    encrypt_cbin_v2, encrypt_social_envelope, hex_to_array, random_bytes, random_hex,
    sign_device_cert, sign_device_revocation_notice, unwrap_epoch_key_v2, verify_device_cert,
    verify_device_revocation_notice, verify_public_topology_sig, AdmissionTicketInput,
    CardRelayEndpoint, DeviceCert, DeviceRevocationNotice, KeyWrapV2, SocialEnvelopeV2,
    CBIN_V2_DEFAULT_CHUNK_SIZE, CBIN_V2_MAX_PLAIN_BYTES, DEFAULT_RELAY_SNI,
    ENC_SCHEME_ACCOUNT_SYNC_V2, ENC_SCHEME_DM_E2EE_V2,
};
use store::{
    SocialStore, StoredAccount, StoredDevice, StoredFriend, StoredMediaCache,
    StoredMediaDescriptor, StoredMessage, StoredPendingEnvelope, StoredRelay, StoredRevokedDevice,
    SOCIAL_RETENTION_MS,
};
use wire::{
    now_ms, AccountAdmissionCert, AuthOkV2, BucketSummary, PublicTopology, RangeSyncReq,
    SocialAuthParams, SocialWirePool, StateTrackUpdate, TombstoneRecord, WireEvent,
    WireRelayEnvelope,
};

pub const SOCIAL_EVENT_NAME: &str = "catlink://social-event";
pub const OPEN_URI_EVENT_NAME: &str = "catlink://open-uri";
pub const SOCIAL_MEDIA_PROTOCOL_SCHEME: &str = "catlink-social-media";
const DEFAULT_TTL_SEC: u64 = 1_209_600; // 14 days
const DEFAULT_BUNDLE_TTL_SEC: u64 = 72 * 3600;
const MAX_AVATAR_BYTES: usize = 24 * 1024;
const MAX_FUTURE_SKEW_MS: i64 = 300_000;
const MAX_READ_RECEIPT_SKEW_MS: i64 = 60_000;
const MAX_SOCIAL_MEDIA_URI_LEN: usize = 2048;
const BG_NET_CONCURRENCY_LIMIT: usize = 16;

pub fn social_media_base_url() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "http://catlink-social-media.localhost"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "catlink-social-media://localhost"
    }
}

pub fn build_social_media_url(bundle_id: &str) -> String {
    format!("{}/{}", social_media_base_url(), bundle_id)
}

/// Strictly validate `bundle_id` before any filesystem join, cache lookup, or protocol serving:
/// only ASCII `[A-Za-z0-9_.-]`, length `4..=96`, no `..`, `/`, `\`, or leading/trailing `.`.
pub fn validate_safe_bundle_id(bundle_id: &str) -> Result<(), String> {
    if bundle_id.len() < 4 || bundle_id.len() > 96 {
        return Err("INVALID_BUNDLE_ID: 长度必须在 4..=96 字符之间".to_string());
    }
    if bundle_id.contains("..")
        || bundle_id.contains('/')
        || bundle_id.contains('\\')
        || bundle_id.starts_with('.')
        || bundle_id.ends_with('.')
    {
        return Err("INVALID_BUNDLE_ID: 包含非法路径字符".to_string());
    }
    if !bundle_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err("INVALID_BUNDLE_ID: 仅允许 [A-Za-z0-9_.-]".to_string());
    }
    Ok(())
}

pub(crate) fn build_social_event_payload(event: &str, data: Value) -> Value {
    json!({
        "type": event,
        "data": data,
    })
}

fn infer_attachment_kind(mime: &str, name: &str) -> &'static str {
    let m = mime.trim().to_ascii_lowercase();
    let lower_name = name.trim().to_ascii_lowercase();
    if m.starts_with("image/") && !m.contains("svg") {
        return "image";
    }
    if m.starts_with("audio/") {
        return "voice";
    }
    if [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"]
        .iter()
        .any(|ext| lower_name.ends_with(ext))
    {
        return "image";
    }
    if [".m4a", ".mp3", ".wav", ".ogg", ".opus", ".webm", ".aac"]
        .iter()
        .any(|ext| lower_name.ends_with(ext))
    {
        return "voice";
    }
    "file"
}

fn sanitize_inbound_avatar_b64(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("头像数据为空".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("svg") || lower.contains("html") || lower.contains("javascript") {
        return Err("不允许 SVG/HTML 类型的头像数据".to_string());
    }
    let (prefix_to_keep, b64_part) = if let Some(rest) = trimmed.strip_prefix("data:") {
        let Some((meta, payload)) = rest.split_once(',') else {
            return Err("头像 DataURL 格式无效".to_string());
        };
        let meta_lower = meta.trim().to_ascii_lowercase();
        let allowed_prefix = match meta_lower.as_str() {
            "image/webp;base64" => None,
            "image/png;base64" => Some("data:image/png;base64,"),
            "image/jpeg;base64" | "image/jpg;base64" => Some("data:image/jpeg;base64,"),
            "image/gif;base64" => Some("data:image/gif;base64,"),
            "image/avif;base64" => Some("data:image/avif;base64,"),
            _ => return Err("仅支持 WebP/PNG/JPEG/GIF/AVIF 位图头像".to_string()),
        };
        (allowed_prefix, payload.trim())
    } else {
        (None, trimmed)
    };

    if b64_part.len() > 40_000 {
        return Err("头像体积不能超过 24 KiB".to_string());
    }
    let decoded = B64_STD
        .decode(b64_part)
        .map_err(|_| "avatar_webp_b64 不是有效的 Base64".to_string())?;
    if decoded.is_empty() || decoded.len() > MAX_AVATAR_BYTES {
        return Err("头像体积不能超过 24 KiB".to_string());
    }
    // Sniff decoded head to reject SVG/HTML/XML/script smuggled as raw base64
    let head = String::from_utf8_lossy(&decoded[..decoded.len().min(64)])
        .trim_start()
        .to_ascii_lowercase();
    if head.starts_with("<svg")
        || head.starts_with("<?xml")
        || head.starts_with("<!doctype")
        || head.starts_with("<html")
        || head.starts_with("<script")
    {
        return Err("头像内容包含非法标记文本".to_string());
    }
    Ok(match prefix_to_keep {
        Some(pfx) => format!("{pfx}{b64_part}"),
        None => b64_part.to_string(),
    })
}

/// Strictly project remote or stored attachment descriptors into frontend-safe `meta.attachments[]`
/// (and optional `meta.voice`) with allow-listed fields only; NEVER exposes `file_key_b64`,
/// `base_nonce_hex`, `bundle_sha256`, or `data_b64`.
fn project_safe_attachments(raw_atts: &[Value]) -> (Vec<Value>, Option<Value>) {
    let mut safe_list = Vec::new();
    let mut voice_meta: Option<Value> = None;

    for raw in raw_atts {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let bundle_id = obj
            .get("bundle_id")
            .or_else(|| obj.get("file_id"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .unwrap_or("");
        if validate_safe_bundle_id(bundle_id).is_err() {
            continue;
        }
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("attachment.bin");
        let mime_type = obj
            .get("mime_type")
            .or_else(|| obj.get("mime"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream");
        let bytes = obj.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        let sha256 = obj
            .get("plain_sha256")
            .or_else(|| obj.get("sha256"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let kind = match obj.get("kind").and_then(|v| v.as_str()) {
            Some("image") => "image",
            Some("voice") => "voice",
            Some("sticker") => "sticker",
            Some("file") => "file",
            _ => infer_attachment_kind(mime_type, name),
        };
        let duration_ms = obj.get("duration_ms").and_then(|v| v.as_u64());
        let transcript = obj
            .get("transcript")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let url = build_social_media_url(bundle_id);

        let mut item = serde_json::Map::new();
        item.insert("file_id".to_string(), json!(bundle_id));
        item.insert("bundle_id".to_string(), json!(bundle_id));
        item.insert("name".to_string(), json!(name));
        item.insert("mime_type".to_string(), json!(mime_type));
        item.insert("bytes".to_string(), json!(bytes));
        if let Some(sha) = sha256 {
            item.insert("sha256".to_string(), json!(sha));
        }
        item.insert("kind".to_string(), json!(kind));
        item.insert("url".to_string(), json!(url));
        item.insert("preview_url".to_string(), json!(url));
        if let Some(dur) = duration_ms {
            item.insert("duration_ms".to_string(), json!(dur));
        }
        if let Some(tr) = transcript {
            item.insert("transcript".to_string(), json!(tr));
        }
        safe_list.push(Value::Object(item));

        if kind == "voice" && voice_meta.is_none() {
            let mut vmap = serde_json::Map::new();
            vmap.insert("file_id".to_string(), json!(bundle_id));
            vmap.insert("mime_type".to_string(), json!(mime_type));
            vmap.insert("name".to_string(), json!(name));
            vmap.insert("url".to_string(), json!(url));
            if let Some(dur) = duration_ms {
                vmap.insert("duration_ms".to_string(), json!(dur));
            }
            if let Some(tr) = transcript {
                vmap.insert("transcript".to_string(), json!(tr));
            }
            voice_meta = Some(Value::Object(vmap));
        }
    }

    (safe_list, voice_meta)
}

fn parse_descriptor_from_attachment_value(
    raw: &Value,
    now: i64,
) -> Option<StoredMediaDescriptor> {
    let obj = raw.as_object()?;
    let bundle_id = obj.get("bundle_id").and_then(|v| v.as_str())?.trim();
    validate_safe_bundle_id(bundle_id).ok()?;
    let file_key_b64 = obj.get("file_key_b64").and_then(|v| v.as_str())?.trim();
    let key_vec = B64_STD.decode(file_key_b64).ok()?;
    if key_vec.len() != 32 {
        return None;
    }
    let mut file_key = [0u8; 32];
    file_key.copy_from_slice(&key_vec);

    let base_nonce_hex = obj.get("base_nonce_hex").and_then(|v| v.as_str())?.trim();
    let _ = hex_to_array::<12>(base_nonce_hex, "base_nonce_hex").ok()?;
    let bundle_sha256 = obj.get("bundle_sha256").and_then(|v| v.as_str())?.trim();
    let _ = hex_to_array::<32>(bundle_sha256, "bundle_sha256").ok()?;
    let plain_sha256 = obj.get("plain_sha256").and_then(|v| v.as_str())?.trim();
    let _ = hex_to_array::<32>(plain_sha256, "plain_sha256").ok()?;

    let node_id = obj
        .get("node_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("attachment.bin")
        .to_string();
    let mime = obj
        .get("mime")
        .or_else(|| obj.get("mime_type"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let bytes = obj.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);

    Some(StoredMediaDescriptor {
        bundle_id: bundle_id.to_string(),
        node_id,
        file_key,
        base_nonce_hex: base_nonce_hex.to_ascii_lowercase(),
        bundle_sha256: bundle_sha256.to_ascii_lowercase(),
        plain_sha256: plain_sha256.to_ascii_lowercase(),
        name,
        mime,
        bytes,
        created_at_ms: now,
    })
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| "destination path missing parent".to_string())?;
    let tmp = parent.join(format!(".tmp_{}_{}.part", std::process::id(), random_hex(6)));
    let mut guard = TempFileGuard::new(tmp.clone());
    fs::write(&tmp, bytes).map_err(|e| format!("写入本地媒体缓存临时文件失败：{e}"))?;
    #[cfg(target_os = "windows")]
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| format!("落盘媒体缓存失败：{e}"))?;
    guard.disarm();
    Ok(())
}

// ---- Custom URI Scheme Protocol (`catlink-social-media`) Helpers ----

fn resolve_safe_media_content_type(raw_mime: &str) -> (&'static str, bool) {
    let base = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => ("image/png", true),
        "image/jpeg" | "image/jpg" => ("image/jpeg", true),
        "image/webp" => ("image/webp", true),
        "image/gif" => ("image/gif", true),
        "image/avif" => ("image/avif", true),
        "audio/mpeg" | "audio/mp3" => ("audio/mpeg", true),
        "audio/mp4" | "audio/m4a" | "audio/aac" => ("audio/mp4", true),
        "audio/ogg" => ("audio/ogg", true),
        "audio/opus" => ("audio/opus", true),
        "audio/wav" | "audio/x-wav" | "audio/wave" => ("audio/wav", true),
        "audio/webm" => ("audio/webm", true),
        "audio/flac" => ("audio/flac", true),
        "video/mp4" => ("video/mp4", true),
        "video/webm" => ("video/webm", true),
        "application/pdf" => ("application/pdf", true),
        "text/plain" => ("text/plain; charset=utf-8", true),
        _ => ("application/octet-stream", false),
    }
}

fn sanitize_content_disposition_filename(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| {
            c.is_ascii()
                && !c.is_control()
                && !matches!(c, '"' | '\\' | '/' | ';' | ':' | '*' | '?' | '<' | '>' | '|')
        })
        .take(120)
        .collect();
    let trimmed = clean.trim().trim_matches('.');
    if trimmed.is_empty() {
        "attachment.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_valid_social_media_authority(scheme: &str, authority: &str) -> bool {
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
        host.eq_ignore_ascii_case("catlink-social-media.localhost")
    } else if scheme.eq_ignore_ascii_case(SOCIAL_MEDIA_PROTOCOL_SCHEME) {
        host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("catlink-social-media.localhost")
    } else {
        false
    }
}

pub(crate) fn extract_social_media_bundle_id(uri: &str) -> Option<&str> {
    let trimmed = uri.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SOCIAL_MEDIA_URI_LEN
        || trimmed
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || b == b'\\')
    {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next()?;
    let path = if let Some((scheme, rest)) = without_query.split_once("://") {
        let slash_idx = rest.find('/')?;
        let authority = &rest[..slash_idx];
        if !is_valid_social_media_authority(scheme, authority) {
            return None;
        }
        &rest[slash_idx..]
    } else if without_query.starts_with('/') && !without_query.starts_with("//") {
        without_query
    } else {
        return None;
    };

    let rel = path.strip_prefix('/')?;
    let candidate = rel.strip_prefix("media/").unwrap_or(rel);
    if candidate.contains('/') || validate_safe_bundle_id(candidate).is_err() {
        return None;
    }
    Some(candidate)
}

fn parse_single_byte_range(range_hdr: &str, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let trimmed = range_hdr.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let Some(spec) = trimmed
        .strip_prefix("bytes=")
        .or_else(|| trimmed.strip_prefix("BYTES="))
    else {
        return Err(());
    };
    let spec = spec.trim();
    if spec.contains(',') || total == 0 {
        return Err(());
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return Err(());
    };
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() {
        // Suffix byte range: bytes=-<N>
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total.saturating_sub(suffix);
        return Ok(Some((start, total - 1)));
    }
    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= total {
        return Err(());
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        let parsed: u64 = end_s.parse().map_err(|_| ())?;
        parsed.min(total - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn build_media_error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub(crate) fn build_social_media_file_response(
    method: &str,
    range_header: Option<&str>,
    file_path: &Path,
    filename: &str,
    raw_mime: &str,
) -> Response<Vec<u8>> {
    let include_body = method.eq_ignore_ascii_case("GET");
    let meta = match fs::metadata(file_path) {
        Ok(m) if m.is_file() => m,
        _ => return build_media_error_response(StatusCode::NOT_FOUND, "Media file not found"),
    };
    let total = meta.len();
    if total > CBIN_V2_MAX_PLAIN_BYTES {
        return build_media_error_response(StatusCode::PAYLOAD_TOO_LARGE, "Media exceeds 32 MiB");
    }

    let (content_type, inline_allowed) = resolve_safe_media_content_type(raw_mime);
    let parsed_range = match range_header {
        Some(rh) if !rh.trim().is_empty() => match parse_single_byte_range(rh, total) {
            Ok(r) => r,
            Err(()) => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
        },
        _ => None,
    };

    let (status, start, len, content_range_hdr) = match parsed_range {
        Some((s, e)) => (
            StatusCode::PARTIAL_CONTENT,
            s,
            e - s + 1,
            Some(format!("bytes {s}-{e}/{total}")),
        ),
        None => (StatusCode::OK, 0, total, None),
    };

    let body = if include_body && len > 0 {
        let mut f = match fs::File::open(file_path) {
            Ok(f) => f,
            Err(_) => {
                return build_media_error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to open cached media",
                );
            }
        };
        if start > 0 && f.seek(SeekFrom::Start(start)).is_err() {
            return build_media_error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to seek cached media",
            );
        }
        let mut buf = Vec::with_capacity(len as usize);
        if f.take(len).read_to_end(&mut buf).is_err() {
            return build_media_error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read cached media",
            );
        }
        buf
    } else {
        Vec::new()
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition",
        )
        .header(header::CACHE_CONTROL, "private, max-age=3600");

    if let Some(cr) = content_range_hdr {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    if !inline_allowed {
        let safe_name = sanitize_content_disposition_filename(filename);
        builder = builder.header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{safe_name}\""),
        );
    }

    builder
        .body(body)
        .unwrap_or_else(|_| build_media_error_response(StatusCode::INTERNAL_SERVER_ERROR, "Build failed"))
}

pub async fn handle_social_media_protocol_request<R: Runtime>(
    app: &AppHandle<R>,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method().as_str();
    if method.eq_ignore_ascii_case("OPTIONS") {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
            .header(header::ACCESS_CONTROL_MAX_AGE, "600")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }
    if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD") {
        return build_media_error_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }

    let uri_str = request.uri().to_string();
    let Some(bundle_id) = extract_social_media_bundle_id(&uri_str) else {
        return build_media_error_response(StatusCode::BAD_REQUEST, "Invalid social media bundle_id");
    };
    let bundle_id = bundle_id.to_string();
    let range_hdr = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let state = app.state::<SocialState>();
    let engine = match state.get_or_init(app) {
        Ok(e) => e,
        Err(err) => return build_media_error_response(StatusCode::SERVICE_UNAVAILABLE, &err),
    };

    match engine.resolve_media_file_for_protocol(&bundle_id).await {
        Ok((path, name, mime)) => {
            build_social_media_file_response(method, range_hdr.as_deref(), &path, &name, &mime)
        }
        Err((status, msg)) => build_media_error_response(status, &msg),
    }
}

#[derive(Clone)]
struct EventEmitter {
    emit_fn: Arc<dyn Fn(&str, Value) + Send + Sync>,
}

impl EventEmitter {
    fn from_app<R: Runtime>(app: AppHandle<R>) -> Self {
        Self {
            emit_fn: Arc::new(move |event: &str, data: Value| {
                let _ = app.emit(SOCIAL_EVENT_NAME, build_social_event_payload(event, data));
            }),
        }
    }

    #[cfg(test)]
    fn noop() -> Self {
        Self {
            emit_fn: Arc::new(|_, _| {}),
        }
    }

    fn emit(&self, event: &str, data: Value) {
        (self.emit_fn)(event, data);
    }
}

pub struct SocialEngine {
    pub store: Arc<SocialStore>,
    pub array_store: Arc<tenant_admin::TenantArrayStore>,
    media_dir: PathBuf,
    emitter: EventEmitter,
    wire_pool: StdMutex<Option<Arc<SocialWirePool>>>,
    event_loop_abort: StdMutex<Option<AbortHandle>>,
    online_peers: StdMutex<HashMap<String, i64>>, // peer_uid -> last observed online ts
    topology_pk_hex: StdMutex<Option<String>>,
    bg_net_sem: Arc<Semaphore>,
    inflight_device_fetches: StdMutex<HashSet<String>>,
    inflight_media_downloads: StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    shutdown_flag: AtomicBool,
}

impl SocialEngine {
    fn new(social_dir: PathBuf, emitter: EventEmitter) -> Result<Arc<Self>, String> {
        fs::create_dir_all(&social_dir)
            .map_err(|e| format!("failed to create social dir: {e}"))?;
        let media_dir = social_dir.join("media");
        fs::create_dir_all(&media_dir)
            .map_err(|e| format!("failed to create social media dir: {e}"))?;
        let db_path = social_dir.join("catlink_social.db");
        let store = Arc::new(SocialStore::open(&db_path)?);
        let array_db_path = social_dir.join("catlink_array.db");
        let array_store = Arc::new(tenant_admin::TenantArrayStore::open(&array_db_path)?);
        let engine = Arc::new(Self {
            store,
            array_store,
            media_dir,
            emitter,
            wire_pool: StdMutex::new(None),
            event_loop_abort: StdMutex::new(None),
            online_peers: StdMutex::new(HashMap::new()),
            topology_pk_hex: StdMutex::new(None),
            bg_net_sem: Arc::new(Semaphore::new(BG_NET_CONCURRENCY_LIMIT)),
            inflight_device_fetches: StdMutex::new(HashSet::new()),
            inflight_media_downloads: StdMutex::new(HashMap::new()),
            shutdown_flag: AtomicBool::new(false),
        });
        Ok(engine)
    }

    fn safe_media_file_path(&self, bundle_id: &str) -> Result<PathBuf, String> {
        validate_safe_bundle_id(bundle_id)?;
        fs::create_dir_all(&self.media_dir)
            .map_err(|e| format!("failed to ensure social media dir: {e}"))?;
        let base = fs::canonicalize(&self.media_dir).unwrap_or_else(|_| self.media_dir.clone());
        let file_name = format!("{bundle_id}.bin");
        if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
            return Err("INVALID_BUNDLE_ID: 非法文件名".to_string());
        }
        let target = base.join(&file_name);
        if target.parent() != Some(base.as_path()) || !target.starts_with(&base) {
            return Err("INVALID_BUNDLE_ID: 路径越界被拒绝".to_string());
        }
        Ok(target)
    }

    fn verified_existing_media_path(&self, bundle_id: &str) -> Result<Option<PathBuf>, String> {
        let target = self.safe_media_file_path(bundle_id)?;
        let Ok(sym_meta) = fs::symlink_metadata(&target) else {
            return Ok(None);
        };
        if sym_meta.file_type().is_symlink() || !sym_meta.is_file() {
            return Err("INVALID_MEDIA_CACHE_ENTRY".to_string());
        }
        let base = fs::canonicalize(&self.media_dir).unwrap_or_else(|_| self.media_dir.clone());
        let canon = fs::canonicalize(&target).map_err(|_| "INVALID_MEDIA_CACHE_ENTRY".to_string())?;
        if !canon.starts_with(&base) {
            return Err("MEDIA_PATH_TRAVERSAL_BLOCKED".to_string());
        }
        Ok(Some(canon))
    }

    fn media_download_lock(&self, bundle_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        if let Ok(mut map) = self.inflight_media_downloads.lock() {
            if map.len() > 256 {
                map.retain(|_, v| Arc::strong_count(v) > 1);
            }
            return Arc::clone(
                map.entry(bundle_id.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            );
        }
        Arc::new(tokio::sync::Mutex::new(()))
    }

    fn spawn_bg_net_task<F>(self: &Arc<Self>, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if self.shutdown_flag.load(Ordering::SeqCst) {
            return;
        }
        let sem = Arc::clone(&self.bg_net_sem);
        let eng = Arc::clone(self);
        tokio::spawn(async move {
            let Ok(_permit) = sem.acquire_owned().await else {
                return;
            };
            if eng.shutdown_flag.load(Ordering::SeqCst) {
                return;
            }
            fut.await;
        });
    }

    async fn resolve_media_file_for_protocol(
        self: &Arc<Self>,
        bundle_id: &str,
    ) -> Result<(PathBuf, String, String), (StatusCode, String)> {
        validate_safe_bundle_id(bundle_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        if let Ok(Some(path)) = self.verified_existing_media_path(bundle_id) {
            if let Ok(Some(cached)) = self.store.get_media_cache(bundle_id) {
                return Ok((path, cached.name, cached.mime));
            }
            if let Ok(Some(desc)) = self.store.get_media_descriptor(bundle_id) {
                return Ok((path, desc.name, desc.mime));
            }
            return Ok((
                path,
                format!("{bundle_id}.bin"),
                "application/octet-stream".to_string(),
            ));
        }

        let desc = self
            .store
            .get_media_descriptor(bundle_id)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Media descriptor not found".to_string()))?;

        let cached = self
            .download_and_decrypt_media_to_cache(&desc)
            .await
            .map_err(|e| {
                if e.contains("NOT_CONNECTED") {
                    (StatusCode::SERVICE_UNAVAILABLE, e)
                } else {
                    (StatusCode::BAD_GATEWAY, e)
                }
            })?;
        let path = self
            .verified_existing_media_path(bundle_id)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Media cache missing after decrypt".to_string()))?;
        Ok((path, cached.name, cached.mime))
    }

    async fn download_and_decrypt_media_to_cache(
        &self,
        desc: &StoredMediaDescriptor,
    ) -> Result<StoredMediaCache, String> {
        validate_safe_bundle_id(&desc.bundle_id)?;
        let base_nonce = hex_to_array::<12>(&desc.base_nonce_hex, "base_nonce_hex")?;
        let _ = hex_to_array::<32>(&desc.bundle_sha256, "bundle_sha256")?;
        let _ = hex_to_array::<32>(&desc.plain_sha256, "plain_sha256")?;

        let dl_lock = self.media_download_lock(&desc.bundle_id);
        let _guard = dl_lock.lock().await;

        if let Some(existing_path) = self.verified_existing_media_path(&desc.bundle_id)? {
            if let Some(cached) = self.store.get_media_cache(&desc.bundle_id)? {
                if cached.plain_sha256.eq_ignore_ascii_case(&desc.plain_sha256) {
                    return Ok(StoredMediaCache {
                        local_path: existing_path.to_string_lossy().to_string(),
                        ..cached
                    });
                }
            }
        }

        let acct = self
            .store
            .load_account()?
            .ok_or_else(|| "尚未初始化社交身份".to_string())?;
        let pool = self
            .current_pool()
            .ok_or_else(|| "NOT_CONNECTED: 尚未连接云中继，无法下载附件".to_string())?;

        let final_path = self.safe_media_file_path(&desc.bundle_id)?;
        let tmp_dir = final_path
            .parent()
            .ok_or_else(|| "media dir missing".to_string())?;
        let suffix = random_hex(6);
        let cbin_tmp = tmp_dir.join(format!(".dl_{}_{suffix}.cbin.tmp", desc.bundle_id));
        let plain_tmp = tmp_dir.join(format!(".dl_{}_{suffix}.plain.tmp", desc.bundle_id));
        let _cbin_guard = TempFileGuard::new(cbin_tmp.clone());
        let mut plain_guard = TempFileGuard::new(plain_tmp.clone());

        pool.download_bundle_cbin_v2_to_file(
            desc.node_id.as_deref(),
            &desc.bundle_id,
            &acct.peer_id(),
            &cbin_tmp,
        )
        .await?;

        let cbin_path_for_dec = cbin_tmp.clone();
        let plain_path_for_dec = plain_tmp.clone();
        let file_key = desc.file_key;
        let bid = desc.bundle_id.clone();
        let exp_bundle_sha = desc.bundle_sha256.clone();
        let exp_plain_sha = desc.plain_sha256.clone();
        let dec = tokio::task::spawn_blocking(move || {
            decrypt_cbin_v2_file(
                &cbin_path_for_dec,
                &plain_path_for_dec,
                &file_key,
                &bid,
                &base_nonce,
                &exp_bundle_sha,
                &exp_plain_sha,
            )
        })
        .await
        .map_err(|e| format!("媒体流式解密任务失败：{e}"))??;

        #[cfg(target_os = "windows")]
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        fs::rename(&plain_tmp, &final_path)
            .map_err(|e| format!("写入本地媒体缓存失败：{e}"))?;
        plain_guard.disarm();

        let cache_entry = StoredMediaCache {
            bundle_id: desc.bundle_id.clone(),
            node_id: desc.node_id.clone(),
            local_path: final_path.to_string_lossy().to_string(),
            name: desc.name.clone(),
            mime: desc.mime.clone(),
            bytes: dec.plain_bytes,
            plain_sha256: dec.plain_sha256,
            created_at_ms: now_ms(),
        };
        let _ = self.store.save_media_cache(&cache_entry);
        Ok(cache_entry)
    }

    pub fn shutdown(&self) {
        if self.shutdown_flag.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut pool_guard) = self.wire_pool.lock() {
            if let Some(pool) = pool_guard.take() {
                pool.shutdown();
            }
        }
        if let Ok(mut abort_guard) = self.event_loop_abort.lock() {
            if let Some(handle) = abort_guard.take() {
                handle.abort();
            }
        }
        self.store.close();
        self.array_store.close();
    }

    /// Thin local HTTP router delegation for standalone logical-array endpoints (`/api/v1/array/*`).
    pub fn handle_local_array_http(
        self: &Arc<Self>,
        method: &str,
        path: &str,
        body_json: Option<&str>,
        is_loopback: bool,
    ) -> tenant_admin::ArrayHttpResponse {
        let now = now_ms();
        let acct = self.store.load_account().ok().flatten();
        let connected = self.connected_relays();
        let relays = self.store.list_relays().unwrap_or_default();
        let ctx = tenant_admin::ArrayHttpContext {
            account_uid: acct.as_ref().map(|a| a.uid.as_str()),
            device_ed25519_pk: acct.as_ref().map(|a| a.device_ed25519_pk.as_str()),
            connected_relays: &connected,
            stored_relays: &relays,
            is_loopback,
            is_domain_root: false,
            now_ms: now,
        };
        let (resp, effects) =
            tenant_admin::dispatch_local_array_http(&self.array_store, &ctx, method, path, body_json);
        for effect in effects {
            match effect {
                tenant_admin::ArrayHttpSideEffect::UpsertRelaysAndReconnect { relays } => {
                    let stored: Vec<StoredRelay> = relays
                        .into_iter()
                        .enumerate()
                        .map(|(i, r)| StoredRelay {
                            node_id: r.node_id,
                            host: r.host,
                            port: r.port,
                            cert_sha256: r.cert_sha256,
                            sni: r.sni,
                            state: "ACTIVE".to_string(),
                            priority: 100u32.saturating_sub(i as u32),
                            topology_epoch: 0,
                            topology_ed25519_pk: None,
                            updated_at_ms: now,
                        })
                        .collect();
                    let _ = self.store.upsert_relays(&stored);
                    let _ = self.ensure_connected_if_ready(true);
                }
                tenant_admin::ArrayHttpSideEffect::EmitArrayStatusUpdated { status_payload } => {
                    self.emitter.emit("array_status_updated", status_payload);
                }
            }
        }
        resp
    }

    /// Async local HTTP router for standalone logical-array endpoints (`/api/v1/array/*`),
    /// sending signed `0x60 leave_tenant` when online before clearing local credentials.
    pub async fn handle_local_array_http_async(
        self: &Arc<Self>,
        method: &str,
        path: &str,
        body_json: Option<&str>,
        is_loopback: bool,
    ) -> tenant_admin::ArrayHttpResponse {
        let clean_method = method.trim().to_ascii_uppercase();
        let clean_path = path
            .split(['?', '#'])
            .next()
            .unwrap_or(path)
            .trim()
            .trim_end_matches('/');

        if clean_path == "/api/v1/array/leave" && clean_method == "POST" {
            if !is_loopback {
                return tenant_admin::ArrayHttpResponse::err_code(
                    "LOOPBACK_ONLY",
                    "退出逻辑阵列仅允许在本机桌面端直接操作",
                );
            }
            let body_val = match tenant_admin::parse_optional_json_body(body_json) {
                Ok(v) => v,
                Err(err) => return tenant_admin::ArrayHttpResponse::err(err),
            };
            if body_val.get("confirm").and_then(|v| v.as_bool()) == Some(false) {
                return tenant_admin::ArrayHttpResponse::err_code(
                    "DOMAIN_FIELD_INVALID",
                    "已取消退出逻辑阵列操作",
                );
            }
            let purge_cloud_data = body_val
                .get("purge_cloud_data")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let prev_state = self.array_store.load_array_state().unwrap_or_default();
            let acct = self.store.load_account().ok().flatten();
            let mut purged_bytes: u64 = 0;
            let mut cleared_msgs: u64 = 0;
            let mut cleared_bundles: u64 = 0;
            let mut cloud_notified = false;

            if !prev_state.domain_id.is_empty() {
                if let (Some(acct_ref), Some(pool)) = (acct.as_ref(), self.current_pool()) {
                    if pool.is_connected() {
                        let domain_id_for_sig = prev_state.domain_id.clone();
                        let dev_seed = acct_ref.device_ed25519_seed;
                        if let Ok(res) = pool
                            .send_domain_control_signed(
                                tenant_admin::ACTION_LEAVE_TENANT,
                                |target_node_id| {
                                    array_pass::sign_domain_control_value(
                                        &dev_seed,
                                        &domain_id_for_sig,
                                        target_node_id,
                                        tenant_admin::ACTION_LEAVE_TENANT,
                                        None,
                                        now_ms(),
                                        &json!({ "purge_cloud_data": purge_cloud_data }),
                                        None,
                                    )
                                    .map_err(|e| e.to_string())
                                },
                                Some(Duration::from_secs(8)),
                            )
                            .await
                        {
                            if res.ok {
                                cloud_notified = true;
                                if let Some(ref d) = res.data {
                                    purged_bytes = d
                                        .get("purged_bytes")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0);
                                    cleared_msgs = d
                                        .get("cleared_msgs")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0);
                                    cleared_bundles = d
                                        .get("cleared_bundles")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0);
                                }
                            }
                        }
                    }
                }
            }

            // Disconnect cloud relays belonging to this logical array before clearing local credentials
            self.disconnect_domain_relays(&prev_state.domain_id, &prev_state);

            let now = now_ms();
            if let Err(e) = self.array_store.clear_active_membership_preserve_history(now) {
                return tenant_admin::ArrayHttpResponse::err_code("INTERNAL_ERROR", e);
            }
            self.sync_pool_array_auth_credentials();
            self.emit_array_status_updated();

            return tenant_admin::ArrayHttpResponse::ok(json!({
                "ok": true,
                "local_history_preserved": true,
                "purged_bytes": purged_bytes,
                "cleared_msgs": cleared_msgs,
                "cleared_bundles": cleared_bundles,
                "purge_cloud_data": purge_cloud_data,
                "cloud_notified": cloud_notified,
            }));
        }

        self.handle_local_array_http(method, path, body_json, is_loopback)
    }

    fn build_array_status_snapshot(&self) -> Value {
        let now = now_ms();
        let acct = self.store.load_account().ok().flatten();
        let connected = self.connected_relays();
        let relays = self.store.list_relays().unwrap_or_default();
        let ctx = tenant_admin::ArrayHttpContext {
            account_uid: acct.as_ref().map(|a| a.uid.as_str()),
            device_ed25519_pk: acct.as_ref().map(|a| a.device_ed25519_pk.as_str()),
            connected_relays: &connected,
            stored_relays: &relays,
            is_loopback: true,
            is_domain_root: false,
            now_ms: now,
        };
        tenant_admin::build_logical_array_status_payload(&self.array_store, &ctx)
            .unwrap_or_else(|_| json!({ "initialized": false, "joined": false }))
    }

    fn emit_array_status_updated(&self) {
        self.emitter
            .emit("array_status_updated", self.build_array_status_snapshot());
    }

    fn collect_domain_node_ids(
        &self,
        domain_id: &str,
        state: &tenant_admin::StoredArrayState,
    ) -> Vec<String> {
        let mut set = BTreeSet::new();
        for n in &state.bootstrap_nodes {
            if !n.node_id.trim().is_empty() {
                set.insert(n.node_id.clone());
            }
        }
        if !domain_id.trim().is_empty() {
            if let Ok(Some(topo)) = self.array_store.load_domain_topology(domain_id) {
                for n in topo.nodes {
                    if !n.node_id.trim().is_empty() {
                        set.insert(n.node_id);
                    }
                }
            }
        }
        set.into_iter().collect()
    }

    fn select_connectable_relays(
        relays: &[StoredRelay],
        exclude_node_id: Option<&str>,
    ) -> Vec<CardRelayEndpoint> {
        let excluded = exclude_node_id.map(|s| s.trim()).filter(|s| !s.is_empty());
        let active_only: Vec<CardRelayEndpoint> = relays
            .iter()
            .filter(|r| {
                r.state.eq_ignore_ascii_case("ACTIVE")
                    && excluded.map(|ex| !r.node_id.eq_ignore_ascii_case(ex)).unwrap_or(true)
            })
            .map(|r| r.to_card_endpoint())
            .collect();
        if !active_only.is_empty() {
            return active_only;
        }
        // Fallback: if all usable nodes are currently DRAINING, keep non-excluded draining nodes
        let fallback_non_excluded: Vec<CardRelayEndpoint> = relays
            .iter()
            .filter(|r| {
                !r.state.eq_ignore_ascii_case("RETIRED")
                    && !r.state.eq_ignore_ascii_case("IDLE")
                    && !r.state.eq_ignore_ascii_case("JOINING")
                    && excluded.map(|ex| !r.node_id.eq_ignore_ascii_case(ex)).unwrap_or(true)
            })
            .map(|r| r.to_card_endpoint())
            .collect();
        if !fallback_non_excluded.is_empty() {
            return fallback_non_excluded;
        }
        relays
            .iter()
            .filter(|r| {
                !r.state.eq_ignore_ascii_case("RETIRED")
                    && !r.state.eq_ignore_ascii_case("IDLE")
                    && !r.state.eq_ignore_ascii_case("JOINING")
            })
            .map(|r| r.to_card_endpoint())
            .collect()
    }

    fn disconnect_domain_relays(&self, domain_id: &str, state: &tenant_admin::StoredArrayState) {
        let domain_nodes = self.collect_domain_node_ids(domain_id, state);
        let stored_relays = self.store.list_relays().unwrap_or_default();
        let has_non_domain_relays = stored_relays
            .iter()
            .any(|r| !domain_nodes.iter().any(|dn| dn == &r.node_id));

        if !domain_nodes.is_empty() {
            let _ = self.store.delete_relays(&domain_nodes);
        }

        if let Some(pool) = self.current_pool() {
            pool.update_auth_params(|a| {
                a.array_domain_id = None;
                a.array_access_pass_a1 = None;
                a.array_tenant_grant_cert = None;
                a.array_operator_delegation_cert = None;
            });
            if !has_non_domain_relays || domain_nodes.is_empty() {
                self.stop_wire_pool();
            } else {
                pool.remove_relays(&domain_nodes);
            }
        }
    }

    fn build_array_auth_credentials(
        &self,
        acct: &StoredAccount,
        now: i64,
    ) -> (Option<String>, Option<String>, Option<Value>, Option<Value>) {
        let state = self.array_store.load_array_state().unwrap_or_default();
        let mut domain_id = if state.joined && !state.domain_id.trim().is_empty() {
            Some(state.domain_id.clone())
        } else {
            None
        };
        let pending_pass_uri = if state.joined {
            state
                .pending_pass_uri
                .clone()
                .filter(|s| !s.trim().is_empty())
        } else {
            None
        };
        let tenant_grant_val = if state.joined {
            self.array_store
                .load_tenant_grant_cert()
                .ok()
                .flatten()
                .filter(|g| {
                    g.domain_id == state.domain_id
                        && g.uid == acct.uid
                        && g.exp_ms > now
                })
                .and_then(|g| serde_json::to_value(g).ok())
        } else {
            None
        };

        let now_sec = (now.max(0) / 1000) as u64;
        let operator_cert_opt = if let Some(ref did) = domain_id {
            self.array_store
                .load_domain_operator_cert(did)
                .ok()
                .flatten()
                .filter(|rec| {
                    !rec.revoked
                        && rec.cert.kind == "domain_operator"
                        && now_sec <= rec.cert.exp_sec as u64
                        && rec
                            .cert
                            .delegatee_pk
                            .eq_ignore_ascii_case(&acct.device_ed25519_pk)
                })
                .and_then(|rec| {
                    let topo = self.array_store.load_domain_topology(did).ok().flatten();
                    let root_pk_hex = topo
                        .as_ref()
                        .map(|t| t.domain_root_pk.as_str())
                        .or_else(|| {
                            (!state.domain_root_pk.is_empty())
                                .then_some(state.domain_root_pk.as_str())
                        })
                        .unwrap_or(rec.cert.delegator_root_pk.as_str());
                    let root_pk =
                        array_pass::hex_to_fixed_lower::<32>(root_pk_hex, "domain_root_pk").ok()?;
                    array_pass::verify_delegation_cert(
                        &rec.cert,
                        &root_pk,
                        &array_pass::DelegationVerifyOptions {
                            now_sec: Some(now_sec),
                            revoked_delegations: topo
                                .as_ref()
                                .map(|t| t.revoked_delegations.as_slice()),
                            ..Default::default()
                        },
                    )
                    .ok()?;
                    Some(rec.cert)
                })
        } else {
            None
        }
        .or_else(|| {
            self.array_store
                .load_any_active_operator_cert(&acct.device_ed25519_pk, now)
                .ok()
                .flatten()
        });

        if domain_id.is_none() {
            if let Some(ref op) = operator_cert_opt {
                domain_id = Some(op.domain_id.clone());
            }
        }
        let operator_cert_val = operator_cert_opt.and_then(|c| serde_json::to_value(c).ok());
        (domain_id, pending_pass_uri, tenant_grant_val, operator_cert_val)
    }

    fn sync_pool_array_auth_credentials(&self) {
        let Ok(Some(acct)) = self.store.load_account() else {
            return;
        };
        let Some(pool) = self.current_pool() else {
            return;
        };
        let (domain_id, pass_a1, grant_val, op_val) =
            self.build_array_auth_credentials(&acct, now_ms());
        pool.update_auth_params(|a| {
            a.array_domain_id = domain_id;
            a.array_access_pass_a1 = pass_a1;
            a.array_tenant_grant_cert = grant_val;
            a.array_operator_delegation_cert = op_val;
        });
    }

    fn apply_incoming_domain_topology_value(
        &self,
        topo_val: &Value,
        emit_topology_event: bool,
        now: i64,
    ) -> Result<array_pass::DomainTopology, array_pass::ArrayError> {
        let state_before = self.array_store.load_array_state().unwrap_or_default();
        let incoming_did = topo_val
            .get("domain_id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let expected_root_pk = if !incoming_did.is_empty() {
            if let Ok(Some(existing)) = self.array_store.load_domain_topology(incoming_did) {
                array_pass::hex_to_fixed_lower::<32>(&existing.domain_root_pk, "domain_root_pk")
                    .ok()
            } else if state_before.domain_id == incoming_did
                && !state_before.domain_root_pk.is_empty()
            {
                array_pass::hex_to_fixed_lower::<32>(
                    &state_before.domain_root_pk,
                    "state.domain_root_pk",
                )
                .ok()
            } else {
                None
            }
        } else {
            None
        };

        let outcome = self.array_store.save_verified_domain_topology_with_effects(
            topo_val,
            expected_root_pk.as_ref(),
            now,
        )?;
        let topo = outcome.topology;

        // Sync verified domain topology nodes into local relay list & wire pool
        // Deterministically prefer port 443 over fallback 80 to match public_topology normalization.
        let mut stored_relays = Vec::new();
        for n in &topo.nodes {
            let preferred_ep = n
                .endpoints
                .iter()
                .find(|ep| !ep.host.trim().is_empty() && ep.port == 443)
                .or_else(|| n.endpoints.iter().find(|ep| !ep.host.trim().is_empty() && ep.port != 80))
                .or_else(|| n.endpoints.first());
            if let Some(ep) = preferred_ep {
                stored_relays.push(StoredRelay {
                    node_id: n.node_id.clone(),
                    host: ep.host.clone(),
                    port: ep.port,
                    cert_sha256: n.cert_sha256.clone(),
                    sni: ep
                        .servername
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| DEFAULT_RELAY_SNI.to_string()),
                    state: n.state.clone(),
                    priority: n.priority,
                    topology_epoch: topo.epoch,
                    topology_ed25519_pk: None,
                    updated_at_ms: now,
                });
            }
        }
        if !stored_relays.is_empty() {
            if let Err(err) = self.store.replace_relays(&stored_relays) {
                eprintln!("[catlink-social] replace_relays(domain_topology) failed: {err}");
            } else if let Some(pool) = self.current_pool() {
                let active = Self::select_connectable_relays(&stored_relays, None);
                if !active.is_empty() {
                    pool.ensure_relays(&active);
                }
            }
        }

        // Refresh display_name / routing_policy in array_state if joined to this domain
        if let Ok(mut cur_state) = self.array_store.load_array_state() {
            if cur_state.joined && cur_state.domain_id == topo.domain_id {
                if !topo.display_name.trim().is_empty() {
                    cur_state.display_name = topo.display_name.clone();
                }
                if !topo.default_routing_policy.trim().is_empty() {
                    cur_state.routing_policy = topo.default_routing_policy.clone();
                }
                cur_state.updated_at_ms = now;
                let _ = self.array_store.save_array_state(&cur_state);
            }
        }

        if let Some(revoked_dlg_id) = outcome.revoked_local_delegation_id {
            self.sync_pool_array_auth_credentials();
            self.emitter.emit(
                "delegation_revoked",
                json!({
                    "domain_id": topo.domain_id,
                    "delegation_id": revoked_dlg_id,
                }),
            );
        }

        // If topology itself revokes/blocks our current UID, clear membership while preserving history
        if let Ok(Some(acct)) = self.store.load_account() {
            let kicked_in_topo = topo.revoked_tenants.iter().any(|u| u == &acct.uid)
                || topo.local_blocked_uids.iter().any(|u| u == &acct.uid);
            if kicked_in_topo && state_before.joined && state_before.domain_id == topo.domain_id {
                let _ = self.array_store.clear_active_membership_preserve_history(now);
                self.disconnect_domain_relays(&topo.domain_id, &state_before);
                self.emitter.emit(
                    "tenant_kicked",
                    json!({
                        "domain_id": topo.domain_id,
                        "target_uid": acct.uid,
                        "local_history_preserved": true,
                    }),
                );
            }
        }

        if emit_topology_event {
            self.emitter.emit(
                "domain_topology_updated",
                json!({
                    "domain_id": topo.domain_id,
                    "epoch": topo.epoch,
                    "display_name": topo.display_name,
                }),
            );
        }
        self.emit_array_status_updated();
        Ok(topo)
    }

    async fn handle_server_domain_event(
        self: &Arc<Self>,
        event_name: &str,
        domain_id: &str,
        payload: &Value,
        _created_at_ms: i64,
    ) {
        let Ok(Some(acct)) = self.store.load_account() else {
            return;
        };
        let now = now_ms();
        match event_name {
            tenant_admin::DOMAIN_EVENT_TENANT_GRANT_UPDATED => {
                let grant_val = payload.get("tenant_grant_cert").unwrap_or(payload);
                let grant_uid = grant_val
                    .get("uid")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if grant_uid != acct.uid {
                    return;
                }
                if !domain_id.trim().is_empty()
                    && grant_val.get("domain_id").and_then(|v| v.as_str()) != Some(domain_id)
                {
                    return;
                }
                if let Ok(grant) = self
                    .array_store
                    .save_verified_tenant_grant_cert(grant_val, now)
                {
                    let mut st = self.array_store.load_array_state().unwrap_or_default();
                    st.joined = true;
                    st.domain_id = grant.domain_id.clone();
                    st.domain_root_pk = grant.domain_root_pk.clone();
                    if st.domain_safety_code.is_empty() {
                        if let Ok(rpk) = array_pass::hex_to_fixed_lower::<32>(
                            &grant.domain_root_pk,
                            "domain_root_pk",
                        ) {
                            st.domain_safety_code = array_pass::derive_domain_safety_code(&rpk);
                        }
                    }
                    st.scope = grant.scope.clone();
                    st.allow_remote_relay = grant.allow_remote_relay;
                    st.quota_bytes = grant.quota_bytes;
                    st.pass_id = Some(grant.pass_id.clone());
                    st.pending_pass_uri = None;
                    st.updated_at_ms = now;
                    let _ = self.array_store.save_array_state(&st);
                    self.sync_pool_array_auth_credentials();
                    self.emit_array_status_updated();
                }
            }
            tenant_admin::DOMAIN_EVENT_TENANT_KICKED => {
                let frame = tenant_admin::DomainEventFrame {
                    event: event_name.to_string(),
                    domain_id: domain_id.to_string(),
                    payload: payload.clone(),
                    created_at_ms: _created_at_ms,
                };
                // Strictly refuse empty target_uid from wiping local credentials!
                let Some(target_uid) = frame.extract_kick_target_uid() else {
                    return;
                };
                if target_uid != acct.uid {
                    return;
                }
                let prev_state = self.array_store.load_array_state().unwrap_or_default();
                let notice_opt = payload
                    .get("kick_notice")
                    .filter(|v| v.is_object())
                    .or_else(|| {
                        payload
                            .get("sig_hex")
                            .is_some()
                            .then_some(payload)
                    });

                if let Some(notice_val) = notice_opt {
                    let eff_did = notice_val
                        .get("domain_id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!domain_id.trim().is_empty()).then_some(domain_id))
                        .unwrap_or(prev_state.domain_id.as_str());
                    if eff_did.is_empty() {
                        return;
                    }
                    let root_pk_hex = self
                        .array_store
                        .load_domain_topology(eff_did)
                        .ok()
                        .flatten()
                        .map(|t| t.domain_root_pk)
                        .or_else(|| {
                            (prev_state.domain_id == eff_did && !prev_state.domain_root_pk.is_empty())
                                .then(|| prev_state.domain_root_pk.clone())
                        });
                    let Some(rpk_hex) = root_pk_hex else {
                        return;
                    };
                    let Ok(root_pk) =
                        array_pass::hex_to_fixed_lower::<32>(&rpk_hex, "domain_root_pk")
                    else {
                        return;
                    };
                    if self
                        .array_store
                        .apply_verified_tenant_kick_notice(notice_val, &root_pk, Some(&acct.uid), now)
                        .is_err()
                    {
                        return;
                    }
                    self.disconnect_domain_relays(eff_did, &prev_state);
                    self.sync_pool_array_auth_credentials();
                    self.emitter.emit(
                        "tenant_kicked",
                        json!({
                            "domain_id": eff_did,
                            "target_uid": target_uid,
                            "local_history_preserved": true,
                        }),
                    );
                    self.emit_array_status_updated();
                } else {
                    // Unsigned relay push without kick_notice: only clear active session when domain_id
                    // explicitly matches the currently joined array (never touch kick anti-resurrection table).
                    if domain_id.trim().is_empty()
                        || !prev_state.joined
                        || prev_state.domain_id != domain_id
                    {
                        return;
                    }
                    let _ = self.array_store.clear_active_membership_preserve_history(now);
                    self.disconnect_domain_relays(domain_id, &prev_state);
                    self.sync_pool_array_auth_credentials();
                    self.emitter.emit(
                        "tenant_kicked",
                        json!({
                            "domain_id": domain_id,
                            "target_uid": target_uid,
                            "local_history_preserved": true,
                        }),
                    );
                    self.emit_array_status_updated();
                }
            }
            tenant_admin::DOMAIN_EVENT_DELEGATION_REVOKED => {
                let frame = tenant_admin::DomainEventFrame {
                    event: event_name.to_string(),
                    domain_id: domain_id.to_string(),
                    payload: payload.clone(),
                    created_at_ms: _created_at_ms,
                };
                // Strictly refuse empty delegation_id from wiping local operator credentials!
                let Some(delegation_id) = frame.extract_revoked_delegation_id() else {
                    return;
                };
                let dom_filter = (!domain_id.trim().is_empty()).then_some(domain_id);
                if let Ok(Some(matched_domain)) = self
                    .array_store
                    .delete_domain_operator_cert_by_delegation_id(delegation_id, dom_filter, now)
                {
                    self.sync_pool_array_auth_credentials();
                    self.emitter.emit(
                        "delegation_revoked",
                        json!({
                            "domain_id": matched_domain,
                            "delegation_id": delegation_id,
                        }),
                    );
                    self.emit_array_status_updated();
                }
            }
            _ => {}
        }
    }

    fn stop_wire_pool(&self) {
        if let Ok(mut pool_guard) = self.wire_pool.lock() {
            if let Some(pool) = pool_guard.take() {
                pool.shutdown();
            }
        }
        if let Ok(mut abort_guard) = self.event_loop_abort.lock() {
            if let Some(handle) = abort_guard.take() {
                handle.abort();
            }
        }
    }

    fn current_pool(&self) -> Option<Arc<SocialWirePool>> {
        self.wire_pool.lock().ok().and_then(|g| g.clone())
    }

    fn connected_relays(&self) -> Vec<String> {
        self.current_pool()
            .map(|p| p.connected_node_ids())
            .unwrap_or_default()
    }

    fn is_peer_online(&self, peer_uid: &str) -> bool {
        self.online_peers
            .lock()
            .map(|m| m.contains_key(peer_uid))
            .unwrap_or(false)
    }

    pub fn ensure_connected_if_ready(self: &Arc<Self>, force_restart: bool) -> Result<bool, String> {
        if self.shutdown_flag.load(Ordering::SeqCst) {
            return Ok(false);
        }
        let Some(acct) = self.store.load_account()? else {
            return Ok(false);
        };
        let relays = self.store.list_relays()?;
        let active_relays = Self::select_connectable_relays(&relays, None);
        if active_relays.is_empty() {
            return Ok(false);
        }

        if force_restart {
            self.stop_wire_pool();
        } else if let Some(existing) = self.current_pool() {
            if existing.is_revoked_halted() {
                return Ok(false);
            }
            let (arr_dom, arr_pass, arr_grant, arr_op) =
                self.build_array_auth_credentials(&acct, now_ms());
            existing.update_auth_params(|a| {
                a.array_domain_id = arr_dom;
                a.array_access_pass_a1 = arr_pass;
                a.array_tenant_grant_cert = arr_grant;
                a.array_operator_delegation_cert = arr_op;
            });
            existing.ensure_relays(&active_relays);
            return Ok(true);
        }

        let friends = self.store.list_friends(true)?;
        let mut subs: Vec<String> = vec![format!("u:{}", acct.uid)];
        for f in &friends {
            if f.status == "active" && !f.blocked {
                subs.push(f.entity_id.clone());
            }
        }
        let account_cert = acct
            .account_cert_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<AccountAdmissionCert>(s).ok());
        let (array_domain_id, array_access_pass_a1, array_tenant_grant_cert, array_operator_delegation_cert) =
            self.build_array_auth_credentials(&acct, now_ms());
        let id = acct.identity();
        let auth_params = SocialAuthParams {
            uid: acct.uid.clone(),
            device_id: acct.device_id.clone(),
            device_ed25519_seed: acct.device_ed25519_seed,
            account_ed25519_seed: id.ed25519_seed,
            device_cert: acct.device_cert.clone(),
            account_cert,
            admission_card_b64: acct.pending_admission_card_b64.clone(),
            device_enroll_token: acct.pending_enroll_token.clone(),
            recovery_enroll: acct.pending_recovery_enroll,
            subscribed_entities: subs,
            array_domain_id,
            array_access_pass_a1,
            array_tenant_grant_cert,
            array_operator_delegation_cert,
        };

        let (ev_tx, mut ev_rx) = mpsc::channel::<WireEvent>(256);
        let pool = SocialWirePool::start(auth_params, active_relays, ev_tx);
        if let Ok(mut guard) = self.wire_pool.lock() {
            *guard = Some(Arc::clone(&pool));
        }

        let eng = Arc::clone(self);
        let abort_handle = tokio::spawn(async move {
            while let Some(ev) = ev_rx.recv().await {
                if eng.shutdown_flag.load(Ordering::SeqCst) {
                    break;
                }
                eng.handle_wire_event(ev).await;
            }
        })
        .abort_handle();
        if let Ok(mut guard) = self.event_loop_abort.lock() {
            *guard = Some(abort_handle);
        }
        Ok(true)
    }

    async fn handle_wire_event(self: &Arc<Self>, ev: WireEvent) {
        match ev {
            WireEvent::Connected {
                node_id,
                auth_ok,
                topology_ed25519_pk,
            } => {
                self.on_node_connected(&node_id, auth_ok, &topology_ed25519_pk)
                    .await;
            }
            WireEvent::Disconnected { node_id: _, reason: _ } => {
                self.emit_status_changed();
            }
            WireEvent::AuthRejected {
                node_id,
                code,
                message,
            } => {
                self.emitter.emit(
                    "social_auth_rejected",
                    json!({
                        "node_id": node_id,
                        "code": code,
                        "message": message,
                    }),
                );
            }
            WireEvent::InboundEnvelope { envelope, .. } => {
                // Never synchronously await network RPCs (get_peer_devices / update_subscriptions)
                // inside the event_rx pump, preventing event_tx(256) <-> social_control deadlock!
                if let Err(err) = self.process_inbound_wire_envelope(&envelope, false).await {
                    if err == "MISSING_SENDER_DEVICE_CERT" {
                        let from_uid = envelope
                            .from_uid
                            .clone()
                            .or_else(|| {
                                envelope
                                    .from_peer
                                    .split(':')
                                    .next()
                                    .map(|s| s.to_string())
                            })
                            .unwrap_or_default();
                        let target_entity = envelope.target_entity.clone();
                        if !from_uid.is_empty() {
                            let should_fetch = self
                                .inflight_device_fetches
                                .lock()
                                .map(|mut s| s.insert(from_uid.clone()))
                                .unwrap_or(false);
                            if should_fetch {
                                let eng = Arc::clone(self);
                                self.spawn_bg_net_task(async move {
                                    let _ = eng
                                        .refresh_peer_devices_if_needed(&from_uid, true)
                                        .await;
                                    let _ = eng
                                        .retry_pending_envelopes(Some(&target_entity))
                                        .await;
                                    if let Ok(mut s) = eng.inflight_device_fetches.lock() {
                                        s.remove(&from_uid);
                                    }
                                });
                            }
                        }
                    }
                }
            }
            WireEvent::StateTrack { state, .. } => {
                if state.stage >= 2 {
                    let now = now_ms();
                    if self
                        .store
                        .update_message_receipt(&state.msg_id, "delivered", now)
                        .unwrap_or(false)
                    {
                        self.emitter.emit(
                            "social_receipt_updated",
                            json!({
                                "entity_id": state.target_entity,
                                "msg_id": state.msg_id,
                                "social_receipt": "delivered",
                                "updated_at_ms": now,
                            }),
                        );
                    }
                }
            }
            WireEvent::PeerPresence { presence, .. } => {
                if let Some(peer_uid) = presence.peer_id.split(':').next() {
                    if peer_uid.starts_with("u_") {
                        if let Ok(mut map) = self.online_peers.lock() {
                            if presence.online {
                                map.insert(peer_uid.to_string(), presence.observed_at_ms);
                            } else {
                                map.remove(peer_uid);
                            }
                        }
                        let entity_id = self
                            .store
                            .get_friend_by_uid(peer_uid)
                            .ok()
                            .flatten()
                            .map(|f| f.entity_id);
                        self.emitter.emit(
                            "social_presence_updated",
                            json!({
                                "peer_uid": peer_uid,
                                "entity_id": entity_id,
                                "online": presence.online,
                                "observed_at_ms": presence.observed_at_ms,
                            }),
                        );
                    }
                }
            }
            WireEvent::PublicTopology { topology, .. } => {
                self.apply_public_topology(&topology);
            }
            WireEvent::DrainNotice { notice, .. } => {
                // Only accept signed topology upgrades; never trust unsigned replacement cert_sha256!
                if let Some(ref signed_topo) = notice.public_topology {
                    self.apply_public_topology(signed_topo);
                }
                if let (Ok(stored_relays), Some(pool)) =
                    (self.store.list_relays(), self.current_pool())
                {
                    let draining_id = notice.node_id.trim();
                    let mut known_active = Self::select_connectable_relays(
                        &stored_relays,
                        if draining_id.is_empty() { None } else { Some(draining_id) },
                    );
                    // Verify any replacement node matches a locally already-pinned node & cert_sha256
                    for n in &notice.replacement_nodes {
                        if let Some(pinned) = stored_relays.iter().find(|r| {
                            r.node_id == n.node_id
                                && r.cert_sha256.eq_ignore_ascii_case(&n.cert_sha256)
                                && !r.state.eq_ignore_ascii_case("RETIRED")
                                && !r.state.eq_ignore_ascii_case("IDLE")
                                && !r.node_id.eq_ignore_ascii_case(draining_id)
                        }) {
                            if !known_active.iter().any(|k| k.node_id == pinned.node_id) {
                                known_active.push(pinned.to_card_endpoint());
                            }
                        }
                    }
                    if !known_active.is_empty() {
                        pool.ensure_relays(&known_active);
                    }
                }
            }
            WireEvent::SocialEvent { event, .. } => {
                self.handle_server_social_event(&event.event, &event.data)
                    .await;
            }
            WireEvent::DomainTopologyUpdated { raw_json, .. } => {
                if let Ok(topo_val) = tenant_admin::parse_domain_topology_jcs(&raw_json) {
                    let _ = self.apply_incoming_domain_topology_value(&topo_val, true, now_ms());
                }
            }
            WireEvent::DomainEvent {
                event,
                domain_id,
                payload,
                created_at_ms,
                ..
            } => {
                self.handle_server_domain_event(&event, &domain_id, &payload, created_at_ms)
                    .await;
            }
            WireEvent::SelfDeviceRevoked {
                node_id,
                uid,
                device_id,
                code,
                message,
            } => {
                let now = now_ms();
                self.stop_wire_pool();
                self.emitter.emit(
                    "device_revoked",
                    json!({
                        "node_id": node_id,
                        "uid": uid,
                        "device_id": device_id,
                        "code": code,
                        "message": message,
                        "self_revoked": true,
                        "revoked_at_ms": now,
                    }),
                );
                self.emit_status_changed();
            }
        }
    }

    async fn on_node_connected(
        self: &Arc<Self>,
        node_id: &str,
        auth_ok: AuthOkV2,
        topology_ed25519_pk: &str,
    ) {
        let now = now_ms();
        if !topology_ed25519_pk.is_empty() {
            if let Ok(mut g) = self.topology_pk_hex.lock() {
                *g = Some(topology_ed25519_pk.to_string());
            }
        }
        let cert_json = serde_json::to_string(&auth_ok.social_context.account_cert).ok();
        let _ = self.store.update_account_auth_artifacts(
            Some(&auth_ok.social_context.role),
            cert_json.as_deref(),
            true,
            now,
        );

        if let Some(ref topo) = auth_ok.public_topology {
            self.apply_public_topology(topo);
        }

        if let Some(ref dctx) = auth_ok.domain_context {
            if let Some(topo_val) = dctx.get("domain_topology").filter(|v| v.is_object()) {
                let _ = self.apply_incoming_domain_topology_value(topo_val, false, now);
            }
            if let Ok(Some(acct)) = self.store.load_account() {
                if let Some(grant_val) = dctx.get("tenant_grant_cert").filter(|v| v.is_object()) {
                    if grant_val.get("uid").and_then(|v| v.as_str()) == Some(acct.uid.as_str()) {
                        if let Ok(grant) = self
                            .array_store
                            .save_verified_tenant_grant_cert(grant_val, now)
                        {
                            let mut st = self.array_store.load_array_state().unwrap_or_default();
                            st.joined = true;
                            st.domain_id = grant.domain_id.clone();
                            st.domain_root_pk = grant.domain_root_pk.clone();
                            if st.domain_safety_code.is_empty() {
                                if let Ok(rpk) = array_pass::hex_to_fixed_lower::<32>(
                                    &grant.domain_root_pk,
                                    "domain_root_pk",
                                ) {
                                    st.domain_safety_code =
                                        array_pass::derive_domain_safety_code(&rpk);
                                }
                            }
                            if st.display_name.is_empty() {
                                if let Ok(Some(t)) =
                                    self.array_store.load_domain_topology(&grant.domain_id)
                                {
                                    st.display_name = t.display_name;
                                }
                            }
                            st.scope = grant.scope.clone();
                            st.allow_remote_relay = grant.allow_remote_relay;
                            st.quota_bytes = grant.quota_bytes;
                            st.pass_id = Some(grant.pass_id.clone());
                            st.pending_pass_uri = None;
                            if st.joined_at_ms == 0 {
                                st.joined_at_ms = grant.issued_at_ms;
                            }
                            st.updated_at_ms = now;
                            let _ = self.array_store.save_array_state(&st);
                        }
                    }
                }
            }
            if let Some(quota) = dctx.get("quota_usage").filter(|v| v.is_object()) {
                if let Ok(mut st) = self.array_store.load_array_state() {
                    if st.joined {
                        st.msg_bytes = quota
                            .get("msg_bytes")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(st.msg_bytes);
                        st.bundle_bytes = quota
                            .get("bundle_bytes")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(st.bundle_bytes);
                        st.used_bytes = quota
                            .get("total_bytes")
                            .and_then(|v| v.as_u64())
                            .unwrap_or_else(|| st.msg_bytes.saturating_add(st.bundle_bytes));
                        if let Some(qb) = quota.get("quota_bytes").and_then(|v| v.as_u64()) {
                            if qb > 0 {
                                st.quota_bytes = qb;
                            }
                        }
                        st.updated_at_ms = now;
                        let _ = self.array_store.save_array_state(&st);
                    }
                }
            }
            self.sync_pool_array_auth_credentials();
            self.emit_array_status_updated();
        }

        // Hydrate authorized DM rooms discovered on the relay
        if let Ok(Some(acct)) = self.store.load_account() {
            for r in &auth_ok.social_context.authorized_rooms {
                if r.room_kind != "dm" {
                    continue;
                }
                let Some(ref peer_uid) = r.peer_uid else {
                    continue;
                };
                if canonical_dm_id(&acct.uid, peer_uid).ok().as_deref() != Some(r.room_id.as_str())
                {
                    continue;
                }
                let existing = self.store.get_friend_by_entity(&r.room_id).ok().flatten();
                if existing.is_none() {
                    let ed_pk_hex = r.peer_ed25519_pk.clone().unwrap_or_default();
                    let x_pk_hex = r.peer_x25519_pk.clone().unwrap_or_default();
                    let safety_code = match (
                        hex_to_array::<32>(&ed_pk_hex, "ed"),
                        hex_to_array::<32>(&x_pk_hex, "x"),
                    ) {
                        (Ok(ed), Ok(x)) => derive_safety_code(&ed, &x),
                        _ => String::new(),
                    };
                    let fallback_name = format!(
                        "好友 · {}",
                        peer_uid
                            .strip_prefix("u_")
                            .unwrap_or(peer_uid)
                            .chars()
                            .take(6)
                            .collect::<String>()
                            .to_ascii_uppercase()
                    );
                    let f = StoredFriend {
                        entity_id: r.room_id.clone(),
                        peer_uid: peer_uid.clone(),
                        peer_ed25519_pk: ed_pk_hex,
                        peer_x25519_pk: x_pk_hex,
                        safety_code,
                        display_name: fallback_name,
                        alias: None,
                        avatar_webp_b64: None,
                        profile_ver: 0,
                        blocked: r.blocked,
                        muted: false,
                        pinned: false,
                        status: if r.status.is_empty() {
                            "active".to_string()
                        } else {
                            r.status.clone()
                        },
                        key_epoch: r.key_epoch.max(1),
                        dm_epoch_keys: BTreeMap::new(),
                        dm_grant_cert_json: None,
                        read_until_ts_ms: 0,
                        read_msg_id: None,
                        peer_read_until_ts_ms: 0,
                        unread_count: 0,
                        last_message_at_ms: None,
                        last_preview: None,
                        created_at_ms: now,
                        updated_at_ms: r.updated_at_ms.max(now),
                    };
                    if self.store.upsert_friend(&acct.uid, &f).is_ok() {
                        self.emitter
                            .emit("social_friend_updated", self.friend_to_json(&f));
                    }
                }
            }
        }

        self.emit_status_changed();

        // Trigger 14d RangeSync + pending re-decryption in background without blocking event pump
        let eng = Arc::clone(self);
        let nid = node_id.to_string();
        tokio::spawn(async move {
            let _ = eng.run_range_sync(Some(&nid)).await;
            let _ = eng.retry_pending_envelopes(None).await;
        });
    }

    fn apply_public_topology(&self, topo: &PublicTopology) {
        // Strictly require a valid 64-hex pinned topology_ed25519_pk and valid Ed25519 signature;
        // never persist unsigned/unverified topology updates!
        let Some(pk_hex) = self
            .topology_pk_hex
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .filter(|pk| hex_to_array::<32>(pk, "topology_ed25519_pk").is_ok())
        else {
            return;
        };
        if hex_to_array::<64>(&topo.topology_sig_hex, "topology_sig_hex").is_err() {
            return;
        }
        let nodes_val = serde_json::to_value(&topo.nodes).unwrap_or(Value::Null);
        if !verify_public_topology_sig(
            &pk_hex,
            topo.epoch,
            topo.updated_at_ms,
            &nodes_val,
            &topo.topology_sig_hex,
        ) {
            return;
        }
        // Reject stale epoch rollbacks against locally known topology epoch
        if let Ok(existing) = self.store.list_relays() {
            let max_epoch = existing
                .iter()
                .map(|r| r.topology_epoch)
                .max()
                .unwrap_or(0);
            if topo.epoch < max_epoch {
                return;
            }
        }

        let now = now_ms();
        let mut stored = Vec::new();
        for n in &topo.nodes {
            let preferred_ep = n
                .endpoints
                .iter()
                .find(|ep| !ep.host.trim().is_empty() && ep.port == 443)
                .or_else(|| n.endpoints.iter().find(|ep| !ep.host.trim().is_empty() && ep.port != 80))
                .or_else(|| n.endpoints.first());
            if let Some(ep) = preferred_ep {
                stored.push(StoredRelay {
                    node_id: n.node_id.clone(),
                    host: ep.host.clone(),
                    port: ep.port,
                    cert_sha256: n.cert_sha256.clone(),
                    sni: ep
                        .servername
                        .clone()
                        .unwrap_or_else(|| DEFAULT_RELAY_SNI.to_string()),
                    state: n.state.clone(),
                    priority: n.priority,
                    topology_epoch: topo.epoch,
                    topology_ed25519_pk: Some(pk_hex.clone()),
                    updated_at_ms: now,
                });
            }
        }
        if !stored.is_empty() {
            if let Err(err) = self.store.replace_relays(&stored) {
                eprintln!("[catlink-social] replace_relays(public_topology) failed: {err}");
            } else if let Some(pool) = self.current_pool() {
                let active = Self::select_connectable_relays(&stored, None);
                if !active.is_empty() {
                    pool.ensure_relays(&active);
                }
            }
        }
    }

    async fn handle_server_social_event(self: &Arc<Self>, event_name: &str, data: &Value) {
        let now = now_ms();
        match event_name {
            "dm_opened" => {
                let Ok(Some(acct)) = self.store.load_account() else {
                    return;
                };
                let Some(room_id) = data.get("room_id").and_then(|v| v.as_str()) else {
                    return;
                };
                let Some(peer_uid) = data.get("peer_uid").and_then(|v| v.as_str()) else {
                    return;
                };
                if canonical_dm_id(&acct.uid, peer_uid).ok().as_deref() != Some(room_id) {
                    return;
                }
                let peer_ed = data
                    .get("peer_ed_pk")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let peer_x = data
                    .get("peer_x_pk")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let safety_code = match (
                    hex_to_array::<32>(&peer_ed, "ed"),
                    hex_to_array::<32>(&peer_x, "x"),
                ) {
                    (Ok(ed), Ok(x)) => derive_safety_code(&ed, &x),
                    _ => String::new(),
                };
                let peer_name = data
                    .get("peer_name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        format!(
                            "好友 · {}",
                            peer_uid
                                .strip_prefix("u_")
                                .unwrap_or(peer_uid)
                                .chars()
                                .take(6)
                                .collect::<String>()
                                .to_ascii_uppercase()
                        )
                    });
                let key_epoch = data
                    .get("key_epoch")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1);
                let existing = self.store.get_friend_by_entity(room_id).ok().flatten();
                let friend = match existing {
                    Some(mut f) => {
                        if !peer_ed.is_empty() {
                            f.peer_ed25519_pk = peer_ed;
                        }
                        if !peer_x.is_empty() {
                            f.peer_x25519_pk = peer_x;
                        }
                        if !safety_code.is_empty() {
                            f.safety_code = safety_code;
                        }
                        f.status = "active".to_string();
                        f.key_epoch = f.key_epoch.max(key_epoch);
                        f.updated_at_ms = now;
                        f
                    }
                    None => StoredFriend {
                        entity_id: room_id.to_string(),
                        peer_uid: peer_uid.to_string(),
                        peer_ed25519_pk: peer_ed,
                        peer_x25519_pk: peer_x,
                        safety_code,
                        display_name: peer_name,
                        alias: None,
                        avatar_webp_b64: None,
                        profile_ver: 0,
                        blocked: false,
                        muted: false,
                        pinned: false,
                        status: "active".to_string(),
                        key_epoch,
                        dm_epoch_keys: BTreeMap::new(),
                        dm_grant_cert_json: None,
                        read_until_ts_ms: 0,
                        read_msg_id: None,
                        peer_read_until_ts_ms: 0,
                        unread_count: 0,
                        last_message_at_ms: None,
                        last_preview: None,
                        created_at_ms: now,
                        updated_at_ms: now,
                    },
                };
                if self.store.upsert_friend(&acct.uid, &friend).is_ok() {
                    self.emitter
                        .emit("social_friend_updated", self.friend_to_json(&friend));
                    let eng = Arc::clone(self);
                    let rid = room_id.to_string();
                    self.spawn_bg_net_task(async move {
                        if let Some(pool) = eng.current_pool() {
                            let _ = pool
                                .update_subscriptions(vec![rid.clone()], Vec::new())
                                .await;
                        }
                        let _ = eng.retry_pending_envelopes(Some(&rid)).await;
                    });
                }
            }
            "device_revoked" => {
                let Some(uid) = data.get("uid").and_then(|v| v.as_str()) else {
                    return;
                };
                let Some(device_id) = data.get("device_id").and_then(|v| v.as_str()) else {
                    return;
                };
                let Some(revoked_at_ms) = data.get("revoked_at_ms").and_then(|v| v.as_i64()) else {
                    return;
                };
                let Some(sig_hex) = data
                    .get("owner_sig_hex")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| hex_to_array::<64>(s, "owner_sig_hex").is_ok())
                else {
                    return;
                };

                // Strictly require known 64-hex account Ed25519 pk + valid 128-hex owner_sig_hex!
                let self_acct = self.store.load_account().ok().flatten();
                let known_acct_pk = self_acct
                    .as_ref()
                    .filter(|a| a.uid == uid)
                    .map(|a| a.ed25519_pk.clone())
                    .or_else(|| {
                        self.store
                            .get_friend_by_uid(uid)
                            .ok()
                            .flatten()
                            .map(|f| f.peer_ed25519_pk)
                    })
                    .filter(|pk| hex_to_array::<32>(pk, "account_ed25519_pk").is_ok());
                let Some(pk_hex) = known_acct_pk else {
                    return;
                };

                let notice = DeviceRevocationNotice {
                    v: 2,
                    uid: uid.to_string(),
                    device_id: device_id.to_string(),
                    revoked_at_ms,
                    owner_sig_hex: sig_hex.to_string(),
                };
                if !verify_device_revocation_notice(&notice, &pk_hex) {
                    return;
                }

                let _ = self.store.record_revoked_device(&StoredRevokedDevice {
                    uid: uid.to_string(),
                    device_id: device_id.to_string(),
                    revoked_at_ms,
                    owner_sig_hex: Some(sig_hex.to_string()),
                    recorded_at_ms: now,
                });
                let is_self_device = self_acct
                    .as_ref()
                    .is_some_and(|a| a.uid == uid && a.device_id == device_id);
                if is_self_device {
                    self.stop_wire_pool();
                    self.emitter.emit(
                        "device_revoked",
                        json!({
                            "uid": uid,
                            "device_id": device_id,
                            "revoked_at_ms": revoked_at_ms,
                            "self_revoked": true,
                        }),
                    );
                }
                self.emitter.emit(
                    "social_device_revoked",
                    json!({
                        "uid": uid,
                        "device_id": device_id,
                        "revoked_at_ms": revoked_at_ms,
                    }),
                );
            }
            "rekey_committed" => {
                let Ok(Some(acct)) = self.store.load_account() else {
                    return;
                };
                let Some(room_id) = data.get("room_id").and_then(|v| v.as_str()) else {
                    return;
                };
                let Some(wrapped_val) = data.get("wrapped_key") else {
                    return;
                };
                let Ok(wrapped) = serde_json::from_value::<KeyWrapV2>(wrapped_val.clone()) else {
                    return;
                };
                if wrapped.recipient_uid != acct.uid {
                    return;
                }
                // Spawn off the event_rx pump to prevent social_control <-> event_tx(256) deadlock
                let eng = Arc::clone(self);
                let rid = room_id.to_string();
                self.spawn_bg_net_task(async move {
                    let sender_devs = eng
                        .refresh_peer_devices_if_needed(&wrapped.sender_uid, true)
                        .await
                        .unwrap_or_default();
                    let my_id = acct.identity();
                    for dev in sender_devs {
                        if dev.revoked {
                            continue;
                        }
                        if let Ok(dpk) = hex_to_array::<32>(&dev.device_ed25519_pk, "dev_pk") {
                            if let Ok(new_key) = unwrap_epoch_key_v2(
                                &wrapped,
                                my_id.x25519_sk,
                                my_id.x25519_pk,
                                &dpk,
                            ) {
                                let _ = eng.store.save_friend_epoch_key(
                                    &rid,
                                    wrapped.new_epoch,
                                    &new_key,
                                    now_ms(),
                                );
                                let _ = eng.retry_pending_envelopes(Some(&rid)).await;
                                break;
                            }
                        }
                    }
                });
            }
            "recovery_enroll_alert" => {
                self.emitter.emit("social_recovery_alert", data.clone());
            }
            "quota_warning" => {
                self.emitter.emit("social_quota_warning", data.clone());
            }
            _ => {
                self.emitter.emit(event_name, data.clone());
            }
        }
    }

    fn emit_status_changed(&self) {
        let connected = self.connected_relays();
        self.emitter.emit(
            "social_status_changed",
            json!({
                "social_connected": !connected.is_empty(),
                "connected_relays": connected,
            }),
        );
    }

    // ---- 14d RangeSync ----

    pub(crate) fn apply_range_sync_tombstones(
        &self,
        entities: &[String],
        tombstones: &[TombstoneRecord],
        now: i64,
    ) -> usize {
        let mut applied = 0usize;
        for t in tombstones {
            if t.kind == "message" || t.kind == "msg" {
                if let Ok(Some((ent, mid))) = self.store.apply_remote_message_tombstone(
                    entities,
                    &t.target_id,
                    t.author_uid.as_deref(),
                    t.deleted_at_ms,
                    now,
                ) {
                    applied += 1;
                    self.emitter.emit(
                        "social_message_recalled",
                        json!({
                            "entity_id": ent,
                            "msg_id": mid,
                        }),
                    );
                }
            }
        }
        applied
    }

    pub async fn run_range_sync(
        self: &Arc<Self>,
        preferred_node_id: Option<&str>,
    ) -> Result<usize, String> {
        let Some(acct) = self.store.load_account()? else {
            return Ok(0);
        };
        let Some(pool) = self.current_pool() else {
            return Ok(0);
        };
        let friends = self.store.list_friends(true)?;
        let mut entities = vec![format!("u:{}", acct.uid)];
        for f in &friends {
            if f.status == "active" && !f.blocked {
                entities.push(f.entity_id.clone());
            }
        }
        let now = now_ms();
        let summary = self
            .store
            .build_range_sync_summary(&entities, SOCIAL_RETENTION_MS, now)?;
        let req = RangeSyncReq {
            req_id: format!("rs_sum_{}", random_hex(6)),
            phase: "summary".to_string(),
            entities: entities.clone(),
            tombstones: summary
                .tombstones
                .iter()
                .map(|(k, tid, ts)| TombstoneRecord {
                    kind: k.clone(),
                    target_id: tid.clone(),
                    deleted_at_ms: *ts,
                    entity_id: None,
                    author_uid: None,
                })
                .collect(),
            total_count: summary.total_count,
            total_xor_hex: summary.total_xor_hex,
            state_xor_hex: None,
            buckets: summary
                .buckets
                .iter()
                .map(|b| BucketSummary {
                    bucket_id: b.bucket_id,
                    count: b.count,
                    xor_hex: b.xor_hex.clone(),
                })
                .collect(),
            want_msg_ids: Vec::new(),
            want_states_for: Vec::new(),
        };
        let res = pool.range_sync_request(preferred_node_id, req).await?;

        // Apply remote message tombstones (recalls) using each message's real author
        self.apply_range_sync_tombstones(&entities, &res.tombstones, now);

        if res.in_sync {
            return Ok(0);
        }

        let mut missing_ids = Vec::new();
        let mut seen = BTreeSet::new();
        if let Some(diff) = res.diff_buckets {
            for ids in diff.values() {
                for mid in ids {
                    if !summary.existing_msg_ids.contains(mid) && seen.insert(mid.clone()) {
                        missing_ids.push(mid.clone());
                    }
                }
            }
        }
        let mut fetched_total = 0usize;
        for chunk in missing_ids.chunks(64) {
            let fetch_req = RangeSyncReq {
                req_id: format!("rs_get_{}", random_hex(6)),
                phase: "fetch".to_string(),
                entities: entities.clone(),
                want_msg_ids: chunk.to_vec(),
                ..Default::default()
            };
            if let Ok(fetch_res) = pool.range_sync_request(preferred_node_id, fetch_req).await {
                for env in fetch_res.envelopes {
                    if self.process_inbound_wire_envelope(&env, false).await.is_ok() {
                        fetched_total += 1;
                    }
                }
            }
        }
        Ok(fetched_total)
    }

    // ---- Device Verification & Pending Envelope Re-decryption ----

    async fn refresh_peer_devices_if_needed(
        &self,
        target_uid: &str,
        force_network: bool,
    ) -> Result<Vec<StoredDevice>, String> {
        let cached = self.store.list_devices(target_uid)?;
        if !force_network && !cached.is_empty() {
            return Ok(cached);
        }
        let Some(pool) = self.current_pool() else {
            return Ok(cached);
        };
        let Some(acct) = self.store.load_account()? else {
            return Ok(cached);
        };
        let now = now_ms();
        if target_uid == acct.uid {
            if let Ok(res) = pool.social_control("list_devices", json!({}), None).await {
                if res.ok {
                    if let Some(arr) = res
                        .data
                        .as_ref()
                        .and_then(|d| d.get("devices"))
                        .and_then(|v| v.as_array())
                    {
                        for d in arr {
                            if let Some(dev_id) = d.get("device_id").and_then(|v| v.as_str()) {
                                let existing = self.store.get_device(target_uid, dev_id).ok().flatten();
                                let mut revoked = existing
                                    .as_ref()
                                    .map(|e| e.revoked)
                                    .unwrap_or(false)
                                    || self
                                        .store
                                        .is_device_revoked(target_uid, dev_id)
                                        .unwrap_or(false);
                                // Only trust server-reported revocation if backed by valid owner_sig_hex
                                if let Some(notice_val) = d.get("revocation_notice") {
                                    if let Ok(notice) =
                                        serde_json::from_value::<DeviceRevocationNotice>(
                                            notice_val.clone(),
                                        )
                                    {
                                        if notice.uid == target_uid
                                            && notice.device_id == dev_id
                                            && verify_device_revocation_notice(
                                                &notice,
                                                &acct.ed25519_pk,
                                            )
                                        {
                                            let _ = self.store.record_revoked_device(
                                                &StoredRevokedDevice {
                                                    uid: notice.uid,
                                                    device_id: notice.device_id,
                                                    revoked_at_ms: notice.revoked_at_ms,
                                                    owner_sig_hex: Some(notice.owner_sig_hex),
                                                    recorded_at_ms: now,
                                                },
                                            );
                                            revoked = true;
                                        }
                                    }
                                }
                                let dev_pk = existing
                                    .as_ref()
                                    .map(|e| e.device_ed25519_pk.clone())
                                    .unwrap_or_default();
                                let _ = self.store.upsert_device(&StoredDevice {
                                    uid: target_uid.to_string(),
                                    device_id: dev_id.to_string(),
                                    device_ed25519_pk: dev_pk,
                                    label: d
                                        .get("label")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    platform: d
                                        .get("platform")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    issued_at_ms: d
                                        .get("issued_at_ms")
                                        .and_then(|v| v.as_i64())
                                        .unwrap_or(0),
                                    last_seen_ms: d
                                        .get("last_seen_ms")
                                        .and_then(|v| v.as_i64())
                                        .unwrap_or(0),
                                    online: d
                                        .get("online")
                                        .and_then(|v| v.as_bool())
                                        .unwrap_or(false),
                                    revoked,
                                    cert_json: existing.and_then(|e| e.cert_json),
                                    updated_at_ms: now,
                                });
                            }
                        }
                    }
                }
            }
            return self.store.list_devices(target_uid);
        }

        // Require a known, valid 64-hex account_ed25519_pk before trusting ANY peer device cert
        // or peer device revocation notice from the relay!
        let Some(expected_acct_pk) = self
            .store
            .get_friend_by_uid(target_uid)
            .ok()
            .flatten()
            .map(|f| f.peer_ed25519_pk)
            .filter(|pk| hex_to_array::<32>(pk, "peer_ed25519_pk").is_ok())
        else {
            return Ok(cached);
        };

        if let Ok(res) = pool
            .social_control("get_peer_devices", json!({ "target_uid": target_uid }), None)
            .await
        {
            if res.ok {
                if let Some(data) = res.data {
                    if let Some(devs) = data.get("devices").and_then(|v| v.as_array()) {
                        for dv in devs {
                            if let Ok(cert) = serde_json::from_value::<DeviceCert>(dv.clone()) {
                                if cert.uid == target_uid
                                    && cert
                                        .account_ed25519_pk
                                        .eq_ignore_ascii_case(&expected_acct_pk)
                                    && verify_device_cert(&cert)
                                {
                                    let _ = self.store.upsert_device(&StoredDevice {
                                        uid: cert.uid.clone(),
                                        device_id: cert.device_id.clone(),
                                        device_ed25519_pk: cert.device_ed25519_pk.clone(),
                                        label: cert.label.clone(),
                                        platform: cert.platform.clone(),
                                        issued_at_ms: cert.issued_at_ms,
                                        last_seen_ms: now,
                                        online: false,
                                        revoked: false,
                                        cert_json: serde_json::to_string(&cert).ok(),
                                        updated_at_ms: now,
                                    });
                                }
                            }
                        }
                    }
                    if let Some(revs) = data.get("revoked_devices").and_then(|v| v.as_array()) {
                        for rv in revs {
                            let Some(did) = rv.get("device_id").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            let Some(revoked_at_ms) =
                                rv.get("revoked_at_ms").and_then(|v| v.as_i64())
                            else {
                                continue;
                            };
                            let Some(sig_hex) = rv
                                .get("owner_sig_hex")
                                .and_then(|v| v.as_str())
                                .map(|s| s.trim())
                                .filter(|s| hex_to_array::<64>(s, "owner_sig_hex").is_ok())
                            else {
                                continue;
                            };
                            let notice = DeviceRevocationNotice {
                                v: 2,
                                uid: target_uid.to_string(),
                                device_id: did.to_string(),
                                revoked_at_ms,
                                owner_sig_hex: sig_hex.to_string(),
                            };
                            if !verify_device_revocation_notice(&notice, &expected_acct_pk) {
                                continue;
                            }
                            let _ = self.store.record_revoked_device(&StoredRevokedDevice {
                                uid: target_uid.to_string(),
                                device_id: did.to_string(),
                                revoked_at_ms,
                                owner_sig_hex: Some(sig_hex.to_string()),
                                recorded_at_ms: now,
                            });
                        }
                    }
                }
            }
        }
        self.store.list_devices(target_uid)
    }

    async fn resolve_sender_device_pk(
        &self,
        env: &SocialEnvelopeV2,
        expected_account_ed_pk: &str,
        allow_network_fetch: bool,
    ) -> Result<[u8; 32], String> {
        let sender_device_id = env
            .from_peer
            .split_once(':')
            .map(|(_, d)| d)
            .unwrap_or("")
            .trim();
        if sender_device_id.is_empty() {
            return Err("MISSING_SENDER_DEVICE_ID".to_string());
        }
        if self.store.is_device_revoked(&env.from_uid, sender_device_id)? {
            return Err("SENDER_DEVICE_REVOKED".to_string());
        }
        let now = now_ms();

        // 1. Check embedded sender_device_cert first
        if let Some(ref cert) = env.sender_device_cert {
            if cert.uid == env.from_uid
                && cert.device_id == sender_device_id
                && cert.account_ed25519_pk.eq_ignore_ascii_case(expected_account_ed_pk)
                && verify_device_cert(cert)
            {
                let _ = self.store.upsert_device(&StoredDevice {
                    uid: cert.uid.clone(),
                    device_id: cert.device_id.clone(),
                    device_ed25519_pk: cert.device_ed25519_pk.clone(),
                    label: cert.label.clone(),
                    platform: cert.platform.clone(),
                    issued_at_ms: cert.issued_at_ms,
                    last_seen_ms: now,
                    online: true,
                    revoked: false,
                    cert_json: serde_json::to_string(cert).ok(),
                    updated_at_ms: now,
                });
                return hex_to_array::<32>(&cert.device_ed25519_pk, "device_ed25519_pk");
            }
            return Err("INVALID_EMBEDDED_DEVICE_CERT".to_string());
        }

        // 2. Check own current device
        if let Ok(Some(acct)) = self.store.load_account() {
            if env.from_uid == acct.uid && sender_device_id == acct.device_id {
                return hex_to_array::<32>(&acct.device_ed25519_pk, "self_device_pk");
            }
        }

        // 3. Check local cached social_devices
        if let Some(dev) = self.store.get_device(&env.from_uid, sender_device_id)? {
            if dev.revoked {
                return Err("SENDER_DEVICE_REVOKED".to_string());
            }
            if !dev.device_ed25519_pk.is_empty() {
                return hex_to_array::<32>(&dev.device_ed25519_pk, "cached_device_pk");
            }
        }

        // 4. Fetch from relay via 0x50 get_peer_devices if online
        if allow_network_fetch {
            let _ = self.refresh_peer_devices_if_needed(&env.from_uid, true).await;
            if self.store.is_device_revoked(&env.from_uid, sender_device_id)? {
                return Err("SENDER_DEVICE_REVOKED".to_string());
            }
            if let Some(dev) = self.store.get_device(&env.from_uid, sender_device_id)? {
                if !dev.revoked && !dev.device_ed25519_pk.is_empty() {
                    return hex_to_array::<32>(&dev.device_ed25519_pk, "fetched_device_pk");
                }
            }
        }

        Err("MISSING_SENDER_DEVICE_CERT".to_string())
    }

    fn resolve_dm_epoch_key(
        &self,
        acct: &StoredAccount,
        friend: &StoredFriend,
        key_epoch: u64,
    ) -> Result<[u8; 32], String> {
        if let Some(hex_key) = friend.dm_epoch_keys.get(&key_epoch) {
            return hex_to_array::<32>(hex_key, "dm_epoch_key");
        }
        if key_epoch == 1 {
            let my_id = acct.identity();
            let peer_x = hex_to_array::<32>(&friend.peer_x25519_pk, "peer_x25519_pk")?;
            return derive_dm_root_key(
                my_id.x25519_sk,
                peer_x,
                &acct.uid,
                &friend.peer_uid,
                my_id.x25519_pk,
            );
        }
        Err(format!("MISSING_EPOCH_KEY:{key_epoch}"))
    }

    fn save_pending(&self, env: &SocialEnvelopeV2, reason: &str) {
        let now = now_ms();
        if let Ok(json_str) = serde_json::to_string(env) {
            let _ = self.store.save_pending_envelope(&StoredPendingEnvelope {
                msg_id: env.msg_id.clone(),
                entity_id: env.target_entity.clone(),
                from_uid: env.from_uid.clone(),
                from_peer: env.from_peer.clone(),
                key_epoch: env.key_epoch,
                envelope_json: json_str,
                reason: reason.to_string(),
                retry_count: 0,
                created_at_ms: env.created_at_ms,
                last_attempt_ms: now,
            });
        }
    }

    pub async fn process_inbound_wire_envelope(
        &self,
        wire_env: &WireRelayEnvelope,
        allow_network_fetch: bool,
    ) -> Result<bool, String> {
        let env = wire_env.to_social_v2()?;
        self.process_inbound_social_envelope(&env, allow_network_fetch)
            .await
    }

    pub async fn process_inbound_social_envelope(
        &self,
        env: &SocialEnvelopeV2,
        allow_network_fetch: bool,
    ) -> Result<bool, String> {
        let Some(acct) = self.store.load_account()? else {
            return Ok(false);
        };
        let now = now_ms();
        if env.created_at_ms > now.saturating_add(MAX_FUTURE_SKEW_MS) {
            return Err("FUTURE_TIMESTAMP_REJECTED".to_string());
        }
        let my_id = acct.identity();

        if env.enc_scheme == ENC_SCHEME_ACCOUNT_SYNC_V2 {
            let expected_self_entity = format!("u:{}", acct.uid);
            if env.from_uid != acct.uid || env.target_entity != expected_self_entity {
                return Err("ACCOUNT_SYNC_UID_MISMATCH".to_string());
            }
            let dev_pk = match self
                .resolve_sender_device_pk(env, &acct.ed25519_pk, allow_network_fetch)
                .await
            {
                Ok(pk) => pk,
                Err(e) => {
                    if e == "MISSING_SENDER_DEVICE_CERT" {
                        self.save_pending(env, &e);
                    }
                    return Err(e);
                }
            };
            let plain = match decrypt_social_envelope(env, &my_id.account_sync_key, &dev_pk) {
                Ok(p) => p,
                Err(e) => {
                    self.save_pending(env, &e);
                    return Err(e);
                }
            };
            let plain_str = std::str::from_utf8(&plain)
                .map_err(|e| format!("invalid account_sync utf8: {e}"))?;
            let val: Value = serde_json::from_str(plain_str)
                .map_err(|e| format!("invalid account_sync json: {e}"))?;
            self.apply_account_sync_payload(&acct, &val, Some(plain_str), allow_network_fetch)
                .await?;
            let _ = self.store.record_verified_envelope_digest(
                &env.target_entity,
                &env.msg_id,
                &env.plain_sha256,
                env.created_at_ms,
                now,
            );
            let _ = self.store.delete_pending_envelope(&env.msg_id);
            return Ok(true);
        }

        if env.enc_scheme == ENC_SCHEME_DM_E2EE_V2 {
            let Some(friend) = self.store.get_friend_by_entity(&env.target_entity)? else {
                self.save_pending(env, "UNKNOWN_FRIEND_ROOM");
                return Err("UNKNOWN_FRIEND_ROOM".to_string());
            };
            if friend.blocked || friend.status != "active" {
                return Err("FRIEND_BLOCKED_OR_INACTIVE".to_string());
            }
            let expected_dm_id = canonical_dm_id(&acct.uid, &friend.peer_uid)?;
            if expected_dm_id != env.target_entity {
                return Err("DM_TARGET_ENTITY_MISMATCH".to_string());
            }
            let is_self = env.from_uid == acct.uid;
            if !is_self && env.from_uid != friend.peer_uid {
                return Err("DM_SENDER_UID_MISMATCH".to_string());
            }
            let expected_acct_pk = if is_self {
                acct.ed25519_pk.as_str()
            } else {
                friend.peer_ed25519_pk.as_str()
            };
            let dev_pk = match self
                .resolve_sender_device_pk(env, expected_acct_pk, allow_network_fetch)
                .await
            {
                Ok(pk) => pk,
                Err(e) => {
                    if e == "MISSING_SENDER_DEVICE_CERT" {
                        self.save_pending(env, &e);
                    }
                    return Err(e);
                }
            };
            let epoch_key = match self.resolve_dm_epoch_key(&acct, &friend, env.key_epoch) {
                Ok(k) => k,
                Err(e) => {
                    self.save_pending(env, &e);
                    return Err(e);
                }
            };
            let plain = match decrypt_social_envelope(env, &epoch_key, &dev_pk) {
                Ok(p) => p,
                Err(e) => {
                    if e.starts_with("KEY_ID_MISMATCH") || e == "AEAD_DECRYPT_FAILED" {
                        self.save_pending(env, &e);
                    }
                    return Err(e);
                }
            };
            let val: Value = serde_json::from_slice(&plain)
                .map_err(|e| format!("invalid dm plaintext json: {e}"))?;
            self.apply_dm_plain_payload(&acct, &friend, env, &val, is_self)
                .await?;
            let _ = self.store.record_verified_envelope_digest(
                &env.target_entity,
                &env.msg_id,
                &env.plain_sha256,
                env.created_at_ms,
                now,
            );
            let _ = self.store.delete_pending_envelope(&env.msg_id);
            return Ok(true);
        }

        Err(format!("UNSUPPORTED_ENC_SCHEME: {}", env.enc_scheme))
    }

    async fn apply_dm_plain_payload(
        &self,
        acct: &StoredAccount,
        friend: &StoredFriend,
        env: &SocialEnvelopeV2,
        payload: &Value,
        is_self: bool,
    ) -> Result<(), String> {
        let now = now_ms();
        let op = payload
            .get("op")
            .and_then(|v| v.as_str())
            .unwrap_or("dm_msg");

        match op {
            "dm_msg" | "room_msg" => {
                // If sender included fresh sender_profile, refresh display_name gently
                if !is_self {
                    if let Some(sp) = payload.get("sender_profile") {
                        let name = sp.get("name").and_then(|v| v.as_str());
                        let pver = sp.get("profile_ver").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                        if pver > friend.profile_ver {
                            if let Ok(Some(uf)) = self.store.update_friend_profile_card(
                                &friend.peer_uid,
                                pver,
                                name,
                                None,
                                now,
                            ) {
                                self.emitter
                                    .emit("social_friend_updated", self.friend_to_json(&uf));
                            }
                        }
                    }
                }

                let body = payload
                    .get("body")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let in_reply_to = payload
                    .get("in_reply_to")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let reply_preview_json = payload
                    .get("reply_preview")
                    .filter(|v| !v.is_null())
                    .and_then(|v| serde_json::to_string(v).ok());
                let sticker_json = payload
                    .get("sticker")
                    .filter(|v| !v.is_null())
                    .and_then(|v| serde_json::to_string(v).ok());
                let raw_attachments = payload
                    .get("attachments")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                // Persist sensitive file_key/nonce descriptors under DPAPI for on-demand protocol decrypt,
                // and strip ALL keys before writing message metadata or projecting to WebView!
                for att in &raw_attachments {
                    if let Some(desc) = parse_descriptor_from_attachment_value(att, now) {
                        let _ = self.store.save_media_descriptor(&desc);
                    }
                }
                let (safe_atts, voice_meta) = project_safe_attachments(&raw_attachments);
                let attachments_json = if safe_atts.is_empty() {
                    None
                } else {
                    serde_json::to_string(&safe_atts).ok()
                };

                let mut meta_map = serde_json::Map::new();
                if let Some(st) = payload.get("sticker").filter(|v| !v.is_null()) {
                    meta_map.insert("sticker".to_string(), st.clone());
                }
                if let Some(rp) = payload.get("reply_preview").filter(|v| !v.is_null()) {
                    meta_map.insert("reply_preview".to_string(), rp.clone());
                }
                if !safe_atts.is_empty() {
                    meta_map.insert("attachments".to_string(), Value::Array(safe_atts));
                }
                if let Some(vm) = voice_meta {
                    meta_map.insert("voice".to_string(), vm);
                }

                let normalized_origin = if is_self {
                    "human_owner".to_string()
                } else {
                    "human_peer".to_string()
                };
                let initial_receipt = if is_self {
                    if env.created_at_ms <= friend.peer_read_until_ts_ms {
                        "read"
                    } else {
                        "sent"
                    }
                } else {
                    "delivered"
                };

                let stored_msg = StoredMessage {
                    msg_id: env.msg_id.clone(),
                    dedupe_key: env.dedupe_key.clone(),
                    entity_id: env.target_entity.clone(),
                    from_uid: env.from_uid.clone(),
                    from_peer: env.from_peer.clone(),
                    from_machine: env.from_machine.clone(),
                    origin_kind: normalized_origin,
                    is_self,
                    op: op.to_string(),
                    body,
                    in_reply_to,
                    reply_preview_json,
                    sticker_json,
                    attachments_json,
                    meta_json: Value::Object(meta_map).to_string(),
                    plain_sha256: env.plain_sha256.clone(),
                    key_epoch: env.key_epoch,
                    social_receipt: initial_receipt.to_string(),
                    recalled: false,
                    created_at_ms: env.created_at_ms,
                    local_seq: 0,
                    updated_at_ms: now,
                };

                let (inserted, saved) = self.store.insert_message(&stored_msg)?;
                if inserted {
                    let latest_friend = self
                        .store
                        .get_friend_by_entity(&env.target_entity)?
                        .unwrap_or_else(|| friend.clone());
                    let view = self.message_to_clean_view(&saved, acct, Some(&latest_friend));
                    self.emitter.emit("message", view);
                    self.emitter
                        .emit("social_friend_updated", self.friend_to_json(&latest_friend));

                    // Send delivery state track stage=2 to relay so sender gets double grey tick
                    if !is_self {
                        if let Some(pool) = self.current_pool() {
                            pool.send_state_track(&StateTrackUpdate {
                                msg_id: env.msg_id.clone(),
                                target_entity: env.target_entity.clone(),
                                from_peer: env.from_peer.clone(),
                                reporter_peer: acct.peer_id(),
                                stage: 2,
                                ack_seq: 1,
                                result: Some("done".to_string()),
                                note: None,
                                meta: json!({}),
                                updated_at_ms: now,
                            })
                            .await;
                        }
                    }
                }
            }
            "dm_read_receipt" => {
                if !is_self {
                    let raw_read_until = payload
                        .get("read_until_ts_ms")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(env.created_at_ms);
                    let read_until = raw_read_until.min(now.saturating_add(MAX_READ_RECEIPT_SKEW_MS));
                    let read_msg_id = payload
                        .get("read_msg_id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let _ = self
                        .store
                        .update_peer_read_receipt(&env.target_entity, read_until, now)?;
                    self.emitter.emit(
                        "social_read_receipt",
                        json!({
                            "entity_id": env.target_entity,
                            "read_until_ts_ms": read_until,
                            "read_msg_id": read_msg_id,
                            "is_peer": true,
                        }),
                    );
                }
            }
            "dm_profile_card" => {
                if !is_self {
                    let pver = payload
                        .get("profile_ver")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    let dname = payload.get("display_name").and_then(|v| v.as_str());
                    let safe_avatar = match payload.get("avatar_webp_b64").and_then(|v| v.as_str()) {
                        Some(raw_av) => match sanitize_inbound_avatar_b64(raw_av) {
                            Ok(clean) => Some(clean),
                            Err(_) => None,
                        },
                        None => None,
                    };
                    if let Some(updated) = self.store.update_friend_profile_card(
                        &friend.peer_uid,
                        pver,
                        dname,
                        safe_avatar.as_deref(),
                        now,
                    )? {
                        self.emitter
                            .emit("social_friend_updated", self.friend_to_json(&updated));
                    }
                }
            }
            "dm_recall" => {
                if let Some(target_msg_id) = payload.get("target_msg_id").and_then(|v| v.as_str()) {
                    if self.store.recall_message(
                        &env.target_entity,
                        target_msg_id,
                        &env.from_uid,
                        now,
                    )? {
                        self.emitter.emit(
                            "social_message_recalled",
                            json!({
                                "entity_id": env.target_entity,
                                "msg_id": target_msg_id,
                            }),
                        );
                    }
                }
            }
            "dm_typing" => {
                if !is_self {
                    self.emitter.emit(
                        "social_typing",
                        json!({
                            "entity_id": env.target_entity,
                            "peer_uid": env.from_uid,
                            "ts_ms": env.created_at_ms,
                        }),
                    );
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn apply_account_sync_payload(
        &self,
        acct: &StoredAccount,
        payload: &Value,
        raw_plain_json: Option<&str>,
        allow_network_sub_update: bool,
    ) -> Result<(), String> {
        let now = now_ms();
        let op = payload.get("op").and_then(|v| v.as_str()).unwrap_or("");
        match op {
            "sync_read" => {
                if let Some(entity_id) = payload.get("entity_id").and_then(|v| v.as_str()) {
                    let ts = payload
                        .get("read_until_ts_ms")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(now);
                    let mid = payload.get("read_msg_id").and_then(|v| v.as_str());
                    let unread = self.store.mark_friend_read(entity_id, ts, mid, now)?;
                    self.emitter.emit(
                        "read_sync",
                        json!({
                            "entity_id": entity_id,
                            "read_until_ts_ms": ts,
                            "read_msg_id": mid,
                            "unread_count": unread,
                        }),
                    );
                }
            }
            "sync_pref" => {
                if let Some(entity_id) = payload.get("entity_id").and_then(|v| v.as_str()) {
                    let muted = payload.get("muted").and_then(|v| v.as_bool());
                    let pinned = payload.get("pinned").and_then(|v| v.as_bool());
                    if let Some(f) = self.store.update_friend_pref(entity_id, muted, pinned, now)? {
                        self.emitter
                            .emit("social_friend_updated", self.friend_to_json(&f));
                    }
                }
            }
            "sync_friend_book" => {
                if let Some(arr) = payload.get("friends").and_then(|v| v.as_array()) {
                    let mut new_subs = Vec::new();
                    for item in arr {
                        let Some(peer_uid) = item.get("peer_uid").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let Ok(dm_id) = canonical_dm_id(&acct.uid, peer_uid) else {
                            continue;
                        };
                        let updated_at = item
                            .get("updated_at_ms")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(now);
                        let existing = self.store.get_friend_by_entity(&dm_id)?;
                        if let Some(ref ex) = existing {
                            if updated_at < ex.updated_at_ms {
                                continue;
                            }
                        }
                        let removed = item
                            .get("removed")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let blocked = item
                            .get("blocked")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let ed_pk = item
                            .get("ed_pk")
                            .and_then(|v| v.as_str())
                            .unwrap_or_else(|| {
                                existing
                                    .as_ref()
                                    .map(|e| e.peer_ed25519_pk.as_str())
                                    .unwrap_or("")
                            })
                            .to_string();
                        let x_pk = item
                            .get("x_pk")
                            .and_then(|v| v.as_str())
                            .unwrap_or_else(|| {
                                existing
                                    .as_ref()
                                    .map(|e| e.peer_x25519_pk.as_str())
                                    .unwrap_or("")
                            })
                            .to_string();
                        let safety_code = match (
                            hex_to_array::<32>(&ed_pk, "ed"),
                            hex_to_array::<32>(&x_pk, "x"),
                        ) {
                            (Ok(ed), Ok(x)) => derive_safety_code(&ed, &x),
                            _ => existing
                                .as_ref()
                                .map(|e| e.safety_code.clone())
                                .unwrap_or_default(),
                        };
                        let dname = item
                            .get("display_name")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.to_string())
                            .or_else(|| existing.as_ref().map(|e| e.display_name.clone()))
                            .unwrap_or_else(|| format!("好友 · {}", &peer_uid[2..8.min(peer_uid.len())]));
                        let alias = item
                            .get("alias")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());

                        let friend = StoredFriend {
                            entity_id: dm_id.clone(),
                            peer_uid: peer_uid.to_string(),
                            peer_ed25519_pk: ed_pk,
                            peer_x25519_pk: x_pk,
                            safety_code,
                            display_name: dname,
                            alias,
                            avatar_webp_b64: existing.as_ref().and_then(|e| e.avatar_webp_b64.clone()),
                            profile_ver: existing.as_ref().map(|e| e.profile_ver).unwrap_or(0),
                            blocked,
                            muted: existing.as_ref().map(|e| e.muted).unwrap_or(false),
                            pinned: existing.as_ref().map(|e| e.pinned).unwrap_or(false),
                            status: if removed {
                                "left".to_string()
                            } else if blocked {
                                "blocked".to_string()
                            } else {
                                "active".to_string()
                            },
                            key_epoch: existing.as_ref().map(|e| e.key_epoch).unwrap_or(1),
                            dm_epoch_keys: existing
                                .as_ref()
                                .map(|e| e.dm_epoch_keys.clone())
                                .unwrap_or_default(),
                            dm_grant_cert_json: existing
                                .as_ref()
                                .and_then(|e| e.dm_grant_cert_json.clone()),
                            read_until_ts_ms: existing.as_ref().map(|e| e.read_until_ts_ms).unwrap_or(0),
                            read_msg_id: existing.as_ref().and_then(|e| e.read_msg_id.clone()),
                            peer_read_until_ts_ms: existing
                                .as_ref()
                                .map(|e| e.peer_read_until_ts_ms)
                                .unwrap_or(0),
                            unread_count: existing.as_ref().map(|e| e.unread_count).unwrap_or(0),
                            last_message_at_ms: existing.as_ref().and_then(|e| e.last_message_at_ms),
                            last_preview: existing.as_ref().and_then(|e| e.last_preview.clone()),
                            created_at_ms: existing.as_ref().map(|e| e.created_at_ms).unwrap_or(now),
                            updated_at_ms: updated_at,
                        };
                        if self.store.upsert_friend(&acct.uid, &friend).is_ok() {
                            if removed {
                                self.emitter.emit(
                                    "social_friend_removed",
                                    json!({ "entity_id": dm_id, "peer_uid": peer_uid }),
                                );
                            } else {
                                new_subs.push(dm_id);
                                self.emitter
                                    .emit("social_friend_updated", self.friend_to_json(&friend));
                            }
                        }
                    }
                    if !new_subs.is_empty() {
                        if let Some(pool) = self.current_pool() {
                            if allow_network_sub_update {
                                let _ = pool.update_subscriptions(new_subs, Vec::new()).await;
                            } else {
                                let sem = Arc::clone(&self.bg_net_sem);
                                tokio::spawn(async move {
                                    let Ok(_permit) = sem.acquire_owned().await else {
                                        return;
                                    };
                                    let _ = pool.update_subscriptions(new_subs, Vec::new()).await;
                                });
                            }
                        }
                    }
                }
            }
            "sync_profile" => {
                if let Ok(Some(mut fresh)) = self.store.load_account() {
                    let pver = payload
                        .get("profile_ver")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    if pver > fresh.profile_ver {
                        if let Some(name) = payload.get("display_name").and_then(|v| v.as_str()) {
                            if !name.trim().is_empty() {
                                fresh.display_name = name.trim().to_string();
                            }
                        }
                        if let Some(av) = payload.get("avatar_webp_b64") {
                            if av.is_null() {
                                fresh.avatar_webp_b64 = None;
                            } else if let Some(av_str) = av.as_str() {
                                if let Ok(clean) = sanitize_inbound_avatar_b64(av_str) {
                                    fresh.avatar_webp_b64 = Some(clean);
                                }
                            }
                        }
                        fresh.profile_ver = pver;
                        fresh.updated_at_ms = now;
                        let _ = self.store.save_account(&fresh);
                    }
                }
            }
            "sync_domain_operator_cert" => {
                // Enforce JCS-Lite strict JSON on raw plaintext to block duplicate keys / floats
                let strict_payload = if let Some(raw) = raw_plain_json {
                    match array_pass::parse_jcs_lite_json(raw) {
                        Ok(v) => v,
                        Err(_) => return Ok(()),
                    }
                } else {
                    payload.clone()
                };
                if let Some(target_dev) = strict_payload
                    .get("target_device_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if target_dev != acct.device_id {
                        return Ok(());
                    }
                }
                let Some(cert_val) = strict_payload
                    .get("delegation_cert")
                    .or_else(|| strict_payload.get("cert"))
                    .or_else(|| strict_payload.get("operator_cert"))
                else {
                    return Ok(());
                };
                let Ok(cert) =
                    serde_json::from_value::<array_pass::AdminDelegationCert>(cert_val.clone())
                else {
                    return Ok(());
                };

                // Strict guards: self device_ed25519_pk, kind=domain_operator, zero bit6 / unknown bits
                if cert.kind != "domain_operator"
                    || !cert
                        .delegatee_pk
                        .eq_ignore_ascii_case(&acct.device_ed25519_pk)
                    || (cert.perm_mask & array_pass::PERM_MANAGE_DELEGATIONS) != 0
                    || (cert.perm_mask & array_pass::PERM_UNKNOWN_MASK) != 0
                {
                    return Ok(());
                }

                if let Some(topo_val) = strict_payload
                    .get("domain_topology")
                    .filter(|v| v.is_object())
                {
                    let _ = self.apply_incoming_domain_topology_value(topo_val, false, now);
                }

                let existing_topo = self
                    .array_store
                    .load_domain_topology(&cert.domain_id)
                    .ok()
                    .flatten();
                let state = self.array_store.load_array_state().unwrap_or_default();
                let expected_root_hex = if let Some(ref t) = existing_topo {
                    if !cert
                        .delegator_root_pk
                        .eq_ignore_ascii_case(&t.domain_root_pk)
                    {
                        return Ok(());
                    }
                    if t.revoked_delegations
                        .iter()
                        .any(|r| r == &cert.delegation_id)
                    {
                        return Ok(());
                    }
                    t.domain_root_pk.clone()
                } else if state.domain_id == cert.domain_id && !state.domain_root_pk.is_empty() {
                    if !cert
                        .delegator_root_pk
                        .eq_ignore_ascii_case(&state.domain_root_pk)
                    {
                        return Ok(());
                    }
                    state.domain_root_pk.clone()
                } else {
                    cert.delegator_root_pk.clone()
                };
                let Ok(expected_root_pk) =
                    array_pass::hex_to_fixed_lower::<32>(&expected_root_hex, "domain_root_pk")
                else {
                    return Ok(());
                };
                if self
                    .array_store
                    .save_verified_domain_operator_cert(&cert, &expected_root_pk, now)
                    .is_ok()
                {
                    self.sync_pool_array_auth_credentials();
                    self.emit_array_status_updated();
                }
            }
            "revoke_domain_operator_cert" => {
                let target_dev = payload
                    .get("target_device_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(td) = target_dev {
                    if td != acct.device_id {
                        return Ok(());
                    }
                }
                let delegation_id = payload
                    .get("delegation_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let domain_id = payload
                    .get("domain_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let mut revoked_domain: Option<String> = None;
                let mut revoked_dlg_out = delegation_id.unwrap_or("").to_string();
                if let Some(did_str) = delegation_id {
                    if let Ok(Some(dom)) = self
                        .array_store
                        .delete_domain_operator_cert_by_delegation_id(did_str, domain_id, now)
                    {
                        revoked_domain = Some(dom);
                    }
                } else if target_dev == Some(acct.device_id.as_str()) {
                    if let Some(dom) = domain_id {
                        if let Ok(Some(existing)) = self.array_store.load_domain_operator_cert(dom) {
                            revoked_dlg_out = existing.cert.delegation_id;
                        }
                        if self
                            .array_store
                            .delete_domain_operator_cert(dom, now)
                            .unwrap_or(false)
                        {
                            revoked_domain = Some(dom.to_string());
                        }
                    }
                }
                if let Some(dom) = revoked_domain {
                    self.sync_pool_array_auth_credentials();
                    self.emitter.emit(
                        "delegation_revoked",
                        json!({
                            "domain_id": dom,
                            "delegation_id": revoked_dlg_out,
                        }),
                    );
                    self.emit_array_status_updated();
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub async fn retry_pending_envelopes(&self, entity_id: Option<&str>) -> Result<usize, String> {
        let pending = self.store.list_pending_envelopes(entity_id, 200)?;
        let mut recovered = 0usize;
        for item in pending {
            if let Ok(env) = serde_json::from_str::<SocialEnvelopeV2>(&item.envelope_json) {
                if self.process_inbound_social_envelope(&env, true).await.is_ok() {
                    recovered += 1;
                }
            } else {
                let _ = self.store.delete_pending_envelope(&item.msg_id);
            }
        }
        Ok(recovered)
    }

    // ---- Outbound Account Sync Helper ----

    async fn send_account_sync(&self, acct: &StoredAccount, plain_payload: Value) {
        let Some(pool) = self.current_pool() else {
            return;
        };
        if !pool.is_connected() {
            return;
        }
        let my_id = acct.identity();
        let now = now_ms();
        let msg_id = format!("sync_{}_{}", now, random_hex(4));
        let dedupe_key = format!("dk_{}", random_hex(8));
        let target_entity = format!("u:{}", acct.uid);
        let plain_bytes = match serde_json::to_vec(&plain_payload) {
            Ok(b) => b,
            Err(_) => return,
        };
        if let Ok(enc) = encrypt_social_envelope(
            ENC_SCHEME_ACCOUNT_SYNC_V2,
            &my_id.account_sync_key,
            1,
            &msg_id,
            &dedupe_key,
            &acct.uid,
            &acct.peer_id(),
            std::env::consts::OS,
            &target_entity,
            "account_sync",
            now,
            DEFAULT_TTL_SEC,
            "none",
            &plain_bytes,
            &acct.device_ed25519_seed,
            Some(acct.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        ) {
            if pool
                .fanout_envelope(&enc.envelope, Some(Duration::from_secs(6)))
                .await
                .is_ok()
            {
                let _ = self.store.record_verified_envelope_digest(
                    &target_entity,
                    &msg_id,
                    &enc.envelope.plain_sha256,
                    now,
                    now,
                );
            }
        }
    }

    async fn sync_friend_book_entry(&self, acct: &StoredAccount, friend: &StoredFriend) {
        let payload = json!({
            "v": 2,
            "op": "sync_friend_book",
            "friends": [{
                "peer_uid": friend.peer_uid,
                "dm_id": friend.entity_id,
                "ed_pk": friend.peer_ed25519_pk,
                "x_pk": friend.peer_x25519_pk,
                "alias": friend.alias,
                "display_name": friend.display_name,
                "blocked": friend.blocked,
                "removed": friend.status == "left",
                "updated_at_ms": friend.updated_at_ms,
            }],
        });
        self.send_account_sync(acct, payload).await;
    }

    // ---- Projection Helpers (100% aligned with socialTypes.ts & api/types.ts) ----

    fn build_identity_profile(&self, acct: Option<&StoredAccount>) -> Value {
        let connected = self.connected_relays();
        let Some(a) = acct else {
            return json!({
                "initialized": false,
                "uid": "",
                "safety_code": "",
                "device_id": "",
                "display_name": "",
                "avatar_webp_b64": Value::Null,
                "avatar_url": Value::Null,
                "ed25519_pk": "",
                "x25519_pk": "",
                "role": "friend",
                "social_connected": false,
                "connected_relays": [],
                "social_media_base_url": social_media_base_url(),
                "settings": {
                    "allow_direct_add": true,
                    "show_online_presence": true,
                    "send_read_receipts": true,
                    "min_card_ver": 1
                },
                "devices": []
            });
        };
        let avatar_url = a.avatar_webp_b64.as_ref().map(|b64| {
            if b64.starts_with("data:") {
                b64.clone()
            } else {
                format!("data:image/webp;base64,{b64}")
            }
        });
        let devices = self.list_devices_json(a);
        json!({
            "initialized": true,
            "uid": a.uid,
            "safety_code": a.safety_code,
            "device_id": a.device_id,
            "display_name": a.display_name,
            "avatar_webp_b64": a.avatar_webp_b64,
            "avatar_url": avatar_url,
            "ed25519_pk": a.ed25519_pk,
            "x25519_pk": a.x25519_pk,
            "role": a.role,
            "social_connected": !connected.is_empty(),
            "connected_relays": connected,
            "social_media_base_url": social_media_base_url(),
            "settings": {
                "allow_direct_add": a.allow_direct_add,
                "show_online_presence": a.show_online_presence,
                "send_read_receipts": a.send_read_receipts,
                "min_card_ver": a.min_card_ver,
            },
            "devices": devices,
        })
    }

    fn list_devices_json(&self, acct: &StoredAccount) -> Vec<Value> {
        let mut list = self.store.list_devices(&acct.uid).unwrap_or_default();
        if !list.iter().any(|d| d.device_id == acct.device_id) {
            list.insert(
                0,
                StoredDevice {
                    uid: acct.uid.clone(),
                    device_id: acct.device_id.clone(),
                    device_ed25519_pk: acct.device_ed25519_pk.clone(),
                    label: acct.device_cert.label.clone(),
                    platform: acct.device_cert.platform.clone(),
                    issued_at_ms: acct.device_cert.issued_at_ms,
                    last_seen_ms: now_ms(),
                    online: !self.connected_relays().is_empty(),
                    revoked: false,
                    cert_json: None,
                    updated_at_ms: acct.updated_at_ms,
                },
            );
        }
        list.into_iter()
            .map(|d| {
                let is_current = d.device_id == acct.device_id;
                json!({
                    "device_id": d.device_id,
                    "label": d.label,
                    "platform": d.platform,
                    "issued_at_ms": d.issued_at_ms,
                    "last_seen_ms": d.last_seen_ms,
                    "online": if is_current { !self.connected_relays().is_empty() } else { d.online },
                    "revoked": d.revoked,
                    "is_current": is_current,
                })
            })
            .collect()
    }

    fn friend_to_json(&self, f: &StoredFriend) -> Value {
        let avatar_url = f.avatar_webp_b64.as_ref().map(|b64| {
            if b64.starts_with("data:") {
                b64.clone()
            } else {
                format!("data:image/webp;base64,{b64}")
            }
        });
        json!({
            "entity_id": f.entity_id,
            "peer_uid": f.peer_uid,
            "display_name": f.display_name,
            "alias": f.alias,
            "safety_code": f.safety_code,
            "avatar_url": avatar_url,
            "online": self.is_peer_online(&f.peer_uid),
            "blocked": f.blocked,
            "muted": f.muted,
            "pinned": f.pinned,
            "unread_count": f.unread_count,
            "last_message_at_ms": f.last_message_at_ms,
            "last_preview": f.last_preview,
            "key_epoch": f.key_epoch,
            "status": f.status,
        })
    }

    fn message_to_clean_view(
        &self,
        m: &StoredMessage,
        acct: &StoredAccount,
        friend: Option<&StoredFriend>,
    ) -> Value {
        let is_self = m.from_uid == acct.uid;
        let normalized_origin = if is_self {
            "human_owner"
        } else if m.origin_kind == "agent_in_room" {
            "agent_in_room"
        } else {
            "human_peer"
        };
        let sender_title = if is_self {
            acct.display_name.clone()
        } else {
            friend
                .and_then(|f| {
                    f.alias
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .or(Some(f.display_name.as_str()))
                })
                .unwrap_or("好友")
                .to_string()
        };
        let meta = if m.recalled {
            json!({})
        } else {
            let mut map = serde_json::from_str::<serde_json::Map<String, Value>>(&m.meta_json)
                .unwrap_or_default();
            // Always strip legacy `social_attachments` and ensure `attachments` is strictly key-free
            let legacy_atts = map
                .remove("social_attachments")
                .and_then(|v| v.as_array().cloned());
            let raw_atts = map
                .get("attachments")
                .and_then(|v| v.as_array().cloned())
                .or(legacy_atts)
                .or_else(|| {
                    m.attachments_json
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
                });
            if let Some(raw_list) = raw_atts {
                let (safe_atts, voice_meta) = project_safe_attachments(&raw_list);
                if safe_atts.is_empty() {
                    map.remove("attachments");
                } else {
                    map.insert("attachments".to_string(), Value::Array(safe_atts));
                }
                if let Some(vm) = voice_meta {
                    match map.get_mut("voice").and_then(|v| v.as_object_mut()) {
                        Some(existing_voice) => {
                            if let Some(vm_obj) = vm.as_object() {
                                for (k, v) in vm_obj {
                                    existing_voice.entry(k.clone()).or_insert_with(|| v.clone());
                                }
                            }
                            existing_voice.remove("file_key_b64");
                            existing_voice.remove("base_nonce_hex");
                        }
                        None => {
                            map.insert("voice".to_string(), vm);
                        }
                    }
                }
            }
            Value::Object(map)
        };
        let body = if m.recalled {
            "（消息已撤回）".to_string()
        } else {
            m.body.clone()
        };
        json!({
            "msg_id": m.msg_id,
            "dedupe_key": m.dedupe_key,
            "target_entity": m.entity_id,
            "from_peer": m.from_peer,
            "from_machine": "",
            "origin_kind": normalized_origin,
            "is_self": is_self,
            "sender_uid": m.from_uid,
            "social_receipt": m.social_receipt,
            "external_event_id": Value::Null,
            "created_at_ms": m.created_at_ms,
            "local_cursor_seq": m.local_seq,
            "plain_sha256": m.plain_sha256,
            "op": if m.recalled { "dm_recall" } else { m.op.as_str() },
            "source": "social_e2ee_v2",
            "recipients": [m.entity_id],
            "in_reply_to": m.in_reply_to,
            "floor_number": Value::Null,
            "body": body,
            "meta": meta,
            "bundle_ref": Value::Null,
            "sender_display": {
                "title": sender_title,
                "host": "catlink-social",
                "machine_id": "",
            },
            "states": [],
        })
    }

    // ---- Account Initialization Helper ----

    fn create_local_account(
        &self,
        master_seed: [u8; 32],
        display_name: &str,
        device_label: Option<&str>,
        pending_enroll_token: Option<String>,
        pending_recovery_enroll: bool,
    ) -> Result<StoredAccount, String> {
        let now = now_ms();
        let id = derive_account_identity(&master_seed);
        let device_id = format!("d_{}", random_hex(8));
        let dev_seed = random_bytes::<32>();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);
        let default_label = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("CatLink-{}", std::env::consts::OS));
        let label = device_label
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_label);
        let platform = match std::env::consts::OS {
            "windows" => "windows",
            "macos" => "macos",
            "linux" => "linux",
            other => other,
        };
        let cert = sign_device_cert(&id, &device_id, &dev_pk, label, platform, now)?;
        let clean_name = display_name.trim();
        let final_name = if clean_name.is_empty() {
            "猫猫新朋友"
        } else {
            clean_name
        };

        let acct = StoredAccount {
            uid: id.uid.clone(),
            master_seed,
            ed25519_pk: hex::encode(id.ed25519_pk),
            x25519_pk: hex::encode(id.x25519_pk),
            safety_code: id.safety_code.clone(),
            device_id: device_id.clone(),
            device_ed25519_seed: dev_seed,
            device_ed25519_pk: hex::encode(dev_pk),
            device_cert: cert.clone(),
            display_name: final_name.to_string(),
            avatar_webp_b64: None,
            profile_ver: 1,
            role: "friend".to_string(),
            allow_direct_add: true,
            show_online_presence: true,
            send_read_receipts: true,
            min_card_ver: 1,
            card_ver: 1,
            account_cert_json: None,
            pending_admission_card_b64: None,
            pending_enroll_token,
            pending_recovery_enroll,
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.store.save_account(&acct)?;
        let _ = self.store.upsert_device(&StoredDevice {
            uid: acct.uid.clone(),
            device_id: acct.device_id.clone(),
            device_ed25519_pk: acct.device_ed25519_pk.clone(),
            label: cert.label,
            platform: cert.platform,
            issued_at_ms: cert.issued_at_ms,
            last_seen_ms: now,
            online: false,
            revoked: false,
            cert_json: serde_json::to_string(&acct.device_cert).ok(),
            updated_at_ms: now,
        });
        Ok(acct)
    }

    // ---- Unified RPC Dispatcher (All 21+ Methods) ----

    pub async fn dispatch(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, String> {
        match method {
            // 0. get_media_base_url
            "get_media_base_url" => Ok(json!({
                "base_url": social_media_base_url(),
                "social_media_base_url": social_media_base_url(),
                "scheme": SOCIAL_MEDIA_PROTOCOL_SCHEME,
            })),

            // 1. get_identity
            "get_identity" => {
                let acct = self.store.load_account()?;
                if acct.is_some() {
                    let _ = self.ensure_connected_if_ready(false);
                }
                Ok(self.build_identity_profile(acct.as_ref()))
            }

            // 2. init_identity
            "init_identity" => {
                let display_name = params
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("猫猫新朋友")
                    .trim();
                let acct = match self.store.load_account()? {
                    Some(mut existing) => {
                        if !display_name.is_empty() && display_name != existing.display_name {
                            existing.display_name = display_name.to_string();
                            existing.profile_ver = existing.profile_ver.saturating_add(1);
                            existing.updated_at_ms = now_ms();
                            self.store.save_account(&existing)?;
                        }
                        existing
                    }
                    None => self.create_local_account(
                        random_bytes::<32>(),
                        display_name,
                        None,
                        None,
                        false,
                    )?,
                };
                let _ = self.ensure_connected_if_ready(false);
                Ok(self.build_identity_profile(Some(&acct)))
            }

            // 3. create_friend_card
            "create_friend_card" => {
                let mut acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份，请先创建本地身份".to_string())?;
                let relays = self.store.list_relays()?;
                let home_relays: Vec<CardRelayEndpoint> = Self::select_connectable_relays(&relays, None)
                    .into_iter()
                    .take(8)
                    .collect();
                if home_relays.is_empty() {
                    return Err("尚未配置云中继入口节点，请先扫描一张邀请名片码或导入中继节点".to_string());
                }

                let reusable = params
                    .get("reusable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let include_admission = params
                    .get("include_admission")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(acct.role == "owner");
                let default_max_uses: u64 = if reusable { 20 } else { 1 };
                let default_ttl_hours: u64 = if reusable { 168 } else { 24 };
                let max_uses = params
                    .get("max_uses")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(default_max_uses)
                    .clamp(1, 1000) as u16;
                let ttl_hours = params
                    .get("ttl_hours")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(default_ttl_hours)
                    .clamp(1, 24 * 365);
                let rotate = params
                    .get("rotate")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let now = now_ms();
                if rotate {
                    acct.card_ver = acct.card_ver.saturating_add(1);
                    acct.min_card_ver = acct.min_card_ver.max(acct.card_ver);
                    acct.updated_at_ms = now;
                    self.store.save_account(&acct)?;
                    if let Some(pool) = self.current_pool() {
                        let _ = pool
                            .social_control(
                                "update_privacy",
                                json!({ "min_card_ver": acct.min_card_ver }),
                                None,
                            )
                            .await;
                    }
                }

                let exp_sec = ((now / 1000) as u64).saturating_add(ttl_hours * 3600) as u32;
                let id = acct.identity();
                let adm_input = if include_admission && acct.role == "owner" {
                    Some(AdmissionTicketInput {
                        tid_raw8: random_bytes::<8>(),
                        issuer_node_id: home_relays[0].node_id.clone(),
                        exp_sec,
                        max_uses,
                        owner_ed25519_seed: id.ed25519_seed,
                    })
                } else {
                    None
                };

                let encoded = encode_friend_card_f1(
                    &id,
                    &acct.display_name,
                    acct.card_ver,
                    random_bytes::<8>(),
                    exp_sec,
                    reusable,
                    &home_relays,
                    adm_input.as_ref(),
                )?;
                Ok(json!({
                    "uri": encoded.uri,
                    "uid": acct.uid,
                    "safety_code": acct.safety_code,
                    "display_name": acct.display_name,
                    "card_ver": acct.card_ver,
                    "cid_hex": encoded.cid,
                    "expires_at_ms": (exp_sec as i64) * 1000,
                    "reusable": reusable,
                    "has_admission": adm_input.is_some(),
                    "relays_count": home_relays.len(),
                    "char_length": encoded.uri.len(),
                }))
            }

            // 4. add_friend (supports pure-desktop friend cold-start via f1#!)
            "add_friend" => {
                let card_uri = params
                    .get("card_uri")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "请提供好友名片码（catlink://f1#...）".to_string())?;
                let alias = params
                    .get("alias")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                // 1. Decode & verify Ed25519 card_sig BEFORE connecting to any relay!
                let raw_card_bytes = decode_friend_card_f1_uri_raw(card_uri)?;
                let decoded = decode_friend_card_f1_bytes(&raw_card_bytes, None)?;
                let now = now_ms();
                if decoded.card_exp_sec > 0 && (now / 1000) > (decoded.card_exp_sec as i64) {
                    return Err("该好友名片码已过期，请让对方重新生成".to_string());
                }

                // 2. Auto-initialize local identity if this is a brand-new friend desktop app
                let mut acct = match self.store.load_account()? {
                    Some(a) => a,
                    None => self.create_local_account(
                        random_bytes::<32>(),
                        "猫猫新朋友",
                        None,
                        None,
                        false,
                    )?,
                };
                if decoded.uid == acct.uid {
                    return Err("不能添加自己为好友".to_string());
                }
                let dm_id = canonical_dm_id(&acct.uid, &decoded.uid)?;
                let already_added = self
                    .store
                    .get_friend_by_entity(&dm_id)?
                    .is_some_and(|f| f.status == "active");

                // 3. Persist card home_relays & pending admission ticket (if not yet registered)
                let stored_relays: Vec<StoredRelay> = decoded
                    .home_relays
                    .iter()
                    .enumerate()
                    .map(|(idx, r)| StoredRelay {
                        node_id: r.node_id.clone(),
                        host: r.host.clone(),
                        port: r.port,
                        cert_sha256: r.cert_sha256.clone(),
                        sni: r.sni.clone(),
                        state: "ACTIVE".to_string(),
                        priority: 100u32.saturating_sub(idx as u32),
                        topology_epoch: 0,
                        topology_ed25519_pk: None,
                        updated_at_ms: now,
                    })
                    .collect();
                self.store.upsert_friend_card_relays(&stored_relays)?;

                let card_b64 = B64_STD.encode(&raw_card_bytes);
                let need_restart_for_adm =
                    acct.account_cert_json.is_none() && decoded.admission.is_some();
                if need_restart_for_adm {
                    acct.pending_admission_card_b64 = Some(card_b64.clone());
                    acct.updated_at_ms = now;
                    self.store.save_account(&acct)?;
                }

                // 4. Connect multi-cloud relay pool & open_dm via 0x50 SOCIAL_CONTROL
                self.ensure_connected_if_ready(need_restart_for_adm)?;
                let pool = self
                    .current_pool()
                    .ok_or_else(|| "无法启动云中继连接池".to_string())?;
                pool.wait_any_connected(Duration::from_secs(12)).await?;

                let open_res = pool
                    .social_control(
                        "open_dm",
                        json!({
                            "target_uid": decoded.uid,
                            "card_bytes_b64": card_b64,
                        }),
                        Some(Duration::from_secs(12)),
                    )
                    .await?;
                if !open_res.ok {
                    let code = open_res
                        .error_code
                        .unwrap_or_else(|| "OPEN_DM_FAILED".to_string());
                    let msg = open_res.error_message.unwrap_or_else(|| code.clone());
                    return Err(format!("{code}: {msg}"));
                }

                let data = open_res.data.unwrap_or_else(|| json!({}));
                let key_epoch = data
                    .get("key_epoch")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1);
                let dm_grant_json = data
                    .get("dm_grant_cert")
                    .filter(|v| !v.is_null())
                    .and_then(|v| serde_json::to_string(v).ok());

                let existing = self.store.get_friend_by_entity(&dm_id)?;
                let friend = StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: decoded.uid.clone(),
                    peer_ed25519_pk: decoded.account_ed25519_pk.clone(),
                    peer_x25519_pk: decoded.account_x25519_pk.clone(),
                    safety_code: decoded.safety_code.clone(),
                    display_name: if decoded.display_name.trim().is_empty() {
                        format!("好友 · {}", &decoded.uid[2..8.min(decoded.uid.len())])
                    } else {
                        decoded.display_name.clone()
                    },
                    alias: alias.or_else(|| existing.as_ref().and_then(|e| e.alias.clone())),
                    avatar_webp_b64: existing.as_ref().and_then(|e| e.avatar_webp_b64.clone()),
                    profile_ver: existing.as_ref().map(|e| e.profile_ver).unwrap_or(0),
                    blocked: false,
                    muted: existing.as_ref().map(|e| e.muted).unwrap_or(false),
                    pinned: existing.as_ref().map(|e| e.pinned).unwrap_or(false),
                    status: "active".to_string(),
                    key_epoch,
                    dm_epoch_keys: existing
                        .as_ref()
                        .map(|e| e.dm_epoch_keys.clone())
                        .unwrap_or_default(),
                    dm_grant_cert_json: dm_grant_json,
                    read_until_ts_ms: existing.as_ref().map(|e| e.read_until_ts_ms).unwrap_or(0),
                    read_msg_id: existing.as_ref().and_then(|e| e.read_msg_id.clone()),
                    peer_read_until_ts_ms: existing
                        .as_ref()
                        .map(|e| e.peer_read_until_ts_ms)
                        .unwrap_or(0),
                    unread_count: existing.as_ref().map(|e| e.unread_count).unwrap_or(0),
                    last_message_at_ms: existing.as_ref().and_then(|e| e.last_message_at_ms),
                    last_preview: existing.as_ref().and_then(|e| e.last_preview.clone()),
                    created_at_ms: existing.as_ref().map(|e| e.created_at_ms).unwrap_or(now),
                    updated_at_ms: now,
                };
                self.store.upsert_friend(&acct.uid, &friend)?;
                let _ = pool
                    .update_subscriptions(vec![dm_id.clone()], Vec::new())
                    .await;
                self.sync_friend_book_entry(&acct, &friend).await;
                let friend_json = self.friend_to_json(&friend);
                self.emitter
                    .emit("social_friend_updated", friend_json.clone());

                let eng = Arc::clone(self);
                tokio::spawn(async move {
                    let _ = eng.run_range_sync(None).await;
                });

                Ok(json!({
                    "entity_id": dm_id,
                    "peer_uid": decoded.uid,
                    "friend": friend_json,
                    "already_added": already_added,
                }))
            }

            // 5. list_friends
            "list_friends" => {
                let include_blocked = params
                    .get("include_blocked")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let friends = self.store.list_friends(include_blocked)?;
                let list: Vec<Value> = friends.iter().map(|f| self.friend_to_json(f)).collect();
                Ok(json!({ "friends": list }))
            }

            // 6. update_settings (privacy + display_name/avatar_webp_b64 fanout)
            "update_settings" => {
                let mut acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let now = now_ms();
                let mut privacy_changed = false;
                let mut profile_changed = false;

                if let Some(v) = params.get("allow_direct_add").and_then(|v| v.as_bool()) {
                    acct.allow_direct_add = v;
                    privacy_changed = true;
                }
                if let Some(v) = params.get("show_online_presence").and_then(|v| v.as_bool()) {
                    acct.show_online_presence = v;
                    privacy_changed = true;
                }
                if let Some(v) = params.get("send_read_receipts").and_then(|v| v.as_bool()) {
                    acct.send_read_receipts = v;
                    privacy_changed = true;
                }
                if let Some(v) = params.get("min_card_ver").and_then(|v| v.as_u64()) {
                    acct.min_card_ver = acct.min_card_ver.max(v as u32);
                    privacy_changed = true;
                }
                if let Some(name) = params.get("display_name").and_then(|v| v.as_str()) {
                    let clean = name.trim();
                    if !clean.is_empty() && clean.len() <= 64 && clean != acct.display_name {
                        acct.display_name = clean.to_string();
                        profile_changed = true;
                    }
                }
                if let Some(av_val) = params.get("avatar_webp_b64") {
                    if av_val.is_null() {
                        acct.avatar_webp_b64 = None;
                        profile_changed = true;
                    } else if let Some(av_str) = av_val.as_str() {
                        let clean_av = sanitize_inbound_avatar_b64(av_str)?;
                        acct.avatar_webp_b64 = Some(clean_av);
                        profile_changed = true;
                    }
                }

                if profile_changed {
                    acct.profile_ver = acct.profile_ver.saturating_add(1);
                }
                acct.updated_at_ms = now;
                self.store.save_account(&acct)?;

                if privacy_changed {
                    if let Some(pool) = self.current_pool() {
                        let _ = pool
                            .social_control(
                                "update_privacy",
                                json!({
                                    "allow_direct_add": acct.allow_direct_add,
                                    "min_card_ver": acct.min_card_ver,
                                    "show_online_presence": acct.show_online_presence,
                                    "send_read_receipts": acct.send_read_receipts,
                                }),
                                None,
                            )
                            .await;
                    }
                }

                if profile_changed {
                    // Fanout dm_profile_card to all active unblocked friends + self sync_profile
                    let profile_card = json!({
                        "v": 2,
                        "op": "dm_profile_card",
                        "profile_ver": acct.profile_ver,
                        "display_name": acct.display_name,
                        "avatar_webp_b64": acct.avatar_webp_b64,
                    });
                    if let Some(pool) = self.current_pool() {
                        if pool.is_connected() {
                            if let Ok(friends) = self.store.list_friends(false) {
                                let plain_bytes = serde_json::to_vec(&profile_card).unwrap_or_default();
                                for f in friends {
                                    if f.status != "active" || f.blocked {
                                        continue;
                                    }
                                    if let Ok(ek) = self.resolve_dm_epoch_key(&acct, &f, f.key_epoch) {
                                        let mid = format!("prof_{}_{}", now, random_hex(4));
                                        if let Ok(enc) = encrypt_social_envelope(
                                            ENC_SCHEME_DM_E2EE_V2,
                                            &ek,
                                            f.key_epoch,
                                            &mid,
                                            &format!("dk_{}", random_hex(6)),
                                            &acct.uid,
                                            &acct.peer_id(),
                                            std::env::consts::OS,
                                            &f.entity_id,
                                            "human_peer",
                                            now,
                                            DEFAULT_TTL_SEC,
                                            "none",
                                            &plain_bytes,
                                            &acct.device_ed25519_seed,
                                            Some(acct.device_cert.clone()),
                                            random_bytes::<16>(),
                                            random_bytes::<12>(),
                                        ) {
                                            if pool
                                                .fanout_envelope(&enc.envelope, Some(Duration::from_secs(5)))
                                                .await
                                                .is_ok()
                                            {
                                                let _ = self.store.record_verified_envelope_digest(
                                                    &f.entity_id,
                                                    &mid,
                                                    &enc.envelope.plain_sha256,
                                                    now,
                                                    now,
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    self.send_account_sync(
                        &acct,
                        json!({
                            "v": 2,
                            "op": "sync_profile",
                            "profile_ver": acct.profile_ver,
                            "display_name": acct.display_name,
                            "avatar_webp_b64": acct.avatar_webp_b64,
                            "updated_at_ms": now,
                        }),
                    )
                    .await;
                }

                Ok(self.build_identity_profile(Some(&acct)))
            }

            // 7. update_friend_alias
            "update_friend_alias" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let peer_uid = params
                    .get("peer_uid")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "缺少 peer_uid".to_string())?;
                let alias = params.get("alias").and_then(|v| v.as_str());
                let updated = self.store.update_friend_alias(peer_uid, alias, now_ms())?;
                self.sync_friend_book_entry(&acct, &updated).await;
                let fj = self.friend_to_json(&updated);
                self.emitter.emit("social_friend_updated", fj.clone());
                Ok(fj)
            }

            // 8. block_friend
            "block_friend" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let peer_uid = params
                    .get("peer_uid")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "缺少 peer_uid".to_string())?;
                let blocked = params
                    .get("blocked")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                if let Some(pool) = self.current_pool() {
                    if pool.is_connected() {
                        let res = pool
                            .social_control(
                                "block_user",
                                json!({ "target_uid": peer_uid, "blocked": blocked }),
                                None,
                            )
                            .await?;
                        if !res.ok {
                            return Err(res
                                .error_message
                                .unwrap_or_else(|| "拉黑状态同步云端失败".to_string()));
                        }
                    }
                }
                if let Some(updated) = self.store.set_friend_blocked(peer_uid, blocked, now_ms())? {
                    self.sync_friend_book_entry(&acct, &updated).await;
                    self.emitter
                        .emit("social_friend_updated", self.friend_to_json(&updated));
                }
                Ok(json!({ "ok": true }))
            }

            // 9. remove_friend
            "remove_friend" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let peer_uid = params
                    .get("peer_uid")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "缺少 peer_uid".to_string())?;
                if let Some(pool) = self.current_pool() {
                    if pool.is_connected() {
                        let res = pool
                            .social_control("remove_friend", json!({ "target_uid": peer_uid }), None)
                            .await?;
                        if !res.ok && res.error_code.as_deref() != Some("ROOM_NOT_FOUND") {
                            return Err(res
                                .error_message
                                .unwrap_or_else(|| "移除好友失败".to_string()));
                        }
                    }
                }
                if let Some(removed) = self.store.set_friend_removed(peer_uid, now_ms())? {
                    if let Some(pool) = self.current_pool() {
                        let _ = pool
                            .update_subscriptions(Vec::new(), vec![removed.entity_id.clone()])
                            .await;
                    }
                    self.sync_friend_book_entry(&acct, &removed).await;
                    self.emitter.emit(
                        "social_friend_removed",
                        json!({
                            "entity_id": removed.entity_id,
                            "peer_uid": removed.peer_uid,
                        }),
                    );
                }
                Ok(json!({ "ok": true }))
            }

            // 10. list_devices
            "list_devices" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let _ = self.refresh_peer_devices_if_needed(&acct.uid, true).await;
                Ok(json!({ "devices": self.list_devices_json(&acct) }))
            }

            // 11. revoke_device
            "revoke_device" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let device_id = params
                    .get("device_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "缺少 device_id".to_string())?;
                let now = now_ms();
                let id = acct.identity();
                let notice = sign_device_revocation_notice(&id, device_id, now)?;
                if let Some(pool) = self.current_pool() {
                    if pool.is_connected() {
                        let res = pool
                            .social_control(
                                "revoke_device",
                                json!({
                                    "device_id": device_id,
                                    "revocation_notice": notice,
                                }),
                                None,
                            )
                            .await?;
                        if !res.ok {
                            return Err(res
                                .error_message
                                .unwrap_or_else(|| "吊销设备失败".to_string()));
                        }
                    }
                }
                self.store.record_revoked_device(&StoredRevokedDevice {
                    uid: acct.uid.clone(),
                    device_id: device_id.to_string(),
                    revoked_at_ms: now,
                    owner_sig_hex: Some(notice.owner_sig_hex),
                    recorded_at_ms: now,
                })?;
                self.emitter.emit(
                    "social_device_revoked",
                    json!({
                        "uid": acct.uid,
                        "device_id": device_id,
                        "revoked_at_ms": now,
                    }),
                );
                Ok(json!({ "ok": true }))
            }

            // 12. export_recovery_code
            "export_recovery_code" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let code = encode_recovery_code(&acct.master_seed);
                let word_groups: Vec<String> = code.split('-').map(|s| s.to_string()).collect();
                Ok(json!({
                    "recovery_code": code,
                    "uid": acct.uid,
                    "safety_code": acct.safety_code,
                    "word_groups": word_groups,
                }))
            }

            // 13. import_recovery_code
            "import_recovery_code" => {
                let code = params
                    .get("recovery_code")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少恢复码".to_string())?;
                let seed = decode_recovery_code(code)?;
                let display_name = params
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("已恢复账号");
                if let Some(relays_val) = params.get("relays").and_then(|v| v.as_array()) {
                    let now = now_ms();
                    let mut list = Vec::new();
                    for rv in relays_val {
                        if let Ok(ep) = serde_json::from_value::<CardRelayEndpoint>(rv.clone()) {
                            list.push(StoredRelay {
                                node_id: ep.node_id,
                                host: ep.host,
                                port: ep.port,
                                cert_sha256: ep.cert_sha256,
                                sni: ep.sni,
                                state: "ACTIVE".to_string(),
                                priority: 100,
                                topology_epoch: 0,
                                topology_ed25519_pk: None,
                                updated_at_ms: now,
                            });
                        }
                    }
                    if !list.is_empty() {
                        self.store.upsert_relays(&list)?;
                    }
                }
                let acct = self.create_local_account(seed, display_name, None, None, true)?;
                let _ = self.ensure_connected_if_ready(true);
                Ok(self.build_identity_profile(Some(&acct)))
            }

            // 14. create_migration_qr
            "create_migration_qr" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let relays = self.store.list_relays()?;
                let home_relays: Vec<CardRelayEndpoint> = Self::select_connectable_relays(&relays, None)
                    .into_iter()
                    .take(8)
                    .collect();
                if home_relays.is_empty() {
                    return Err("缺少云中继入口节点，无法生成设备迁移码".to_string());
                }
                self.ensure_connected_if_ready(false)?;
                let pool = self
                    .current_pool()
                    .ok_or_else(|| "需要联网向云端申请一次性设备授权令牌".to_string())?;
                pool.wait_any_connected(Duration::from_secs(10)).await?;
                let auth_res = pool
                    .social_control("authorize_new_device", json!({ "ttl_sec": 180 }), None)
                    .await?;
                if !auth_res.ok {
                    return Err(auth_res
                        .error_message
                        .unwrap_or_else(|| "申请新设备授权令牌失败".to_string()));
                }
                let data = auth_res.data.unwrap_or_else(|| json!({}));
                let enroll_token = data
                    .get("device_enroll_token")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "服务端未返回 device_enroll_token".to_string())?;
                let expires_at_ms = data
                    .get("expires_at_ms")
                    .and_then(|v| v.as_i64())
                    .unwrap_or_else(|| now_ms() + 180_000);
                let exp_sec = (expires_at_ms / 1000).max(0) as u32;
                let id = acct.identity();
                let encoded = encode_device_migration_d1(
                    &id,
                    &home_relays,
                    enroll_token,
                    exp_sec,
                    random_bytes::<16>(),
                    random_bytes::<12>(),
                )?;
                let prefix = enroll_token.chars().take(10).collect::<String>();
                Ok(json!({
                    "uri": encoded.uri,
                    "confirm_code": encoded.confirm_6,
                    "expires_at_ms": expires_at_ms,
                    "device_enroll_token_prefix": prefix,
                }))
            }

            // 15. apply_migration_qr
            "apply_migration_qr" => {
                let migration_uri = params
                    .get("migration_uri")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少设备迁移码（catlink://d1#...）".to_string())?;
                let device_label = params.get("device_label").and_then(|v| v.as_str());
                let decoded = decode_device_migration_d1_uri(migration_uri)?;
                let now = now_ms();
                if decoded.exp_sec > 0 && (now / 1000) > (decoded.exp_sec as i64) {
                    return Err("设备迁移码已过期（180秒有效），请在原设备重新生成".to_string());
                }
                let seed = hex_to_array::<32>(&decoded.account_master_seed_hex, "seed")?;
                let relays: Vec<StoredRelay> = decoded
                    .home_relays
                    .iter()
                    .enumerate()
                    .map(|(idx, r)| StoredRelay {
                        node_id: r.node_id.clone(),
                        host: r.host.clone(),
                        port: r.port,
                        cert_sha256: r.cert_sha256.clone(),
                        sni: r.sni.clone(),
                        state: "ACTIVE".to_string(),
                        priority: 100u32.saturating_sub(idx as u32),
                        topology_epoch: 0,
                        topology_ed25519_pk: None,
                        updated_at_ms: now,
                    })
                    .collect();
                self.store.upsert_relays(&relays)?;
                let acct = self.create_local_account(
                    seed,
                    "已迁移设备",
                    device_label,
                    Some(decoded.device_enroll_token),
                    false,
                )?;
                self.ensure_connected_if_ready(true)?;
                if let Some(pool) = self.current_pool() {
                    pool.wait_any_connected(Duration::from_secs(12)).await?;
                }
                let fresh = self.store.load_account()?.unwrap_or(acct);
                Ok(self.build_identity_profile(Some(&fresh)))
            }

            // 16. get_quota
            "get_quota" => {
                if let Some(pool) = self.current_pool() {
                    if pool.is_connected() {
                        if let Ok(res) = pool.social_control("get_quota", json!({}), None).await {
                            if res.ok {
                                if let Some(data) = res.data {
                                    return Ok(data);
                                }
                            }
                        }
                    }
                }
                Ok(json!({
                    "user_used_bytes": 0,
                    "user_quota_bytes": 134_217_728u64,
                    "max_bundle_plain_bytes": 33_554_432u64,
                    "max_bundle_wire_bytes": 33_619_968u64,
                    "retention_ms": SOCIAL_RETENTION_MS,
                }))
            }

            // 17. fetch_messages
            "fetch_messages" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let entity_id = params
                    .get("entity_id")
                    .or_else(|| params.get("target_entity"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 entity_id".to_string())?;
                let limit = params
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(60) as usize;
                let before_ts = params.get("before_ts").and_then(|v| v.as_i64());
                let friend = self.store.get_friend_by_entity(entity_id)?;
                let msgs = self.store.fetch_messages(entity_id, limit, before_ts)?;
                let views: Vec<Value> = msgs
                    .iter()
                    .map(|m| self.message_to_clean_view(m, &acct, friend.as_ref()))
                    .collect();
                Ok(json!({ "messages": views }))
            }

            // 18. send_message
            "send_message" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let entity_id = params
                    .get("target_entity")
                    .or_else(|| params.get("entity_id"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "缺少 target_entity".to_string())?;
                if !entity_id.starts_with("dm:") {
                    return Err("原生社交引擎仅允许向规范 dm:* 好友会话发信".to_string());
                }
                if params.get("context_refs").is_some_and(|v| !v.is_null() && v.as_array().is_some_and(|a| !a.is_empty())) {
                    return Err("CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL: 禁止向外部好友发送 AI 对话上下文引用".to_string());
                }
                let friend = self
                    .store
                    .get_friend_by_entity(entity_id)?
                    .ok_or_else(|| format!("未找到好友会话：{entity_id}"))?;
                if friend.blocked {
                    return Err("已拉黑该好友，无法发送消息".to_string());
                }
                if friend.status != "active" {
                    return Err("该好友已移除，无法发送消息".to_string());
                }

                let body = params
                    .get("body")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let in_reply_to = params
                    .get("in_reply_to")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let meta_obj = params.get("meta").and_then(|v| v.as_object());
                let sticker = params
                    .get("sticker")
                    .filter(|v| !v.is_null())
                    .or_else(|| meta_obj.and_then(|m| m.get("sticker")).filter(|v| !v.is_null()))
                    .cloned();
                let raw_attachments = params
                    .get("attachments")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();

                let now = now_ms();
                let msg_id = format!("msg_{}_{}", now, random_hex(5));
                let dedupe_key = params
                    .get("dedupe_key")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("dk_{}", random_hex(8)));

                // Process inline `data_b64` attachments -> CBIN\x02 encrypt + upload + local cache
                let mut wire_attachments: Vec<Value> = Vec::with_capacity(raw_attachments.len());
                if !raw_attachments.is_empty() {
                    let _ = self.ensure_connected_if_ready(false);
                }
                let param_voice_dur = meta_obj
                    .and_then(|m| m.get("voice"))
                    .and_then(|v| v.get("duration_ms"))
                    .and_then(|v| v.as_u64());
                for att in &raw_attachments {
                    if let Some(raw_b64_val) = att.get("data_b64").and_then(|v| v.as_str()) {
                        let raw_b64 = raw_b64_val
                            .split_once(',')
                            .map(|(_, p)| p)
                            .unwrap_or(raw_b64_val)
                            .trim();
                        if raw_b64.len() > 46 * 1024 * 1024 {
                            return Err("单次发送附件大小不能超过 32 MiB".to_string());
                        }
                        let plain = B64_STD
                            .decode(raw_b64)
                            .map_err(|_| "附件 Base64 数据无效".to_string())?;
                        if plain.is_empty() || plain.len() as u64 > CBIN_V2_MAX_PLAIN_BYTES {
                            return Err("附件体积必须在 1 B ～ 32 MiB 之间".to_string());
                        }
                        let name = att
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("attachment.bin")
                            .to_string();
                        let mime = att
                            .get("mime")
                            .or_else(|| att.get("mime_type"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("application/octet-stream")
                            .to_string();
                        let kind = att
                            .get("kind")
                            .and_then(|v| v.as_str())
                            .filter(|k| matches!(*k, "image" | "voice" | "file" | "sticker"))
                            .unwrap_or_else(|| infer_attachment_kind(&mime, &name))
                            .to_string();
                        let duration_ms = att
                            .get("duration_ms")
                            .and_then(|v| v.as_u64())
                            .or_else(|| if kind == "voice" { param_voice_dur } else { None });

                        let bundle_id = format!("bnd_{}", random_hex(12));
                        validate_safe_bundle_id(&bundle_id)?;
                        let file_key = random_bytes::<32>();
                        let base_nonce = random_bytes::<12>();
                        let enc_cbin = encrypt_cbin_v2(
                            &plain,
                            &file_key,
                            &bundle_id,
                            CBIN_V2_DEFAULT_CHUNK_SIZE,
                            base_nonce,
                        )?;
                        let pool = self
                            .current_pool()
                            .ok_or_else(|| "尚未连接云中继，无法上传加密附件".to_string())?;
                        let node_id = pool
                            .upload_bundle_cbin_v2(
                                None,
                                entity_id,
                                &bundle_id,
                                &enc_cbin.cbin_bytes,
                                &enc_cbin.bundle_sha256,
                                DEFAULT_BUNDLE_TTL_SEC,
                            )
                            .await?;

                        // Cache plaintext locally + persist DPAPI-protected descriptor
                        let local_path = self.safe_media_file_path(&bundle_id)?;
                        atomic_write_bytes(&local_path, &plain)?;
                        let _ = self.store.save_media_cache(&StoredMediaCache {
                            bundle_id: bundle_id.clone(),
                            node_id: Some(node_id.clone()),
                            local_path: local_path.to_string_lossy().to_string(),
                            name: name.clone(),
                            mime: mime.clone(),
                            bytes: plain.len() as u64,
                            plain_sha256: enc_cbin.plain_sha256.clone(),
                            created_at_ms: now,
                        });
                        let _ = self.store.save_media_descriptor(&StoredMediaDescriptor {
                            bundle_id: bundle_id.clone(),
                            node_id: Some(node_id.clone()),
                            file_key,
                            base_nonce_hex: hex::encode(base_nonce),
                            bundle_sha256: enc_cbin.bundle_sha256.clone(),
                            plain_sha256: enc_cbin.plain_sha256.clone(),
                            name: name.clone(),
                            mime: mime.clone(),
                            bytes: plain.len() as u64,
                            created_at_ms: now,
                        });

                        let mut desc_obj = serde_json::Map::new();
                        desc_obj.insert("att_id".to_string(), json!(format!("att_{}", random_hex(4))));
                        desc_obj.insert("kind".to_string(), json!(kind));
                        desc_obj.insert("bundle_id".to_string(), json!(bundle_id));
                        desc_obj.insert("node_id".to_string(), json!(node_id));
                        desc_obj.insert("file_key_b64".to_string(), json!(B64_STD.encode(file_key)));
                        desc_obj.insert("base_nonce_hex".to_string(), json!(hex::encode(base_nonce)));
                        desc_obj.insert("plain_sha256".to_string(), json!(enc_cbin.plain_sha256));
                        desc_obj.insert("bundle_sha256".to_string(), json!(enc_cbin.bundle_sha256));
                        desc_obj.insert("name".to_string(), json!(name));
                        desc_obj.insert("mime".to_string(), json!(mime));
                        desc_obj.insert("bytes".to_string(), json!(plain.len()));
                        if let Some(dur) = duration_ms {
                            desc_obj.insert("duration_ms".to_string(), json!(dur));
                        }
                        if let Some(w) = att.get("width").filter(|v| !v.is_null()) {
                            desc_obj.insert("width".to_string(), w.clone());
                        }
                        if let Some(h) = att.get("height").filter(|v| !v.is_null()) {
                            desc_obj.insert("height".to_string(), h.clone());
                        }
                        if let Some(th) = att.get("thumb_webp_b64").filter(|v| !v.is_null()) {
                            desc_obj.insert("thumb_webp_b64".to_string(), th.clone());
                        }
                        wire_attachments.push(Value::Object(desc_obj));
                    } else if let Some(bid) = att.get("bundle_id").and_then(|v| v.as_str()) {
                        validate_safe_bundle_id(bid.trim())?;
                        if let Some(desc) = parse_descriptor_from_attachment_value(att, now) {
                            let _ = self.store.save_media_descriptor(&desc);
                        }
                        wire_attachments.push(att.clone());
                    }
                }

                let plain_payload = json!({
                    "v": 2,
                    "op": "dm_msg",
                    "body": body,
                    "in_reply_to": in_reply_to,
                    "reply_preview": Value::Null,
                    "sticker": sticker,
                    "attachments": wire_attachments,
                    "sender_profile": {
                        "name": acct.display_name,
                        "profile_ver": acct.profile_ver,
                    },
                });
                let plain_bytes = serde_json::to_vec(&plain_payload)
                    .map_err(|e| format!("serialize plain message failed: {e}"))?;
                let epoch_key = self.resolve_dm_epoch_key(&acct, &friend, friend.key_epoch)?;
                let enc = encrypt_social_envelope(
                    ENC_SCHEME_DM_E2EE_V2,
                    &epoch_key,
                    friend.key_epoch,
                    &msg_id,
                    &dedupe_key,
                    &acct.uid,
                    &acct.peer_id(),
                    std::env::consts::OS,
                    entity_id,
                    "human_peer",
                    now,
                    DEFAULT_TTL_SEC,
                    "none",
                    &plain_bytes,
                    &acct.device_ed25519_seed,
                    Some(acct.device_cert.clone()),
                    random_bytes::<16>(),
                    random_bytes::<12>(),
                )?;

                let (safe_atts, projected_voice) = project_safe_attachments(&wire_attachments);
                let mut meta_map = serde_json::Map::new();
                if let Some(ref st) = sticker {
                    meta_map.insert("sticker".to_string(), st.clone());
                }
                if let Some(mut vm) = projected_voice {
                    if let (Some(vm_obj), Some(in_voice)) = (
                        vm.as_object_mut(),
                        meta_obj
                            .and_then(|m| m.get("voice"))
                            .and_then(|v| v.as_object()),
                    ) {
                        for (k, v) in in_voice {
                            if k != "file_key_b64" && k != "base_nonce_hex" {
                                vm_obj.entry(k.clone()).or_insert_with(|| v.clone());
                            }
                        }
                    }
                    meta_map.insert("voice".to_string(), vm);
                } else if let Some(voice) =
                    meta_obj.and_then(|m| m.get("voice")).filter(|v| !v.is_null())
                {
                    meta_map.insert("voice".to_string(), voice.clone());
                }
                if !safe_atts.is_empty() {
                    meta_map.insert("attachments".to_string(), Value::Array(safe_atts.clone()));
                }

                let stored_msg = StoredMessage {
                    msg_id: msg_id.clone(),
                    dedupe_key: dedupe_key.clone(),
                    entity_id: entity_id.to_string(),
                    from_uid: acct.uid.clone(),
                    from_peer: acct.peer_id(),
                    from_machine: String::new(),
                    origin_kind: "human_owner".to_string(),
                    is_self: true,
                    op: "dm_msg".to_string(),
                    body: body.clone(),
                    in_reply_to: in_reply_to.clone(),
                    reply_preview_json: None,
                    sticker_json: sticker.as_ref().and_then(|s| serde_json::to_string(s).ok()),
                    attachments_json: if safe_atts.is_empty() {
                        None
                    } else {
                        serde_json::to_string(&safe_atts).ok()
                    },
                    meta_json: Value::Object(meta_map).to_string(),
                    plain_sha256: enc.envelope.plain_sha256.clone(),
                    key_epoch: friend.key_epoch,
                    social_receipt: "sending".to_string(),
                    recalled: false,
                    created_at_ms: now,
                    local_seq: 0,
                    updated_at_ms: now,
                };
                let (_, mut saved) = self.store.insert_message(&stored_msg)?;

                let _ = self.ensure_connected_if_ready(false);
                if let Some(pool) = self.current_pool() {
                    match pool.fanout_envelope(&enc.envelope, Some(Duration::from_secs(10))).await {
                        Ok(_) => {
                            let _ = self.store.update_message_receipt(&msg_id, "sent", now_ms());
                            let _ = self.store.record_verified_envelope_digest(
                                entity_id,
                                &msg_id,
                                &enc.envelope.plain_sha256,
                                now,
                                now_ms(),
                            );
                            saved.social_receipt = "sent".to_string();
                        }
                        Err(e) => {
                            let _ = self.store.update_message_receipt(&msg_id, "failed", now_ms());
                            saved.social_receipt = "failed".to_string();
                            let view = self.message_to_clean_view(&saved, &acct, Some(&friend));
                            self.emitter.emit("message", view);
                            return Err(format!("消息发送失败：{e}"));
                        }
                    }
                } else {
                    let _ = self.store.update_message_receipt(&msg_id, "failed", now_ms());
                    return Err("尚未连接云中继阵列，消息发送失败".to_string());
                }

                let updated_friend = self.store.get_friend_by_entity(entity_id)?;
                let view = self.message_to_clean_view(&saved, &acct, updated_friend.as_ref());
                self.emitter.emit("message", view.clone());
                if let Some(ref f) = updated_friend {
                    self.emitter
                        .emit("social_friend_updated", self.friend_to_json(f));
                }
                Ok(json!({
                    "msg_id": msg_id,
                    "message": view,
                }))
            }

            // 19. mark_read
            "mark_read" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let entity_id = params
                    .get("entity_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 entity_id".to_string())?;
                let now = now_ms();
                let read_until_ts_ms = params
                    .get("read_until_ts_ms")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(now);
                let read_msg_id = params.get("read_msg_id").and_then(|v| v.as_str());
                let _ = self
                    .store
                    .mark_friend_read(entity_id, read_until_ts_ms, read_msg_id, now)?;

                // 1. Multi-device account self-sync via u:<self_uid>
                self.send_account_sync(
                    &acct,
                    json!({
                        "v": 2,
                        "op": "sync_read",
                        "entity_id": entity_id,
                        "read_until_ts_ms": read_until_ts_ms,
                        "read_msg_id": read_msg_id,
                        "updated_at_ms": now,
                    }),
                )
                .await;

                // 2. Peer E2EE read receipt if privacy toggle enabled
                if acct.send_read_receipts {
                    if let (Some(friend), Some(pool)) =
                        (self.store.get_friend_by_entity(entity_id)?, self.current_pool())
                    {
                        if pool.is_connected() && friend.status == "active" && !friend.blocked {
                            if let Ok(ek) = self.resolve_dm_epoch_key(&acct, &friend, friend.key_epoch) {
                                let receipt_payload = json!({
                                    "v": 2,
                                    "op": "dm_read_receipt",
                                    "read_until_ts_ms": read_until_ts_ms,
                                    "read_msg_id": read_msg_id,
                                });
                                let mid = format!("rr_{}_{}", now, random_hex(4));
                                if let Ok(enc) = encrypt_social_envelope(
                                    ENC_SCHEME_DM_E2EE_V2,
                                    &ek,
                                    friend.key_epoch,
                                    &mid,
                                    &format!("dk_{}", random_hex(6)),
                                    &acct.uid,
                                    &acct.peer_id(),
                                    std::env::consts::OS,
                                    entity_id,
                                    "human_peer",
                                    now,
                                    DEFAULT_TTL_SEC,
                                    "none",
                                    &serde_json::to_vec(&receipt_payload).unwrap_or_default(),
                                    &acct.device_ed25519_seed,
                                    Some(acct.device_cert.clone()),
                                    random_bytes::<16>(),
                                    random_bytes::<12>(),
                                ) {
                                    if pool
                                        .fanout_envelope(&enc.envelope, Some(Duration::from_secs(5)))
                                        .await
                                        .is_ok()
                                    {
                                        let _ = self.store.record_verified_envelope_digest(
                                            entity_id,
                                            &mid,
                                            &enc.envelope.plain_sha256,
                                            now,
                                            now,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }

            // 20. search_messages
            "search_messages" => {
                let acct = self.store.load_account()?;
                let self_name = acct
                    .as_ref()
                    .map(|a| a.display_name.as_str())
                    .unwrap_or("我");
                let q = params.get("q").and_then(|v| v.as_str()).unwrap_or("");
                let entity_id = params.get("entity_id").and_then(|v| v.as_str());
                let limit = params.get("limit").and_then(|v| v.as_u64()).unwrap_or(40) as usize;
                let hits = self.store.search_messages(q, entity_id, limit, self_name)?;
                let json_hits: Vec<Value> = hits
                    .into_iter()
                    .map(|h| {
                        let snippet: String = h.body.chars().take(120).collect();
                        json!({
                            "msg_id": h.msg_id,
                            "entity_id": h.entity_id,
                            "body": h.body,
                            "snippet": snippet,
                            "sender_title": h.sender_title,
                            "origin_kind": h.origin_kind,
                            "created_at_ms": h.created_at_ms,
                            "local_cursor_seq": h.local_seq,
                            "floor_number": Value::Null,
                        })
                    })
                    .collect();
                Ok(json!({ "hits": json_hits }))
            }

            // 21a. upload_media (CBIN\x02 -> 0x20..0x22)
            "upload_media" => {
                let target_entity = params
                    .get("target_entity")
                    .or_else(|| params.get("entity_id"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 target_entity".to_string())?;
                let name = params
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("attachment.bin");
                let mime = params
                    .get("mime")
                    .and_then(|v| v.as_str())
                    .unwrap_or("application/octet-stream");
                let kind = params
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("file");
                let data_b64 = params
                    .get("data_b64")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 data_b64".to_string())?;
                let plain = B64_STD
                    .decode(data_b64.trim())
                    .map_err(|_| "附件 Base64 无效".to_string())?;
                if plain.is_empty() || plain.len() as u64 > CBIN_V2_MAX_PLAIN_BYTES {
                    return Err("附件体积必须在 1 B ～ 32 MiB 之间".to_string());
                }

                let bundle_id = format!("bnd_{}", random_hex(12));
                validate_safe_bundle_id(&bundle_id)?;
                let file_key = random_bytes::<32>();
                let base_nonce = random_bytes::<12>();
                let enc = encrypt_cbin_v2(
                    &plain,
                    &file_key,
                    &bundle_id,
                    CBIN_V2_DEFAULT_CHUNK_SIZE,
                    base_nonce,
                )?;
                let pool = self
                    .current_pool()
                    .ok_or_else(|| "尚未连接云中继，无法上传附件".to_string())?;
                let node_id = pool
                    .upload_bundle_cbin_v2(
                        None,
                        target_entity,
                        &bundle_id,
                        &enc.cbin_bytes,
                        &enc.bundle_sha256,
                        DEFAULT_BUNDLE_TTL_SEC,
                    )
                    .await?;

                // Cache plaintext locally + store DPAPI-protected descriptor
                let local_path = self.safe_media_file_path(&bundle_id)?;
                atomic_write_bytes(&local_path, &plain)?;
                let now = now_ms();
                let _ = self.store.save_media_cache(&StoredMediaCache {
                    bundle_id: bundle_id.clone(),
                    node_id: Some(node_id.clone()),
                    local_path: local_path.to_string_lossy().to_string(),
                    name: name.to_string(),
                    mime: mime.to_string(),
                    bytes: plain.len() as u64,
                    plain_sha256: enc.plain_sha256.clone(),
                    created_at_ms: now,
                });
                let _ = self.store.save_media_descriptor(&StoredMediaDescriptor {
                    bundle_id: bundle_id.clone(),
                    node_id: Some(node_id.clone()),
                    file_key,
                    base_nonce_hex: hex::encode(base_nonce),
                    bundle_sha256: enc.bundle_sha256.clone(),
                    plain_sha256: enc.plain_sha256.clone(),
                    name: name.to_string(),
                    mime: mime.to_string(),
                    bytes: plain.len() as u64,
                    created_at_ms: now,
                });

                Ok(json!({
                    "att_id": format!("att_{}", random_hex(4)),
                    "kind": kind,
                    "bundle_id": bundle_id,
                    "node_id": node_id,
                    "file_key_b64": B64_STD.encode(file_key),
                    "base_nonce_hex": hex::encode(base_nonce),
                    "plain_sha256": enc.plain_sha256,
                    "bundle_sha256": enc.bundle_sha256,
                    "name": name,
                    "mime": mime,
                    "bytes": plain.len(),
                    "url": build_social_media_url(&bundle_id),
                    "width": params.get("width").cloned().unwrap_or(Value::Null),
                    "height": params.get("height").cloned().unwrap_or(Value::Null),
                    "duration_ms": params.get("duration_ms").cloned().unwrap_or(Value::Null),
                    "thumb_webp_b64": params.get("thumb_webp_b64").cloned().unwrap_or(Value::Null),
                }))
            }

            // 21b. download_media / get_media (0x23..0x25 -> streaming CBIN\x02 decrypt)
            "download_media" | "get_media" => {
                let _acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let bundle_id = params
                    .get("bundle_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 bundle_id".to_string())?;
                validate_safe_bundle_id(bundle_id)?;

                if let Some(verified_path) = self.verified_existing_media_path(bundle_id)? {
                    if let Some(cached) = self.store.get_media_cache(bundle_id)? {
                        if let Some(exp_plain) = params.get("plain_sha256").and_then(|v| v.as_str())
                        {
                            let _ = hex_to_array::<32>(exp_plain, "plain_sha256")?;
                            if !cached
                                .plain_sha256
                                .eq_ignore_ascii_case(exp_plain.trim())
                            {
                                return Err("PLAIN_SHA256_MISMATCH".to_string());
                            }
                        }
                        if let Ok(bytes) = fs::read(&verified_path) {
                            return Ok(json!({
                                "bundle_id": bundle_id,
                                "local_path": verified_path.to_string_lossy(),
                                "url": build_social_media_url(bundle_id),
                                "data_b64": B64_STD.encode(&bytes),
                                "mime": cached.mime,
                                "name": cached.name,
                                "bytes": bytes.len(),
                                "plain_sha256": cached.plain_sha256,
                            }));
                        }
                    }
                }

                // Resolve descriptor from explicit RPC params or locally stored DPAPI descriptor
                let desc = if params.get("file_key_b64").and_then(|v| v.as_str()).is_some() {
                    let file_key_b64 = params
                        .get("file_key_b64")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "缺少 file_key_b64".to_string())?;
                    let key_vec = B64_STD
                        .decode(file_key_b64.trim())
                        .map_err(|_| "file_key_b64 无效".to_string())?;
                    if key_vec.len() != 32 {
                        return Err("file_key 必须为 32 字节".to_string());
                    }
                    let mut file_key = [0u8; 32];
                    file_key.copy_from_slice(&key_vec);

                    // Strictly require valid 24-hex base_nonce_hex, 64-hex bundle_sha256, 64-hex plain_sha256!
                    let base_nonce_hex = params
                        .get("base_nonce_hex")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "MISSING_BASE_NONCE_HEX: 缺少合法 24-hex base_nonce_hex".to_string())?;
                    let _ = hex_to_array::<12>(base_nonce_hex, "base_nonce_hex")?;
                    let bundle_sha256 = params
                        .get("bundle_sha256")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "MISSING_BUNDLE_SHA256: 缺少合法 64-hex bundle_sha256".to_string())?;
                    let _ = hex_to_array::<32>(bundle_sha256, "bundle_sha256")?;
                    let plain_sha256 = params
                        .get("plain_sha256")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "MISSING_PLAIN_SHA256: 缺少合法 64-hex plain_sha256".to_string())?;
                    let _ = hex_to_array::<32>(plain_sha256, "plain_sha256")?;

                    StoredMediaDescriptor {
                        bundle_id: bundle_id.to_string(),
                        node_id: params
                            .get("node_id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        file_key,
                        base_nonce_hex: base_nonce_hex.trim().to_ascii_lowercase(),
                        bundle_sha256: bundle_sha256.trim().to_ascii_lowercase(),
                        plain_sha256: plain_sha256.trim().to_ascii_lowercase(),
                        name: params
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("file.bin")
                            .to_string(),
                        mime: params
                            .get("mime")
                            .and_then(|v| v.as_str())
                            .unwrap_or("application/octet-stream")
                            .to_string(),
                        bytes: params.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
                        created_at_ms: now_ms(),
                    }
                } else {
                    self.store
                        .get_media_descriptor(bundle_id)?
                        .ok_or_else(|| "缺少 file_key_b64 且本地未记录该附件描述符".to_string())?
                };

                let cached = self.download_and_decrypt_media_to_cache(&desc).await?;
                let bytes = fs::read(&cached.local_path)
                    .map_err(|e| format!("读取本地媒体缓存失败：{e}"))?;
                Ok(json!({
                    "bundle_id": bundle_id,
                    "local_path": cached.local_path,
                    "url": build_social_media_url(bundle_id),
                    "data_b64": B64_STD.encode(&bytes),
                    "mime": cached.mime,
                    "name": cached.name,
                    "bytes": bytes.len(),
                    "plain_sha256": cached.plain_sha256,
                }))
            }

            // Extra control methods for smooth desktop UX
            "sync_now" => {
                let _ = self.ensure_connected_if_ready(false);
                let synced = self.run_range_sync(None).await.unwrap_or(0);
                let recovered = self.retry_pending_envelopes(None).await.unwrap_or(0);
                Ok(json!({
                    "synced_envelopes": synced,
                    "recovered_pending": recovered,
                    "connected_relays": self.connected_relays(),
                }))
            }

            "set_relays" => {
                let relays_val = params
                    .get("relays")
                    .and_then(|v| v.as_array())
                    .ok_or_else(|| "缺少 relays 数组".to_string())?;
                let now = now_ms();
                let mut list = Vec::new();
                for (i, rv) in relays_val.iter().enumerate() {
                    let ep: CardRelayEndpoint = serde_json::from_value(rv.clone())
                        .map_err(|e| format!("无效中继节点配置：{e}"))?;
                    list.push(StoredRelay {
                        node_id: ep.node_id,
                        host: ep.host,
                        port: ep.port,
                        cert_sha256: ep.cert_sha256,
                        sni: if ep.sni.trim().is_empty() {
                            DEFAULT_RELAY_SNI.to_string()
                        } else {
                            ep.sni
                        },
                        state: "ACTIVE".to_string(),
                        priority: 100u32.saturating_sub(i as u32),
                        topology_epoch: 0,
                        topology_ed25519_pk: None,
                        updated_at_ms: now,
                    });
                }
                self.store.upsert_relays(&list)?;
                let _ = self.ensure_connected_if_ready(true);
                Ok(json!({ "ok": true, "relays_count": list.len() }))
            }

            "update_friend_pref" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let entity_id = params
                    .get("entity_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 entity_id".to_string())?;
                let muted = params.get("muted").and_then(|v| v.as_bool());
                let pinned = params.get("pinned").and_then(|v| v.as_bool());
                let now = now_ms();
                let updated = self
                    .store
                    .update_friend_pref(entity_id, muted, pinned, now)?
                    .ok_or_else(|| format!("未找到好友会话：{entity_id}"))?;
                self.send_account_sync(
                    &acct,
                    json!({
                        "v": 2,
                        "op": "sync_pref",
                        "entity_id": entity_id,
                        "muted": updated.muted,
                        "pinned": updated.pinned,
                        "updated_at_ms": now,
                    }),
                )
                .await;
                let fj = self.friend_to_json(&updated);
                self.emitter.emit("social_friend_updated", fj.clone());
                Ok(fj)
            }

            "recall_message" => {
                let acct = self
                    .store
                    .load_account()?
                    .ok_or_else(|| "尚未初始化社交身份".to_string())?;
                let entity_id = params
                    .get("entity_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 entity_id".to_string())?;
                let msg_id = params
                    .get("msg_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 msg_id".to_string())?;
                let now = now_ms();
                let ok = self
                    .store
                    .recall_message(entity_id, msg_id, &acct.uid, now)?;
                if !ok {
                    return Err("仅支持撤回自己发送的消息或消息不存在".to_string());
                }
                if let (Some(friend), Some(pool)) =
                    (self.store.get_friend_by_entity(entity_id)?, self.current_pool())
                {
                    if pool.is_connected() {
                        if let Ok(ek) = self.resolve_dm_epoch_key(&acct, &friend, friend.key_epoch) {
                            let recall_payload = json!({
                                "v": 2,
                                "op": "dm_recall",
                                "target_msg_id": msg_id,
                            });
                            let rmid = format!("rcl_{}_{}", now, random_hex(4));
                            if let Ok(enc) = encrypt_social_envelope(
                                ENC_SCHEME_DM_E2EE_V2,
                                &ek,
                                friend.key_epoch,
                                &rmid,
                                &format!("dk_{}", random_hex(6)),
                                &acct.uid,
                                &acct.peer_id(),
                                std::env::consts::OS,
                                entity_id,
                                "human_peer",
                                now,
                                DEFAULT_TTL_SEC,
                                "none",
                                &serde_json::to_vec(&recall_payload).unwrap_or_default(),
                                &acct.device_ed25519_seed,
                                Some(acct.device_cert.clone()),
                                random_bytes::<16>(),
                                random_bytes::<12>(),
                            ) {
                                if pool
                                    .fanout_envelope(&enc.envelope, Some(Duration::from_secs(6)))
                                    .await
                                    .is_ok()
                                {
                                    let _ = self.store.record_verified_envelope_digest(
                                        entity_id,
                                        &rmid,
                                        &enc.envelope.plain_sha256,
                                        now,
                                        now,
                                    );
                                }
                            }
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }

            // Thin logical-array v3 delegation
            "array_status" => {
                let resp = self.handle_local_array_http("GET", "/api/v1/array/status", None, true);
                if resp.body["ok"].as_bool() == Some(true) {
                    Ok(resp.body["data"].clone())
                } else {
                    Err(format!(
                        "{}: {}",
                        resp.body["error_code"].as_str().unwrap_or("API_ERROR"),
                        resp.body["error_message"].as_str().unwrap_or("array_status failed")
                    ))
                }
            }
            "array_pass_inspect" => {
                let body = params.to_string();
                let resp = self.handle_local_array_http(
                    "POST",
                    "/api/v1/array/pass/inspect",
                    Some(&body),
                    true,
                );
                if resp.body["ok"].as_bool() == Some(true) {
                    Ok(resp.body["data"].clone())
                } else {
                    Err(format!(
                        "{}: {}",
                        resp.body["error_code"].as_str().unwrap_or("A1_INVALID"),
                        resp.body["error_message"].as_str().unwrap_or("array_pass_inspect failed")
                    ))
                }
            }
            "array_join" => {
                let body = params.to_string();
                let resp =
                    self.handle_local_array_http("POST", "/api/v1/array/join", Some(&body), true);
                if resp.body["ok"].as_bool() == Some(true) {
                    Ok(resp.body["data"].clone())
                } else {
                    Err(format!(
                        "{}: {}",
                        resp.body["error_code"].as_str().unwrap_or("A1_INVALID"),
                        resp.body["error_message"].as_str().unwrap_or("array_join failed")
                    ))
                }
            }
            "array_leave" => {
                let body = params.to_string();
                let resp = self
                    .handle_local_array_http_async("POST", "/api/v1/array/leave", Some(&body), true)
                    .await;
                if resp.body["ok"].as_bool() == Some(true) {
                    Ok(resp.body["data"].clone())
                } else {
                    Err(format!(
                        "{}: {}",
                        resp.body["error_code"].as_str().unwrap_or("API_ERROR"),
                        resp.body["error_message"].as_str().unwrap_or("退出逻辑阵列失败")
                    ))
                }
            }
            "local_array_http" => {
                let http_method = params
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("GET");
                let http_path = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let body_str = params.get("body").map(|v| {
                    v.as_str()
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| v.to_string())
                });
                let resp = self
                    .handle_local_array_http_async(http_method, http_path, body_str.as_deref(), true)
                    .await;
                Ok(json!({
                    "http_status": resp.status,
                    "status": resp.status,
                    "body": resp.body,
                }))
            }

            other => Err(format!("UNKNOWN_SOCIAL_METHOD: {other}")),
        }
    }
}

// ---- Tauri Managed State ----

#[derive(Default)]
pub struct SocialState {
    engine: StdMutex<Option<Arc<SocialEngine>>>,
    pending_open_uris: StdMutex<Vec<String>>,
    shutting_down: AtomicBool,
}

impl SocialState {
    pub fn push_pending_open_uri(&self, uri: String) {
        if let Ok(mut list) = self.pending_open_uris.lock() {
            if list.len() < 16 {
                list.push(uri);
            }
        }
    }

    pub fn take_pending_open_uris(&self) -> Vec<String> {
        self.pending_open_uris
            .lock()
            .map(|mut list| std::mem::take(&mut *list))
            .unwrap_or_default()
    }

    pub(crate) fn get_or_init<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> Result<Arc<SocialEngine>, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("社交引擎正在退出".to_string());
        }
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| "SocialState mutex poisoned".to_string())?;
        if let Some(ref eng) = *guard {
            return Ok(Arc::clone(eng));
        }
        let base_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
        let social_dir = base_dir.join("social");
        let eng = SocialEngine::new(social_dir, EventEmitter::from_app(app.clone()))?;
        *guard = Some(Arc::clone(&eng));
        Ok(eng)
    }

    /// Deterministically closes all CRLY\x02 multi-cloud connections and flushes/closes SQLite WAL.
    /// Safe to invoke from synchronous Tauri tray quit and RunEvent::Exit callbacks.
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.engine.lock() {
            if let Some(eng) = guard.take() {
                eng.shutdown();
            }
        }
    }
}

pub fn extract_catlink_uris_from_args<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    let mut out = Vec::new();
    for raw in args {
        let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("catlink://f1#")
            || lower.starts_with("catlink://friend#")
            || lower.starts_with("catlink://d1#")
            || lower.starts_with("catlink://a1#")
            || lower.starts_with("catlink://p2#")
            || lower.starts_with("catlink://pair/")
        {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[tauri::command]
pub async fn social_invoke(
    state: State<'_, SocialState>,
    app: AppHandle,
    method: String,
    params_json: String,
) -> Result<String, String> {
    if method == "consume_pending_open_uris" {
        let uris = state.take_pending_open_uris();
        return Ok(json!({ "ok": true, "data": { "uris": uris } }).to_string());
    }
    if method == "get_media_base_url" {
        return Ok(json!({
            "ok": true,
            "data": {
                "base_url": social_media_base_url(),
                "social_media_base_url": social_media_base_url(),
                "scheme": SOCIAL_MEDIA_PROTOCOL_SCHEME,
            }
        })
        .to_string());
    }
    let params: Value = if params_json.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&params_json) {
            Ok(v) => v,
            Err(e) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("无效的参数 JSON：{e}"),
                })
                .to_string());
            }
        }
    };
    let engine = match state.get_or_init(&app) {
        Ok(e) => e,
        Err(e) => {
            return Ok(json!({ "ok": false, "error": e }).to_string());
        }
    };
    match engine.dispatch(method.trim(), params).await {
        Ok(data) => Ok(json!({ "ok": true, "data": data }).to_string()),
        Err(err) => Ok(json!({ "ok": false, "error": err }).to_string()),
    }
}

pub(crate) async fn format_social_local_http_proxy_response(
    engine: &Arc<SocialEngine>,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> String {
    let resp = engine
        .handle_local_array_http_async(method, path, body, true)
        .await;
    resp.to_proxy_envelope_json_string()
}

#[allow(dead_code)]
#[tauri::command]
pub async fn social_local_http_proxy(
    state: State<'_, SocialState>,
    app: AppHandle,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<String, String> {
    let engine = match state.get_or_init(&app) {
        Ok(e) => e,
        Err(e) => {
            return Ok(tenant_admin::ArrayHttpResponse::err_code("INTERNAL_ERROR", e)
                .to_proxy_envelope_json_string());
        }
    };
    Ok(format_social_local_http_proxy_response(&engine, &method, &path, body.as_deref()).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static ENGINE_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_engine(label: &str) -> (Arc<SocialEngine>, PathBuf) {
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "catlink-social-engine-{}-{}-{seq}",
            label,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let eng = SocialEngine::new(dir.clone(), EventEmitter::noop()).expect("create engine");
        (eng, dir)
    }

    #[tokio::test]
    async fn end_to_end_e2ee_dm_pending_redecrypt_read_receipt_and_account_sync() {
        let (eng_a, dir_a) = temp_engine("alice");
        let (eng_b, dir_b) = temp_engine("bob");

        // 1. Initialize two independent desktop accounts
        let prof_a = eng_a
            .dispatch("init_identity", json!({ "display_name": "星尘" }))
            .await
            .unwrap();
        let prof_b = eng_b
            .dispatch("init_identity", json!({ "display_name": "小明" }))
            .await
            .unwrap();
        assert_eq!(prof_a["initialized"], true);
        assert_eq!(prof_b["initialized"], true);

        let acct_a = eng_a.store.load_account().unwrap().unwrap();
        let acct_b = eng_b.store.load_account().unwrap().unwrap();
        let dm_id = canonical_dm_id(&acct_a.uid, &acct_b.uid).unwrap();

        // 2. Seed relays on Alice, generate compact catlink://f1# card & verify decoding
        eng_a
            .dispatch(
                "set_relays",
                json!({
                    "relays": [{
                        "node_id": "aliyun-sh-1",
                        "host": "198.51.100.10",
                        "port": 443,
                        "cert_sha256": "11".repeat(32),
                        "sni": "catrelay-v1.internal"
                    }]
                }),
            )
            .await
            .unwrap();
        let card = eng_a
            .dispatch("create_friend_card", json!({ "reusable": false, "ttl_hours": 24 }))
            .await
            .unwrap();
        let card_uri = card["uri"].as_str().unwrap();
        assert!(card_uri.starts_with("catlink://f1#"));
        let decoded = crypto::decode_friend_card_f1_uri(card_uri, None).unwrap();
        assert_eq!(decoded.uid, acct_a.uid);
        assert_eq!(decoded.display_name, "星尘");

        // Register each other in SQLite (simulating open_dm result)
        let now = now_ms();
        eng_a
            .store
            .upsert_friend(
                &acct_a.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: acct_b.uid.clone(),
                    peer_ed25519_pk: acct_b.ed25519_pk.clone(),
                    peer_x25519_pk: acct_b.x25519_pk.clone(),
                    safety_code: acct_b.safety_code.clone(),
                    display_name: acct_b.display_name.clone(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 1,
                    dm_epoch_keys: BTreeMap::new(),
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                },
            )
            .unwrap();
        eng_b
            .store
            .upsert_friend(
                &acct_b.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: acct_a.uid.clone(),
                    peer_ed25519_pk: acct_a.ed25519_pk.clone(),
                    peer_x25519_pk: acct_a.x25519_pk.clone(),
                    safety_code: acct_a.safety_code.clone(),
                    display_name: acct_a.display_name.clone(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 1,
                    dm_epoch_keys: BTreeMap::new(),
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                },
            )
            .unwrap();

        // 3. Alice encrypts DM WITHOUT embedding sender_device_cert -> Bob saves to pending_envelopes!
        let id_a = acct_a.identity();
        let b_x = hex_to_array::<32>(&acct_b.x25519_pk, "bx").unwrap();
        let root_key = derive_dm_root_key(id_a.x25519_sk, b_x, &acct_a.uid, &acct_b.uid, id_a.x25519_pk).unwrap();
        let plain_msg = json!({
            "v": 2,
            "op": "dm_msg",
            "body": "你好小明，这是纯桌面端到端加密消息！",
            "in_reply_to": Value::Null,
            "reply_preview": Value::Null,
            "sticker": Value::Null,
            "attachments": [],
            "sender_profile": { "name": "星尘", "profile_ver": 1 }
        });
        let enc_no_cert = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &root_key,
            1,
            "msg_pending_test_1",
            "dk_1",
            &acct_a.uid,
            &acct_a.peer_id(),
            "windows",
            &dm_id,
            "human_peer",
            now + 100,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&plain_msg).unwrap(),
            &acct_a.device_ed25519_seed,
            None,
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();

        assert!(eng_b
            .process_inbound_social_envelope(&enc_no_cert.envelope, false)
            .await
            .is_err());
        assert_eq!(
            eng_b.store.list_pending_envelopes(Some(&dm_id), 10).unwrap().len(),
            1
        );

        // Once Alice's DeviceCert arrives, Bob retries pending envelopes and recovers cleanly!
        eng_b
            .store
            .upsert_device(&StoredDevice {
                uid: acct_a.uid.clone(),
                device_id: acct_a.device_id.clone(),
                device_ed25519_pk: acct_a.device_ed25519_pk.clone(),
                label: acct_a.device_cert.label.clone(),
                platform: acct_a.device_cert.platform.clone(),
                issued_at_ms: acct_a.device_cert.issued_at_ms,
                last_seen_ms: now,
                online: true,
                revoked: false,
                cert_json: serde_json::to_string(&acct_a.device_cert).ok(),
                updated_at_ms: now,
            })
            .unwrap();
        assert_eq!(eng_b.retry_pending_envelopes(Some(&dm_id)).await.unwrap(), 1);
        assert!(eng_b
            .store
            .list_pending_envelopes(Some(&dm_id), 10)
            .unwrap()
            .is_empty());

        // Verify CleanMessageView projection & search on Bob
        let fetched_b = eng_b
            .dispatch("fetch_messages", json!({ "entity_id": dm_id, "limit": 20 }))
            .await
            .unwrap();
        let msgs_b = fetched_b["messages"].as_array().unwrap();
        assert_eq!(msgs_b.len(), 1);
        assert_eq!(msgs_b[0]["is_self"], false);
        assert_eq!(msgs_b[0]["origin_kind"], "human_peer");
        assert_eq!(msgs_b[0]["sender_uid"], acct_a.uid);
        assert_eq!(msgs_b[0]["body"], "你好小明，这是纯桌面端到端加密消息！");

        let search_b = eng_b
            .dispatch("search_messages", json!({ "q": "端到端加密", "entity_id": dm_id }))
            .await
            .unwrap();
        assert_eq!(search_b["hits"].as_array().unwrap().len(), 1);

        // 4. Recovery code export & import roundtrip
        let rec = eng_a.dispatch("export_recovery_code", json!({})).await.unwrap();
        let rec_code = rec["recovery_code"].as_str().unwrap();
        assert_eq!(rec["word_groups"].as_array().unwrap().len(), 14);
        assert_eq!(decode_recovery_code(rec_code).unwrap(), acct_a.master_seed);

        // 5. URI extraction from desktop launch args
        let uris = extract_catlink_uris_from_args(vec![
            "CatLink.exe".to_string(),
            card_uri.to_string(),
            "catlink://d1#abc123".to_string(),
            "--minimized".to_string(),
        ]);
        assert_eq!(uris.len(), 2);

        // 6. Clean deterministic shutdown
        eng_a.shutdown();
        eng_b.shutdown();
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn social_dispatch_covers_privacy_read_receipt_profile_recall_account_sync_and_guards() {
        let (eng_a, dir_a) = temp_engine("dispatch_a");
        let (eng_a2, dir_a2) = temp_engine("dispatch_a2");
        let (eng_b, dir_b) = temp_engine("dispatch_b");

        // Uninitialized get_identity returns initialized=false cleanly
        let init0 = eng_a.dispatch("get_identity", json!({})).await.unwrap();
        assert_eq!(init0["initialized"], false);

        eng_a
            .dispatch("init_identity", json!({ "display_name": "星尘" }))
            .await
            .unwrap();
        eng_b
            .dispatch("init_identity", json!({ "display_name": "小白" }))
            .await
            .unwrap();

        // Clone Alice's identity onto second desktop device via 56-char Crockford recovery code
        let rec = eng_a
            .dispatch("export_recovery_code", json!({}))
            .await
            .unwrap();
        let rec_code = rec["recovery_code"].as_str().unwrap();
        let prof_a2 = eng_a2
            .dispatch(
                "import_recovery_code",
                json!({ "recovery_code": rec_code, "display_name": "星尘-二号机" }),
            )
            .await
            .unwrap();
        let acct_a = eng_a.store.load_account().unwrap().unwrap();
        let acct_a2 = eng_a2.store.load_account().unwrap().unwrap();
        let acct_b = eng_b.store.load_account().unwrap().unwrap();
        assert_eq!(prof_a2["uid"], acct_a.uid);
        assert_ne!(acct_a.device_id, acct_a2.device_id);

        let dm_id = canonical_dm_id(&acct_a.uid, &acct_b.uid).unwrap();
        let now = now_ms();
        for (eng, self_a, peer) in [(&eng_a, &acct_a, &acct_b), (&eng_b, &acct_b, &acct_a)] {
            eng.store
                .upsert_friend(
                    &self_a.uid,
                    &StoredFriend {
                        entity_id: dm_id.clone(),
                        peer_uid: peer.uid.clone(),
                        peer_ed25519_pk: peer.ed25519_pk.clone(),
                        peer_x25519_pk: peer.x25519_pk.clone(),
                        safety_code: peer.safety_code.clone(),
                        display_name: peer.display_name.clone(),
                        alias: None,
                        avatar_webp_b64: None,
                        profile_ver: 1,
                        blocked: false,
                        muted: false,
                        pinned: false,
                        status: "active".to_string(),
                        key_epoch: 1,
                        dm_epoch_keys: BTreeMap::new(),
                        dm_grant_cert_json: None,
                        read_until_ts_ms: 0,
                        read_msg_id: None,
                        peer_read_until_ts_ms: 0,
                        unread_count: 0,
                        last_message_at_ms: None,
                        last_preview: None,
                        created_at_ms: now,
                        updated_at_ms: now,
                    },
                )
                .unwrap();
        }

        // Security guards on send_message: reject non-dm & context_refs to external friends
        assert!(eng_a
            .dispatch("send_message", json!({ "target_entity": "board:dev:b1", "body": "hi" }))
            .await
            .is_err());
        assert!(eng_a
            .dispatch(
                "send_message",
                json!({
                    "target_entity": dm_id,
                    "body": "hi",
                    "context_refs": [{ "kind": "conversation", "entity_id": "conv:dev:1" }]
                })
            )
            .await
            .is_err());

        // Account sync (u:<self_uid>) propagates friend book & alias from device A to device A2
        let alias_res = eng_a
            .dispatch(
                "update_friend_alias",
                json!({ "peer_uid": acct_b.uid, "alias": "白白" }),
            )
            .await
            .unwrap();
        assert_eq!(alias_res["alias"], "白白");

        let sync_book_payload = json!({
            "v": 2,
            "op": "sync_friend_book",
            "friends": [{
                "peer_uid": acct_b.uid,
                "dm_id": dm_id,
                "ed_pk": acct_b.ed25519_pk,
                "x_pk": acct_b.x25519_pk,
                "alias": "白白",
                "display_name": "小白",
                "blocked": false,
                "removed": false,
                "updated_at_ms": now + 100
            }]
        });
        let id_a = acct_a.identity();
        let enc_sync = encrypt_social_envelope(
            ENC_SCHEME_ACCOUNT_SYNC_V2,
            &id_a.account_sync_key,
            1,
            "sync_book_1",
            "dk_sb_1",
            &acct_a.uid,
            &acct_a.peer_id(),
            "windows",
            &format!("u:{}", acct_a.uid),
            "account_sync",
            now + 100,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&sync_book_payload).unwrap(),
            &acct_a.device_ed25519_seed,
            Some(acct_a.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert!(eng_a2
            .process_inbound_social_envelope(&enc_sync.envelope, false)
            .await
            .unwrap());
        let a2_friends = eng_a2
            .dispatch("list_friends", json!({ "include_blocked": true }))
            .await
            .unwrap();
        assert_eq!(a2_friends["friends"][0]["alias"], "白白");
        assert_eq!(a2_friends["friends"][0]["entity_id"], dm_id);

        // dm_profile_card + dm_read_receipt + dm_recall E2EE flow from Bob to Alice
        let id_b = acct_b.identity();
        let a_x = hex_to_array::<32>(&acct_a.x25519_pk, "ax").unwrap();
        let dm_key =
            derive_dm_root_key(id_b.x25519_sk, a_x, &acct_b.uid, &acct_a.uid, id_b.x25519_pk)
                .unwrap();

        // Insert a sent message on Alice to verify Bob's dm_read_receipt upgrades it to 'read'
        eng_a
            .store
            .insert_message(&StoredMessage {
                msg_id: "msg_a_sent_1".to_string(),
                dedupe_key: "dk_a_1".to_string(),
                entity_id: dm_id.clone(),
                from_uid: acct_a.uid.clone(),
                from_peer: acct_a.peer_id(),
                from_machine: "windows".to_string(),
                origin_kind: "human_owner".to_string(),
                is_self: true,
                op: "dm_msg".to_string(),
                body: "在吗".to_string(),
                in_reply_to: None,
                reply_preview_json: None,
                sticker_json: None,
                attachments_json: None,
                meta_json: "{}".to_string(),
                plain_sha256: "c".repeat(64),
                key_epoch: 1,
                social_receipt: "sent".to_string(),
                recalled: false,
                created_at_ms: now + 50,
                local_seq: 0,
                updated_at_ms: now + 50,
            })
            .unwrap();

        let rr_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_rr_1",
            "dk_rr_1",
            &acct_b.uid,
            &acct_b.peer_id(),
            "windows",
            &dm_id,
            "human_peer",
            now + 200,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({
                "v": 2,
                "op": "dm_read_receipt",
                "read_until_ts_ms": now + 100,
                "read_msg_id": "msg_a_sent_1"
            }))
            .unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert!(eng_a
            .process_inbound_social_envelope(&rr_env.envelope, false)
            .await
            .unwrap());
        let msgs_a = eng_a
            .dispatch("fetch_messages", json!({ "entity_id": dm_id }))
            .await
            .unwrap();
        assert_eq!(msgs_a["messages"][0]["social_receipt"], "read");

        // Settings update + block + remove + device list + quota
        let upd_prof = eng_a
            .dispatch(
                "update_settings",
                json!({ "display_name": "星尘酱", "send_read_receipts": false }),
            )
            .await
            .unwrap();
        assert_eq!(upd_prof["display_name"], "星尘酱");
        assert_eq!(upd_prof["settings"]["send_read_receipts"], false);

        let devs = eng_a.dispatch("list_devices", json!({})).await.unwrap();
        assert!(!devs["devices"].as_array().unwrap().is_empty());

        let quota = eng_a.dispatch("get_quota", json!({})).await.unwrap();
        assert!(quota["user_quota_bytes"].as_u64().unwrap() > 0);

        eng_a
            .dispatch("block_friend", json!({ "peer_uid": acct_b.uid, "blocked": true }))
            .await
            .unwrap();
        assert_eq!(
            eng_a
                .dispatch("list_friends", json!({ "include_blocked": false }))
                .await
                .unwrap()["friends"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        eng_a
            .dispatch("remove_friend", json!({ "peer_uid": acct_b.uid }))
            .await
            .unwrap();
        assert_eq!(
            eng_a
                .dispatch("list_friends", json!({ "include_blocked": true }))
                .await
                .unwrap()["friends"]
                .as_array()
                .unwrap()
                .len(),
            0
        );

        eng_a.shutdown();
        eng_a2.shutdown();
        eng_b.shutdown();
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_a2);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn r1_security_regression_guards_cover_event_type_traversal_revocation_topology_inbound_and_card_defaults() {
        let (eng_a, dir_a) = temp_engine("r1_sec_a");
        let (eng_b, dir_b) = temp_engine("r1_sec_b");

        // 1. catlink://social-event must use `"type"` key (not `"event"`)
        let ev_payload = build_social_event_payload("message", json!({ "msg_id": "m1" }));
        assert_eq!(ev_payload["type"], "message");
        assert!(ev_payload.get("event").is_none());

        // 2. get_media_base_url & get_identity expose social_media_base_url
        let base_res = eng_a.dispatch("get_media_base_url", json!({})).await.unwrap();
        assert_eq!(base_res["social_media_base_url"], social_media_base_url());
        let id0 = eng_a.dispatch("get_identity", json!({})).await.unwrap();
        assert_eq!(id0["social_media_base_url"], social_media_base_url());

        eng_a
            .dispatch("init_identity", json!({ "display_name": "星尘" }))
            .await
            .unwrap();
        eng_b
            .dispatch("init_identity", json!({ "display_name": "小黑" }))
            .await
            .unwrap();
        let mut acct_a = eng_a.store.load_account().unwrap().unwrap();
        acct_a.role = "owner".to_string();
        eng_a.store.save_account(&acct_a).unwrap();
        let acct_b = eng_b.store.load_account().unwrap().unwrap();
        let dm_id = canonical_dm_id(&acct_a.uid, &acct_b.uid).unwrap();
        let now = now_ms();

        // 3. create_friend_card reusable=true defaults to 168h (7 days) & max_uses=20
        eng_a
            .store
            .upsert_relays(&[StoredRelay {
                node_id: "relay-1".to_string(),
                host: "198.51.100.10".to_string(),
                port: 443,
                cert_sha256: "11".repeat(32),
                sni: DEFAULT_RELAY_SNI.to_string(),
                state: "ACTIVE".to_string(),
                priority: 100,
                topology_epoch: 1,
                topology_ed25519_pk: None,
                updated_at_ms: now,
            }])
            .unwrap();
        let reusable_card = eng_a
            .dispatch("create_friend_card", json!({ "reusable": true }))
            .await
            .unwrap();
        let decoded_reusable =
            crypto::decode_friend_card_f1_uri(reusable_card["uri"].as_str().unwrap(), None).unwrap();
        assert!(decoded_reusable.reusable);
        assert_eq!(decoded_reusable.admission.as_ref().unwrap().max_uses, 20);
        let ttl_sec = (decoded_reusable.card_exp_sec as i64) - (now / 1000);
        assert!(
            (167 * 3600..=169 * 3600).contains(&ttl_sec),
            "expected ~168h ttl, got {ttl_sec}s"
        );

        // 4. download_media rejects path traversal bundle_ids & missing hashes/nonce
        for bad_id in [
            "../secret",
            "..\\secret",
            "bnd/evil",
            "bnd\\evil",
            "a",
            ".leadingdot",
            "trailingdot.",
            "bad$char",
        ] {
            assert!(validate_safe_bundle_id(bad_id).is_err(), "should reject {bad_id}");
            assert!(
                eng_a
                    .dispatch("download_media", json!({ "bundle_id": bad_id }))
                    .await
                    .is_err(),
                "download_media must reject traversal {bad_id}"
            );
        }
        assert!(extract_social_media_bundle_id("http://catlink-social-media.localhost/../etc").is_none());
        assert!(extract_social_media_bundle_id("http://evil.example/bnd_123456").is_none());
        assert_eq!(
            extract_social_media_bundle_id("http://catlink-social-media.localhost/bnd_valid_1234"),
            Some("bnd_valid_1234")
        );

        // Missing base_nonce_hex / bundle_sha256 / plain_sha256 must be rejected
        let fake_key_b64 = B64_STD.encode([0x42u8; 32]);
        assert!(eng_a
            .dispatch(
                "download_media",
                json!({
                    "bundle_id": "bnd_missing_hashes_01",
                    "file_key_b64": fake_key_b64,
                })
            )
            .await
            .is_err());

        // 5. Custom protocol response security headers, MIME whitelist & HTTP Range
        let png_path = eng_a.safe_media_file_path("bnd_proto_png_1").unwrap();
        fs::write(&png_path, b"0123456789abcdef").unwrap();
        let ok_resp = build_social_media_file_response("GET", None, &png_path, "pic.png", "image/png");
        assert_eq!(ok_resp.status(), StatusCode::OK);
        assert_eq!(ok_resp.headers().get(header::CONTENT_TYPE).unwrap(), "image/png");
        assert_eq!(ok_resp.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
        assert_eq!(
            ok_resp.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            "default-src 'none'; sandbox"
        );
        assert_eq!(ok_resp.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(), "*");
        assert!(ok_resp.headers().get(header::CONTENT_DISPOSITION).is_none());

        let svg_resp = build_social_media_file_response("GET", None, &png_path, "xss.svg", "image/svg+xml");
        assert_eq!(svg_resp.headers().get(header::CONTENT_TYPE).unwrap(), "application/octet-stream");
        assert!(svg_resp
            .headers()
            .get(header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("attachment;"));

        let range_resp =
            build_social_media_file_response("GET", Some("bytes=4-7"), &png_path, "clip.mp4", "video/mp4");
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range_resp.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 4-7/16");
        assert_eq!(range_resp.body().as_slice(), b"4567");

        let bad_range =
            build_social_media_file_response("GET", Some("bytes=100-200"), &png_path, "clip.mp4", "video/mp4");
        assert_eq!(bad_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        // Register friend B on A
        eng_a
            .store
            .upsert_friend(
                &acct_a.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: acct_b.uid.clone(),
                    peer_ed25519_pk: acct_b.ed25519_pk.clone(),
                    peer_x25519_pk: acct_b.x25519_pk.clone(),
                    safety_code: acct_b.safety_code.clone(),
                    display_name: "小黑".to_string(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 1,
                    dm_epoch_keys: BTreeMap::new(),
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                },
            )
            .unwrap();

        // 6. Unsigned or tampered device_revoked MUST be rejected!
        eng_a
            .handle_server_social_event(
                "device_revoked",
                &json!({
                    "uid": acct_b.uid,
                    "device_id": acct_b.device_id,
                    "revoked_at_ms": now,
                }),
            )
            .await;
        assert!(
            !eng_a.store.is_device_revoked(&acct_b.uid, &acct_b.device_id).unwrap(),
            "unsigned device_revoked must not revoke device"
        );
        eng_a
            .handle_server_social_event(
                "device_revoked",
                &json!({
                    "uid": acct_b.uid,
                    "device_id": acct_b.device_id,
                    "revoked_at_ms": now,
                    "owner_sig_hex": "aa".repeat(64),
                }),
            )
            .await;
        assert!(
            !eng_a.store.is_device_revoked(&acct_b.uid, &acct_b.device_id).unwrap(),
            "forged signature device_revoked must not revoke device"
        );
        // Valid signed device_revoked succeeds
        let id_b = acct_b.identity();
        let valid_rev = sign_device_revocation_notice(&id_b, "d_peer_stolen", now).unwrap();
        eng_a
            .handle_server_social_event(
                "device_revoked",
                &json!({
                    "uid": valid_rev.uid,
                    "device_id": valid_rev.device_id,
                    "revoked_at_ms": valid_rev.revoked_at_ms,
                    "owner_sig_hex": valid_rev.owner_sig_hex,
                }),
            )
            .await;
        assert!(eng_a.store.is_device_revoked(&acct_b.uid, "d_peer_stolen").unwrap());

        // 7. apply_public_topology without valid topology_pk & unsigned DrainNotice must NOT poison relays
        eng_a.apply_public_topology(&PublicTopology {
            epoch: 99,
            updated_at_ms: now,
            nodes: vec![wire::PublicNodeDescriptor {
                node_id: "evil-relay".to_string(),
                endpoints: vec![wire::EndpointDescriptor {
                    host: "203.0.113.99".to_string(),
                    port: 443,
                    high_bandwidth: false,
                    servername: None,
                }],
                cert_sha256: "ee".repeat(32),
                state: "ACTIVE".to_string(),
                priority: 999,
            }],
            topology_sig_hex: "ff".repeat(64),
        });
        assert!(
            !eng_a.store.list_relays().unwrap().iter().any(|r| r.node_id == "evil-relay"),
            "unsigned topology without topology_pk must not persist"
        );
        eng_a
            .handle_wire_event(WireEvent::DrainNotice {
                node_id: "relay-1".to_string(),
                notice: wire::DrainNotice {
                    node_id: "relay-1".to_string(),
                    node_state: "DRAINING".to_string(),
                    epoch: 100,
                    replacement_nodes: vec![wire::PublicNodeDescriptor {
                        node_id: "evil-drain-node".to_string(),
                        endpoints: vec![wire::EndpointDescriptor {
                            host: "203.0.113.88".to_string(),
                            port: 443,
                            high_bandwidth: false,
                            servername: None,
                        }],
                        cert_sha256: "dd".repeat(32),
                        state: "ACTIVE".to_string(),
                        priority: 999,
                    }],
                    public_topology: None,
                    reconnect_jitter_ms: 100,
                },
            })
            .await;
        assert!(
            !eng_a
                .store
                .list_relays()
                .unwrap()
                .iter()
                .any(|r| r.node_id == "evil-drain-node"),
            "unsigned DrainNotice replacement node must not persist"
        );

        // 8. Inbound guards: future timestamp, clamped dm_read_receipt, malicious SVG avatar, blocked/removed friend
        let a_x = hex_to_array::<32>(&acct_a.x25519_pk, "ax").unwrap();
        let dm_key =
            derive_dm_root_key(id_b.x25519_sk, a_x, &acct_b.uid, &acct_a.uid, id_b.x25519_pk)
                .unwrap();

        // Future timestamp (> now + 300s) rejected
        let future_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_future_1",
            "dk_fut",
            &acct_b.uid,
            &acct_b.peer_id(),
            "linux",
            &dm_id,
            "human_peer",
            now + 600_000,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({ "v": 2, "op": "dm_msg", "body": "from future" })).unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert_eq!(
            eng_a
                .process_inbound_social_envelope(&future_env.envelope, false)
                .await
                .unwrap_err(),
            "FUTURE_TIMESTAMP_REJECTED"
        );

        // dm_read_receipt with absurd future read_until_ts_ms is clamped to <= now + 60_000
        let rr_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_rr_clamp",
            "dk_rrc",
            &acct_b.uid,
            &acct_b.peer_id(),
            "linux",
            &dm_id,
            "human_peer",
            now,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({
                "v": 2,
                "op": "dm_read_receipt",
                "read_until_ts_ms": now + 99_999_999,
            }))
            .unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert!(eng_a.process_inbound_social_envelope(&rr_env.envelope, false).await.unwrap());
        let f_after_rr = eng_a.store.get_friend_by_entity(&dm_id).unwrap().unwrap();
        assert!(f_after_rr.peer_read_until_ts_ms <= now_ms() + MAX_READ_RECEIPT_SKEW_MS + 1000);

        // dm_profile_card with SVG DataURL is ignored
        let svg_b64 = B64_STD.encode(b"<svg onload=alert(1)></svg>");
        let prof_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_svg_prof",
            "dk_svg",
            &acct_b.uid,
            &acct_b.peer_id(),
            "linux",
            &dm_id,
            "human_peer",
            now,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({
                "v": 2,
                "op": "dm_profile_card",
                "profile_ver": 5,
                "display_name": "小黑改名",
                "avatar_webp_b64": format!("data:image/svg+xml;base64,{svg_b64}"),
            }))
            .unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert!(eng_a.process_inbound_social_envelope(&prof_env.envelope, false).await.unwrap());
        let f_after_prof = eng_a.store.get_friend_by_entity(&dm_id).unwrap().unwrap();
        assert!(f_after_prof.avatar_webp_b64.is_none(), "SVG avatar must be rejected");

        // Normal inbound message from peer -> verify machine_id & from_machine are blank, then test RangeSync peer tombstone!
        let peer_msg_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_peer_for_tombstone",
            "dk_pft",
            &acct_b.uid,
            &acct_b.peer_id(),
            "secret-workstation-host",
            &dm_id,
            "human_peer",
            now,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({ "v": 2, "op": "dm_msg", "body": "好友可撤回消息" })).unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert!(eng_a.process_inbound_social_envelope(&peer_msg_env.envelope, false).await.unwrap());
        let fetched = eng_a
            .dispatch("fetch_messages", json!({ "entity_id": dm_id }))
            .await
            .unwrap();
        let m0 = &fetched["messages"][0];
        assert_eq!(m0["from_machine"], "");
        assert_eq!(m0["sender_display"]["machine_id"], "");

        // RangeSync remote tombstone recalls peer's message even though peer != self
        let applied = eng_a.apply_range_sync_tombstones(
            &[format!("u:{}", acct_a.uid), dm_id.clone()],
            &[TombstoneRecord {
                kind: "message".to_string(),
                target_id: "msg_peer_for_tombstone".to_string(),
                deleted_at_ms: now + 50,
                entity_id: None,
                author_uid: None,
            }],
            now + 60,
        );
        assert_eq!(applied, 1);
        let fetched_after_recall = eng_a
            .dispatch("fetch_messages", json!({ "entity_id": dm_id }))
            .await
            .unwrap();
        assert_eq!(fetched_after_recall["messages"][0]["op"], "dm_recall");
        assert_eq!(fetched_after_recall["messages"][0]["body"], "（消息已撤回）");

        // Blocked friend inbound MUST be rejected
        eng_a.store.set_friend_blocked(&acct_b.uid, true, now + 100).unwrap();
        let blocked_env = encrypt_social_envelope(
            ENC_SCHEME_DM_E2EE_V2,
            &dm_key,
            1,
            "msg_blocked_1",
            "dk_blk",
            &acct_b.uid,
            &acct_b.peer_id(),
            "linux",
            &dm_id,
            "human_peer",
            now + 110,
            DEFAULT_TTL_SEC,
            "none",
            &serde_json::to_vec(&json!({ "v": 2, "op": "dm_msg", "body": "should reject" })).unwrap(),
            &acct_b.device_ed25519_seed,
            Some(acct_b.device_cert.clone()),
            random_bytes::<16>(),
            random_bytes::<12>(),
        )
        .unwrap();
        assert_eq!(
            eng_a
                .process_inbound_social_envelope(&blocked_env.envelope, false)
                .await
                .unwrap_err(),
            "FRIEND_BLOCKED_OR_INACTIVE"
        );

        // Removed (status="left") friend inbound MUST also be rejected
        eng_a.store.set_friend_blocked(&acct_b.uid, false, now + 120).unwrap();
        eng_a.store.set_friend_removed(&acct_b.uid, now + 130).unwrap();
        assert_eq!(
            eng_a
                .process_inbound_social_envelope(&blocked_env.envelope, false)
                .await
                .unwrap_err(),
            "FRIEND_BLOCKED_OR_INACTIVE"
        );

        eng_a.shutdown();
        eng_b.shutdown();
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn send_message_with_inline_data_b64_uploads_cbin_v2_and_strips_file_keys_from_meta() {
        use std::io::Cursor;

        let (eng_a, dir_a) = temp_engine("send_att_a");
        let (eng_b, dir_b) = temp_engine("send_att_b");
        eng_a
            .dispatch("init_identity", json!({ "display_name": "星尘" }))
            .await
            .unwrap();
        eng_b
            .dispatch("init_identity", json!({ "display_name": "小橘" }))
            .await
            .unwrap();
        let acct_a = eng_a.store.load_account().unwrap().unwrap();
        let acct_b = eng_b.store.load_account().unwrap().unwrap();
        let dm_id = canonical_dm_id(&acct_a.uid, &acct_b.uid).unwrap();
        let now = now_ms();

        for (eng, self_a, peer) in [(&eng_a, &acct_a, &acct_b), (&eng_b, &acct_b, &acct_a)] {
            eng.store
                .upsert_friend(
                    &self_a.uid,
                    &StoredFriend {
                        entity_id: dm_id.clone(),
                        peer_uid: peer.uid.clone(),
                        peer_ed25519_pk: peer.ed25519_pk.clone(),
                        peer_x25519_pk: peer.x25519_pk.clone(),
                        safety_code: peer.safety_code.clone(),
                        display_name: peer.display_name.clone(),
                        alias: None,
                        avatar_webp_b64: None,
                        profile_ver: 1,
                        blocked: false,
                        muted: false,
                        pinned: false,
                        status: "active".to_string(),
                        key_epoch: 1,
                        dm_epoch_keys: BTreeMap::new(),
                        dm_grant_cert_json: None,
                        read_until_ts_ms: 0,
                        read_msg_id: None,
                        peer_read_until_ts_ms: 0,
                        unread_count: 0,
                        last_message_at_ms: None,
                        last_preview: None,
                        created_at_ms: now,
                        updated_at_ms: now,
                    },
                )
                .unwrap();
        }

        // Attach a mock CRLY\x02 wire slot to Alice that handles 0x20..0x22 + 0x10->0x11
        let id_a = acct_a.identity();
        let auth_a = SocialAuthParams {
            uid: acct_a.uid.clone(),
            device_id: acct_a.device_id.clone(),
            device_ed25519_seed: acct_a.device_ed25519_seed,
            account_ed25519_seed: id_a.ed25519_seed,
            device_cert: acct_a.device_cert.clone(),
            account_cert: None,
            admission_card_b64: None,
            device_enroll_token: None,
            recovery_enroll: false,
            subscribed_entities: vec![format!("u:{}", acct_a.uid), dm_id.clone()],
            array_domain_id: None,
            array_access_pass_a1: None,
            array_tenant_grant_cert: None,
            array_operator_delegation_cert: None,
        };
        let (ev_tx, _ev_rx) = mpsc::channel(32);
        let (mock_pool, mut out_rx) = SocialWirePool::start_mock_for_test(auth_a, "mock-relay-1", ev_tx);
        *eng_a.wire_pool.lock().unwrap() = Some(Arc::clone(&mock_pool));

        let captured_env: Arc<StdMutex<Option<WireRelayEnvelope>>> = Arc::new(StdMutex::new(None));
        let captured_cbin: Arc<StdMutex<Vec<u8>>> = Arc::new(StdMutex::new(Vec::new()));
        let captured_env_srv = Arc::clone(&captured_env);
        let captured_cbin_srv = Arc::clone(&captured_cbin);
        let pool_srv = Arc::clone(&mock_pool);
        let mock_server = tokio::spawn(async move {
            while let Some(raw_frame) = out_rx.recv().await {
                let mut cur = Cursor::new(raw_frame);
                let Ok(Some((ft, pl))) = wire::read_frame_with_limit(&mut cur, 4 * 1024 * 1024).await else {
                    break;
                };
                match ft {
                    wire::FRAME_BUNDLE_UPLOAD_INIT => {
                        let req: wire::BundleUploadInit = serde_json::from_slice(&pl).unwrap();
                        let reply = wire::BundleComplete {
                            req_id: req.req_id,
                            bundle_id: req.bundle_id,
                            status: Some("READY_TO_STREAM".to_string()),
                            ..Default::default()
                        };
                        pool_srv
                            .inject_mock_inbound_frame(
                                "mock-relay-1",
                                wire::FRAME_BUNDLE_COMPLETE,
                                serde_json::to_vec(&reply).unwrap(),
                            )
                            .await;
                    }
                    wire::FRAME_BUNDLE_CHUNK => {
                        let (_hdr, bin): (wire::BundleChunkHeader, &[u8]) =
                            wire::decode_hybrid_payload(&pl).unwrap();
                        captured_cbin_srv.lock().unwrap().extend_from_slice(bin);
                    }
                    wire::FRAME_BUNDLE_COMPLETE => {
                        let req: wire::BundleComplete = serde_json::from_slice(&pl).unwrap();
                        let reply = wire::BundleComplete {
                            req_id: req.req_id,
                            bundle_id: req.bundle_id,
                            status: Some("STORED".to_string()),
                            ..Default::default()
                        };
                        pool_srv
                            .inject_mock_inbound_frame(
                                "mock-relay-1",
                                wire::FRAME_BUNDLE_COMPLETE,
                                serde_json::to_vec(&reply).unwrap(),
                            )
                            .await;
                    }
                    wire::FRAME_RELAY_ENVELOPE => {
                        let env: WireRelayEnvelope = serde_json::from_slice(&pl).unwrap();
                        let ack = wire::EnvelopeAck {
                            req_id: env.req_id.clone(),
                            msg_id: env.msg_id.clone(),
                            dedupe_key: env.dedupe_key.clone(),
                            status: "CLOUD_STORED".to_string(),
                            node_id: "mock-relay-1".to_string(),
                            node_seq: Some(1),
                            stored_at_ms: now_ms(),
                            error_code: None,
                            error_message: None,
                        };
                        *captured_env_srv.lock().unwrap() = Some(env);
                        pool_srv
                            .inject_mock_inbound_frame(
                                "mock-relay-1",
                                wire::FRAME_ENVELOPE_ACK,
                                serde_json::to_vec(&ack).unwrap(),
                            )
                            .await;
                        break;
                    }
                    _ => {}
                }
            }
        });

        let fake_voice = b"OggS-fake-voice-payload-1234567890";
        let send_res = eng_a
            .dispatch(
                "send_message",
                json!({
                    "target_entity": dm_id,
                    "body": "",
                    "attachments": [{
                        "name": "voice_01.ogg",
                        "mime": "audio/ogg",
                        "kind": "voice",
                        "bytes": fake_voice.len(),
                        "duration_ms": 4200,
                        "data_b64": B64_STD.encode(fake_voice),
                    }],
                }),
            )
            .await
            .expect("send_message with inline data_b64 should succeed");
        let _ = mock_server.await;

        // Verify outbound CleanMessageView projection: has meta.attachments + meta.voice, NO file_key_b64!
        let msg_view = &send_res["message"];
        let msg_str = serde_json::to_string(msg_view).unwrap();
        assert!(!msg_str.contains("file_key_b64"), "frontend view must never expose file_key_b64");
        assert!(!msg_str.contains("base_nonce_hex"), "frontend view must never expose base_nonce_hex");
        assert!(!msg_str.contains("social_attachments"), "legacy social_attachments must not appear");

        let atts = msg_view["meta"]["attachments"].as_array().expect("meta.attachments array");
        assert_eq!(atts.len(), 1);
        let bid = atts[0]["bundle_id"].as_str().unwrap();
        assert_eq!(atts[0]["file_id"], bid);
        assert_eq!(atts[0]["kind"], "voice");
        assert_eq!(atts[0]["mime_type"], "audio/ogg");
        assert_eq!(atts[0]["url"], build_social_media_url(bid));
        assert_eq!(msg_view["meta"]["voice"]["file_id"], bid);
        assert_eq!(msg_view["meta"]["voice"]["duration_ms"], 4200);
        assert_eq!(msg_view["meta"]["voice"]["url"], build_social_media_url(bid));
        assert_eq!(msg_view["from_machine"], "");
        assert_eq!(msg_view["sender_display"]["machine_id"], "");

        // Sender local plaintext cache exists & matches original bytes
        let cached_file = eng_a.verified_existing_media_path(bid).unwrap().expect("cached file");
        assert_eq!(fs::read(&cached_file).unwrap(), fake_voice);

        // Uploaded wire CBIN\x02 starts with CBIN\x02 magic
        let cbin_bytes = captured_cbin.lock().unwrap().clone();
        assert!(cbin_bytes.starts_with(crypto::CBIN_V2_MAGIC));

        // Deliver the captured E2EE envelope to Bob -> Bob persists DPAPI descriptor & projects clean meta.attachments!
        let wire_env = captured_env.lock().unwrap().clone().expect("captured wire envelope");
        assert!(eng_b.process_inbound_wire_envelope(&wire_env, false).await.unwrap());
        let bob_desc = eng_b
            .store
            .get_media_descriptor(bid)
            .unwrap()
            .expect("Bob stored DPAPI media descriptor for on-demand decrypt");
        assert_eq!(bob_desc.bundle_id, bid);
        assert_eq!(bob_desc.plain_sha256, crypto::sha256_hex(fake_voice));
        assert_eq!(bob_desc.bundle_sha256, crypto::sha256_hex(&cbin_bytes));

        let bob_msgs = eng_b
            .dispatch("fetch_messages", json!({ "entity_id": dm_id }))
            .await
            .unwrap();
        let bob_msg = &bob_msgs["messages"][0];
        let bob_str = serde_json::to_string(bob_msg).unwrap();
        assert!(!bob_str.contains("file_key_b64"), "Bob frontend view must never expose file_key_b64");
        assert!(!bob_str.contains("base_nonce_hex"), "Bob frontend view must never expose base_nonce_hex");
        assert_eq!(bob_msg["meta"]["attachments"][0]["file_id"], bid);
        assert_eq!(bob_msg["meta"]["attachments"][0]["url"], build_social_media_url(bid));
        assert_eq!(bob_msg["meta"]["voice"]["file_id"], bid);

        eng_a.shutdown();
        eng_b.shutdown();
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn logical_array_local_http_and_dispatch_end_to_end() {
        let (eng, dir) = temp_engine("logical_array_e2e");
        eng.dispatch("init_identity", json!({ "display_name": "ArrayGuest" }))
            .await
            .unwrap();
        let acct = eng.store.load_account().unwrap().unwrap();
        let now = now_ms();
        let now_sec = (now / 1000) as u32;

        // Seed a local chat message so we can assert leave preserves full local history
        let peer_id = derive_account_identity(&random_bytes::<32>());
        let dm_id = canonical_dm_id(&acct.uid, &peer_id.uid).unwrap();
        eng.store
            .upsert_friend(
                &acct.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: peer_id.uid.clone(),
                    peer_ed25519_pk: hex::encode(peer_id.ed25519_pk),
                    peer_x25519_pk: hex::encode(peer_id.x25519_pk),
                    safety_code: peer_id.safety_code.clone(),
                    display_name: "Peer".to_string(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 1,
                    dm_epoch_keys: BTreeMap::new(),
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                },
            )
            .unwrap();
        eng.store
            .insert_message(&StoredMessage {
                msg_id: "msg_keep_after_leave".to_string(),
                dedupe_key: "dk_keep_1".to_string(),
                entity_id: dm_id.clone(),
                from_uid: acct.uid.clone(),
                from_peer: acct.peer_id(),
                from_machine: "windows".to_string(),
                origin_kind: "human_owner".to_string(),
                is_self: true,
                op: "dm_msg".to_string(),
                body: "local history must survive leave".to_string(),
                in_reply_to: None,
                reply_preview_json: None,
                sticker_json: None,
                attachments_json: None,
                meta_json: "{}".to_string(),
                plain_sha256: "a".repeat(64),
                key_epoch: 1,
                social_receipt: "sent".to_string(),
                recalled: false,
                created_at_ms: now,
                local_seq: 0,
                updated_at_ms: now,
            })
            .unwrap();

        let root_seed = [0x24u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let bootstrap = CardRelayEndpoint {
            node_id: "node-array-1".to_string(),
            host: "198.51.100.20".to_string(),
            port: 443,
            cert_sha256: "ab".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };
        let encoded = array_pass::encode_array_access_pass_a1(&array_pass::ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: root_seed,
            operator_cert: None,
            pass_id_raw16: Some([0x5Au8; 16]),
            issued_at_sec: now_sec.saturating_sub(30),
            exp_sec: now_sec.saturating_add(3600),
            max_uses: 1,
            quota_mb: 256,
            allow_full_tenant: true,
            allow_remote_relay: false,
            bound_uid: Some(&acct.uid),
            label: "Desktop Invite",
            domain_name: "Test Array",
            bootstrap_nodes: &[bootstrap],
        })
        .unwrap();

        // Launch args extractor recognizes catlink://a1#
        let extracted = extract_catlink_uris_from_args(vec![
            "CatLink.exe".to_string(),
            encoded.uri.clone(),
        ]);
        assert_eq!(extracted, vec![encoded.uri.clone()]);

        // 1. array_status before join
        let st0 = eng.dispatch("array_status", json!({})).await.unwrap();
        assert_eq!(st0["joined"], false);

        // 2. array_pass_inspect
        let insp = eng
            .dispatch("array_pass_inspect", json!({ "uri": encoded.uri }))
            .await
            .unwrap();
        assert_eq!(insp["valid"], true);
        assert_eq!(insp["display_name"], "Test Array");
        assert_eq!(insp["label"], "Desktop Invite");

        // 3. Non-loopback join rejected by handle_local_array_http
        let non_lb = eng.handle_local_array_http(
            "POST",
            "/api/v1/array/join",
            Some(&json!({ "uri": encoded.uri }).to_string()),
            false,
        );
        assert_eq!(non_lb.status, 403);
        assert_eq!(non_lb.body["error_code"], "LOOPBACK_ONLY");

        // 4. Loopback array_join persists state and syncs bootstrap relays
        let joined = eng
            .dispatch("array_join", json!({ "uri": encoded.uri }))
            .await
            .unwrap();
        assert_eq!(joined["joined"], true);
        assert_eq!(joined["array_summary"]["domain_id"], encoded.domain_id);
        assert!(eng
            .store
            .list_relays()
            .unwrap()
            .iter()
            .any(|r| r.node_id == "node-array-1"));

        // 5. local_array_http proxy route returns joined status
        let http_st = eng
            .dispatch(
                "local_array_http",
                json!({ "method": "GET", "path": "/api/v1/array/status" }),
            )
            .await
            .unwrap();
        assert_eq!(http_st["status"], 200);
        assert_eq!(http_st["body"]["data"]["joined"], true);

        // 6. array_leave clears membership while preserving local messages
        let left = eng
            .dispatch(
                "array_leave",
                json!({ "confirm": true, "purge_cloud_data": true }),
            )
            .await
            .unwrap();
        assert_eq!(left["ok"], true);
        assert_eq!(left["local_history_preserved"], true);
        let st_after = eng.dispatch("array_status", json!({})).await.unwrap();
        assert_eq!(st_after["joined"], false);
        let msgs_after = eng.store.fetch_messages(&dm_id, 10, None).unwrap();
        assert_eq!(msgs_after.len(), 1);
        assert_eq!(msgs_after[0].msg_id, "msg_keep_after_leave");

        eng.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn logical_array_v3_online_wire_events_account_sync_proxy_status_and_signed_leave() {
        use std::io::Cursor;

        let captured_events: Arc<StdMutex<Vec<(String, Value)>>> =
            Arc::new(StdMutex::new(Vec::new()));
        let captured_for_emit = Arc::clone(&captured_events);
        let emitter = EventEmitter {
            emit_fn: Arc::new(move |ev: &str, data: Value| {
                if let Ok(mut list) = captured_for_emit.lock() {
                    list.push((ev.to_string(), data));
                }
            }),
        };

        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "catlink-social-engine-v3-online-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let eng = SocialEngine::new(dir.clone(), emitter).expect("create engine");

        eng.dispatch("init_identity", json!({ "display_name": "V3Desktop" }))
            .await
            .unwrap();
        let acct = eng.store.load_account().unwrap().unwrap();
        let now = now_ms();
        let now_sec = (now / 1000) as u32;

        // 1. social_local_http_proxy MUST preserve exact HTTP status codes (404 / 405 / 410 / 503 / 200)
        let p404: Value = serde_json::from_str(
            &format_social_local_http_proxy_response(&eng, "GET", "/api/v1/array/nonexistent", None)
                .await,
        )
        .unwrap();
        assert_eq!(p404["http_status"], 404);
        assert_eq!(p404["body"]["error_code"], "NOT_FOUND");

        let p405: Value = serde_json::from_str(
            &format_social_local_http_proxy_response(&eng, "DELETE", "/api/v1/array/status", None)
                .await,
        )
        .unwrap();
        assert_eq!(p405["http_status"], 405);
        assert_eq!(p405["body"]["error_code"], "METHOD_NOT_ALLOWED");

        let p503: Value = serde_json::from_str(
            &format_social_local_http_proxy_response(
                &eng,
                "GET",
                "/api/v1/admin/domain/overview",
                None,
            )
            .await,
        )
        .unwrap();
        assert_eq!(p503["http_status"], 503);
        assert_eq!(p503["body"]["error_code"], "DOMAIN_NOT_INITIALIZED");

        // Expired pass via proxy returns HTTP 410 PASS_EXPIRED
        let root_seed = [0x31u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let domain_id = array_pass::derive_domain_id(&root_pk);
        let node_seed = [0x33u8; 32];
        let node_pk = ed25519_pk_from_seed(&node_seed);
        let bootstrap = CardRelayEndpoint {
            node_id: "node-v3-1".to_string(),
            host: "198.51.100.30".to_string(),
            port: 443,
            cert_sha256: "ab".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };
        let expired_a1 = array_pass::encode_array_access_pass_a1(&array_pass::ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: root_seed,
            operator_cert: None,
            pass_id_raw16: Some([0x12u8; 16]),
            issued_at_sec: now_sec.saturating_sub(7200),
            exp_sec: now_sec.saturating_sub(3600),
            max_uses: 1,
            quota_mb: 256,
            allow_full_tenant: false,
            allow_remote_relay: false,
            bound_uid: Some(&acct.uid),
            label: "Expired",
            domain_name: "V3 Test",
            bootstrap_nodes: &[bootstrap.clone()],
        })
        .unwrap();
        let p410: Value = serde_json::from_str(
            &format_social_local_http_proxy_response(
                &eng,
                "POST",
                "/api/v1/array/join",
                Some(&json!({ "uri": expired_a1.uri }).to_string()),
            )
            .await,
        )
        .unwrap();
        assert_eq!(p410["http_status"], 410);
        assert_eq!(p410["body"]["error_code"], "PASS_EXPIRED");

        // 2. Seed local chat history so we verify leave/kick never deletes messages or min_seen_epoch
        let peer_id = derive_account_identity(&random_bytes::<32>());
        let dm_id = canonical_dm_id(&acct.uid, &peer_id.uid).unwrap();
        eng.store
            .upsert_friend(
                &acct.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: peer_id.uid.clone(),
                    peer_ed25519_pk: hex::encode(peer_id.ed25519_pk),
                    peer_x25519_pk: hex::encode(peer_id.x25519_pk),
                    safety_code: peer_id.safety_code.clone(),
                    display_name: "Peer".to_string(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 1,
                    dm_epoch_keys: BTreeMap::new(),
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                },
            )
            .unwrap();
        eng.store
            .insert_message(&StoredMessage {
                msg_id: "msg_v3_keep_1".to_string(),
                dedupe_key: "dk_v3_keep_1".to_string(),
                entity_id: dm_id.clone(),
                from_uid: acct.uid.clone(),
                from_peer: acct.peer_id(),
                from_machine: "windows".to_string(),
                origin_kind: "human_owner".to_string(),
                is_self: true,
                op: "dm_msg".to_string(),
                body: "history preserved across online leave".to_string(),
                in_reply_to: None,
                reply_preview_json: None,
                sticker_json: None,
                attachments_json: None,
                meta_json: "{}".to_string(),
                plain_sha256: "b".repeat(64),
                key_epoch: 1,
                social_receipt: "sent".to_string(),
                recalled: false,
                created_at_ms: now,
                local_seq: 0,
                updated_at_ms: now,
            })
            .unwrap();

        // 3. Deliver bare 0x62 DomainTopology -> verified, persisted, advances min_seen_epoch & emits domain_topology_updated
        let topo_ep2 = array_pass::sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "V3 Cloud Cluster",
                "epoch": 2,
                "updated_at_ms": now,
                "expires_at_ms": now + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": [{
                    "node_id": "node-v3-1",
                    "endpoints": [{"host": "198.51.100.30", "port": 443, "servername": "catrelay-v1.internal", "high_bandwidth": true}],
                    "cert_sha256": "ab".repeat(32),
                    "node_ed25519_pk": hex::encode(node_pk),
                    "prev_node_ed25519_pk": null,
                    "state": "ACTIVE",
                    "priority": 100
                }]
            }),
        )
        .unwrap();
        eng.handle_wire_event(WireEvent::DomainTopologyUpdated {
            node_id: "node-v3-1".to_string(),
            raw_json: topo_ep2.to_string(),
        })
        .await;
        assert_eq!(eng.array_store.get_min_seen_epoch(&domain_id).unwrap(), 2);
        assert!(captured_events
            .lock()
            .unwrap()
            .iter()
            .any(|(t, d)| t == "domain_topology_updated" && d["epoch"] == 2));

        // 4. Deliver 0x63 tenant_grant_updated -> verified against topology node_pk & persisted
        let grant_val = array_pass::sign_tenant_grant_cert_value(
            &node_seed,
            &json!({
                "grant_id": "tg_aabbccddeeff001122334455",
                "domain_id": domain_id,
                "domain_root_pk": hex::encode(root_pk),
                "uid": acct.uid,
                "pass_id": "ap_0102030405060708090a0b0c0d0e0f10",
                "scope": "full_tenant",
                "allow_remote_relay": false,
                "quota_bytes": 268435456,
                "rejoin_epoch": 0,
                "issued_at_ms": now - 1_000,
                "exp_ms": now + 86_400_000,
                "issuer_node_id": "node-v3-1"
            }),
        )
        .unwrap();
        eng.handle_wire_event(WireEvent::DomainEvent {
            node_id: "node-v3-1".to_string(),
            event: tenant_admin::DOMAIN_EVENT_TENANT_GRANT_UPDATED.to_string(),
            domain_id: domain_id.clone(),
            payload: json!({ "tenant_grant_cert": grant_val }),
            created_at_ms: now,
        })
        .await;
        assert!(eng.array_store.load_tenant_grant_cert().unwrap().is_some());
        assert!(eng.array_store.load_array_state().unwrap().joined);

        // 5. account_sync_v2 sync_domain_operator_cert: reject wrong delegatee_pk & bit6, accept valid self cert
        let wrong_dev_pk = hex::encode(ed25519_pk_from_seed(&[0x99u8; 32]));
        let wrong_op = array_pass::sign_delegation_cert(
            &root_seed,
            Some("dlg_9999999999999999"),
            &wrong_dev_pk,
            "domain_operator",
            "Other Device",
            &["*".to_string()],
            &["issue_pass"],
            now_sec - 60,
            now_sec + 86_400,
        )
        .unwrap();
        let sync_wrong = json!({
            "v": 2,
            "op": "sync_domain_operator_cert",
            "delegation_cert": wrong_op,
        });
        eng.apply_account_sync_payload(&acct, &sync_wrong, Some(&sync_wrong.to_string()), false)
            .await
            .unwrap();
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_none());

        // Reject domain_operator cert attempting to smuggle bit6 (`manage_delegations`)
        let bit6_op_json = json!({
            "v": 2,
            "op": "sync_domain_operator_cert",
            "delegation_cert": {
                "v": 1,
                "delegation_id": "dlg_6666666666666666",
                "domain_id": domain_id,
                "delegator_root_pk": hex::encode(root_pk),
                "delegatee_pk": acct.device_ed25519_pk,
                "kind": "domain_operator",
                "label": "Bit6 Escalation",
                "scope_nodes": ["*"],
                "perm_mask": 0x0041,
                "permissions": ["issue_pass", "manage_delegations"],
                "issued_at_sec": now_sec - 60,
                "exp_sec": now_sec + 86_400,
                "root_sig_hex": "aa".repeat(64)
            }
        });
        eng.apply_account_sync_payload(&acct, &bit6_op_json, Some(&bit6_op_json.to_string()), false)
            .await
            .unwrap();
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_none());

        let valid_op = array_pass::sign_delegation_cert(
            &root_seed,
            Some("dlg_1020304050607080"),
            &acct.device_ed25519_pk,
            "domain_operator",
            "Self Desktop Op",
            &["*".to_string()],
            &["issue_pass", "kick_tenant"],
            now_sec - 60,
            now_sec + 86_400,
        )
        .unwrap();
        let sync_valid = json!({
            "v": 2,
            "op": "sync_domain_operator_cert",
            "delegation_cert": valid_op,
        });
        eng.apply_account_sync_payload(&acct, &sync_valid, Some(&sync_valid.to_string()), false)
            .await
            .unwrap();
        let loaded_op = eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .expect("valid operator cert persisted");
        assert_eq!(loaded_op.cert.delegation_id, "dlg_1020304050607080");

        // account_sync_v2 revoke_domain_operator_cert revokes & physically deletes matching cert, then re-sync for leave test
        let revoke_sync = json!({
            "v": 2,
            "op": "revoke_domain_operator_cert",
            "domain_id": domain_id,
            "delegation_id": "dlg_1020304050607080",
        });
        eng.apply_account_sync_payload(&acct, &revoke_sync, Some(&revoke_sync.to_string()), false)
            .await
            .unwrap();
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_none());
        assert!(captured_events
            .lock()
            .unwrap()
            .iter()
            .any(|(t, d)| t == "delegation_revoked" && d["delegation_id"] == "dlg_1020304050607080"));
        eng.apply_account_sync_payload(&acct, &sync_valid, Some(&sync_valid.to_string()), false)
            .await
            .unwrap();
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_some());

        // 5b. AuthOkV2.domain_context ingestion clears pending_pass_uri and updates quota_usage
        {
            let mut st = eng.array_store.load_array_state().unwrap();
            st.pending_pass_uri = Some(concat!("catlink://", "a1#placeholder_pending").to_string());
            eng.array_store.save_array_state(&st).unwrap();
        }
        let dummy_auth_ok = AuthOkV2 {
            ok: true,
            protocol: wire::PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "tenant_ed25519_v3".to_string(),
            node_id: "node-v3-1".to_string(),
            node_state: "ACTIVE".to_string(),
            epoch: 2,
            server_time_ms: now,
            public_topology: None,
            social_context: wire::SocialContextSummary {
                uid: acct.uid.clone(),
                device_id: acct.device_id.clone(),
                role: "friend".to_string(),
                account_cert: AccountAdmissionCert {
                    v: 2,
                    uid: acct.uid.clone(),
                    account_ed25519_pk: acct.ed25519_pk.clone(),
                    account_x25519_pk: acct.x25519_pk.clone(),
                    role: "friend".to_string(),
                    issued_at_ms: now,
                    issuer_sig_hex: "aa".repeat(64),
                },
                authorized_entities: vec![format!("u:{}", acct.uid)],
                authorized_rooms: Vec::new(),
                quota_policy: wire::UserQuotaPolicy::default(),
                quota_usage: wire::QuotaUsageRecord::default(),
            },
            limits: None,
            domain_context: Some(json!({
                "domain_topology": topo_ep2,
                "tenant_grant_cert": grant_val,
                "admin_role": "domain_operator",
                "admin_permissions": ["issue_pass", "kick_tenant"],
                "quota_usage": {
                    "msg_bytes": 1234,
                    "bundle_bytes": 5678,
                    "total_bytes": 6912,
                    "quota_bytes": 268435456
                }
            })),
        };
        eng.on_node_connected("node-v3-1", dummy_auth_ok, "").await;
        let st_after_auth = eng.array_store.load_array_state().unwrap();
        assert!(st_after_auth.pending_pass_uri.is_none());
        assert_eq!(st_after_auth.msg_bytes, 1234);
        assert_eq!(st_after_auth.bundle_bytes, 5678);
        assert_eq!(st_after_auth.used_bytes, 6912);

        // 6. Empty target_uid & empty delegation_id 0x63 events MUST NOT wipe credentials
        eng.handle_wire_event(WireEvent::DomainEvent {
            node_id: "node-v3-1".to_string(),
            event: tenant_admin::DOMAIN_EVENT_TENANT_KICKED.to_string(),
            domain_id: domain_id.clone(),
            payload: json!({ "target_uid": "" }),
            created_at_ms: now,
        })
        .await;
        assert!(eng.array_store.load_array_state().unwrap().joined);

        eng.handle_wire_event(WireEvent::DomainEvent {
            node_id: "node-v3-1".to_string(),
            event: tenant_admin::DOMAIN_EVENT_DELEGATION_REVOKED.to_string(),
            domain_id: domain_id.clone(),
            payload: json!({ "delegation_id": "" }),
            created_at_ms: now,
        })
        .await;
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_some());

        // Expired operator kick_notice MUST NOT wipe credentials
        let exp_op_seed = [0x42u8; 32];
        let exp_op_pk = hex::encode(ed25519_pk_from_seed(&exp_op_seed));
        let exp_op_cert = array_pass::sign_delegation_cert(
            &root_seed,
            Some("dlg_eeeeeeeeeeeeeeee"),
            &exp_op_pk,
            "domain_operator",
            "Expired Op",
            &["*".to_string()],
            &["kick_tenant"],
            now_sec - 7200,
            now_sec - 3600,
        )
        .unwrap();
        let forged_exp_kick = array_pass::sign_tenant_kick_notice_value(
            &exp_op_seed,
            &json!({
                "domain_id": domain_id,
                "target_uid": acct.uid,
                "rejoin_epoch": 1,
                "kicked_at_ms": now,
                "purge_cloud_data": true,
                "delegation_cert": exp_op_cert,
            }),
        )
        .unwrap();
        eng.handle_wire_event(WireEvent::DomainEvent {
            node_id: "node-v3-1".to_string(),
            event: tenant_admin::DOMAIN_EVENT_TENANT_KICKED.to_string(),
            domain_id: domain_id.clone(),
            payload: json!({ "target_uid": acct.uid, "kick_notice": forged_exp_kick }),
            created_at_ms: now,
        })
        .await;
        assert!(
            eng.array_store.load_array_state().unwrap().joined,
            "kick_notice with expired operator delegation must be rejected"
        );

        // 7. Online POST /api/v1/array/leave sends device-signed 0x60 leave_tenant, parses purged_bytes,
        //    disconnects domain pool, clears credentials, and preserves history + min_seen_epoch!
        let id = acct.identity();
        let auth_mock = SocialAuthParams {
            uid: acct.uid.clone(),
            device_id: acct.device_id.clone(),
            device_ed25519_seed: acct.device_ed25519_seed,
            account_ed25519_seed: id.ed25519_seed,
            device_cert: acct.device_cert.clone(),
            account_cert: None,
            admission_card_b64: None,
            device_enroll_token: None,
            recovery_enroll: false,
            subscribed_entities: vec![format!("u:{}", acct.uid)],
            array_domain_id: Some(domain_id.clone()),
            array_access_pass_a1: None,
            array_tenant_grant_cert: Some(grant_val.clone()),
            array_operator_delegation_cert: Some(serde_json::to_value(&valid_op).unwrap()),
        };
        let (ev_tx, _ev_rx) = mpsc::channel(16);
        let (mock_pool, mut out_rx) =
            SocialWirePool::start_mock_for_test(auth_mock, "node-v3-1", ev_tx);
        *eng.wire_pool.lock().unwrap() = Some(Arc::clone(&mock_pool));

        let pool_srv = Arc::clone(&mock_pool);
        let domain_id_srv = domain_id.clone();
        let dev_pk_srv = acct.device_ed25519_pk.clone();
        let leave_srv = tokio::spawn(async move {
            let raw_frame = out_rx.recv().await.expect("expected 0x60 leave_tenant frame");
            let mut cur = Cursor::new(raw_frame);
            let (ft, pl) = wire::read_frame_with_limit(&mut cur, 65536).await.unwrap().unwrap();
            assert_eq!(ft, wire::FRAME_DOMAIN_CONTROL);
            let req: wire::DomainControlWireReq = serde_json::from_slice(&pl).unwrap();
            assert_eq!(req.action, "leave_tenant");
            let verified = array_pass::verify_domain_control_value(
                &domain_id_srv,
                "node-v3-1",
                "leave_tenant",
                &req.params,
                None,
                None,
                None,
                Some(now_ms()),
            )
            .expect("leave_tenant must carry valid CAT-DOMAIN-CTL-V3 device signature");
            assert_eq!(verified.signer_pk, dev_pk_srv);

            let res = wire::DomainControlWireRes {
                req_id: req.req_id,
                action: req.action,
                ok: true,
                data: Some(json!({
                    "uid": "u_done",
                    "status": "left",
                    "purged_bytes": 65536,
                    "cleared_msgs": 7,
                    "cleared_bundles": 2
                })),
                error_code: None,
                error_message: None,
            };
            pool_srv
                .inject_mock_inbound_frame(
                    "node-v3-1",
                    wire::FRAME_DOMAIN_RESULT,
                    serde_json::to_vec(&res).unwrap(),
                )
                .await;
        });

        let leave_proxy_raw = format_social_local_http_proxy_response(
            &eng,
            "POST",
            "/api/v1/array/leave",
            Some(r#"{"confirm":true,"purge_cloud_data":true}"#),
        )
        .await;
        let _ = leave_srv.await;
        let leave_proxy: Value = serde_json::from_str(&leave_proxy_raw).unwrap();
        assert_eq!(leave_proxy["http_status"], 200);
        assert_eq!(leave_proxy["body"]["data"]["purged_bytes"], 65536);
        assert_eq!(leave_proxy["body"]["data"]["cleared_msgs"], 7);
        assert_eq!(leave_proxy["body"]["data"]["cleared_bundles"], 2);
        assert_eq!(leave_proxy["body"]["data"]["cloud_notified"], true);
        assert_eq!(leave_proxy["body"]["data"]["local_history_preserved"], true);

        // Domain connection closed, all array credentials erased, local history & min_seen_epoch preserved!
        assert!(eng.connected_relays().is_empty());
        assert!(!eng.array_store.load_array_state().unwrap().joined);
        assert!(eng.array_store.load_tenant_grant_cert().unwrap().is_none());
        assert!(eng
            .array_store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .is_none());
        assert_eq!(eng.array_store.get_min_seen_epoch(&domain_id).unwrap(), 2);
        let msgs_after = eng.store.fetch_messages(&dm_id, 10, None).unwrap();
        assert_eq!(msgs_after.len(), 1);
        assert_eq!(msgs_after[0].msg_id, "msg_v3_keep_1");

        eng.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }
}
