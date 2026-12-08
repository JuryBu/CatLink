use base64::Engine as _;
use image::codecs::png::{CompressionType, FilterType, PngDecoder, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, Limits, RgbaImage};
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use sha2::{Digest, Sha256};
use std::io::Cursor;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Notify, watch};
use tokio_rustls::TlsConnector;

use super::launcher::validate_gateway_base_url;

#[cfg_attr(not(windows), allow(dead_code))]
pub const ORIGIN_DESKTOP_ID: &str = "catlink_desktop";
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_CLIPBOARD_TEXT_BYTES: usize = 256 * 1024;
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 8 * 1024 * 1024;
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_RAW_DIB_BYTES: usize = 64 * 1024 * 1024 + 64 * 1024;

#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_DIB_WIDTH: u32 = 16_384;
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_DIB_HEIGHT: u32 = 16_384;
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_DIB_PIXELS: u64 = 16_000_000; // 16 MP -> 64_000_000 B RGBA <= MAX_RAW_DIB_BYTES

#[cfg_attr(not(windows), allow(dead_code))]
const MAX_PNG_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_JSON_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const HTTP_USER_AGENT: &str = concat!("CatLink-Desktop/", env!("CARGO_PKG_VERSION"));

#[cfg_attr(not(windows), allow(dead_code))]
const LOCAL_POLL_INTERVAL: Duration = Duration::from_millis(400);
#[cfg_attr(not(windows), allow(dead_code))]
const REMOTE_POLL_INTERVAL: Duration = Duration::from_millis(6_000);
#[cfg_attr(not(windows), allow(dead_code))]
const CLIPBOARD_META_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg_attr(not(windows), allow(dead_code))]
const CLIPBOARD_IMAGE_TIMEOUT: Duration = Duration::from_secs(12);
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_LOCAL_BUSY_RETRIES: u8 = 6;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_LOCAL_PUSH_RETRIES: u8 = 2;
#[cfg_attr(not(windows), allow(dead_code))]
const LOCAL_PUSH_RETRY_BACKOFF_MS: [u64; 2] = [800, 1_600];

#[cfg_attr(not(windows), allow(dead_code))]
const BI_RGB: u32 = 0;
#[cfg_attr(not(windows), allow(dead_code))]
const BI_BITFIELDS: u32 = 3;
#[cfg_attr(not(windows), allow(dead_code))]
const BI_ALPHABITFIELDS: u32 = 6;
#[cfg_attr(not(windows), allow(dead_code))]
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

static TLS_CLIENT_CONFIG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();

#[derive(Debug, Clone)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct ClipboardSyncConfig {
    pub gateway_base_url: String,
    pub gateway_token: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum RemoteClipboardKind {
    Empty,
    Text,
    Image,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct RemoteClipboardMeta {
    pub origin_device_id: Option<String>,
    pub seq: u64,
    pub kind: RemoteClipboardKind,
    pub sha256: Option<String>,
    pub bytes: Option<u64>,
    #[allow(dead_code)]
    pub mime: Option<String>,
    pub text: Option<String>,
    #[allow(dead_code)]
    pub image_url: Option<String>,
    pub image_b64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HttpResponse {
    pub status: u16,
    #[allow(dead_code)]
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedGatewayEndpoint {
    is_https: bool,
    connect_host: String,
    port: u16,
    host_header: String,
    request_target: String,
}

fn sanitize_bearer_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b > 0x20 && b < 0x7f && b != b'"' && b != b'\\')
    {
        Some(trimmed)
    } else {
        None
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn percent_encode_query_value(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn parse_gateway_endpoint(
    base_url: &str,
    path_and_query: &str,
) -> Result<ParsedGatewayEndpoint, String> {
    let clean_base = validate_gateway_base_url(base_url)?;
    if path_and_query.is_empty()
        || !path_and_query.starts_with('/')
        || path_and_query
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("网关请求路径无效".to_string());
    }

    let (is_https, after_scheme) = if let Some(rest) = clean_base.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = clean_base.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err("网关地址协议不受支持".to_string());
    };

    let (authority, base_path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], after_scheme[idx..].trim_end_matches('/')),
        None => (after_scheme, ""),
    };

    let default_port = if is_https { 443 } else { 80 };
    let (connect_host, port, is_ipv6) = if authority.starts_with('[') {
        let close_idx = authority
            .find(']')
            .ok_or_else(|| "网关地址 IPv6 格式无效".to_string())?;
        let inner = &authority[1..close_idx];
        let rest = &authority[close_idx + 1..];
        let port = if let Some(p_str) = rest.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| "网关地址端口无效".to_string())?
        } else {
            default_port
        };
        (inner.to_string(), port, true)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p_str)) => {
                let port = p_str
                    .parse::<u16>()
                    .map_err(|_| "网关地址端口无效".to_string())?;
                (h.to_string(), port, false)
            }
            None => (authority.to_string(), default_port, false),
        }
    };

    let host_header = match (is_ipv6, port == default_port) {
        (true, true) => format!("[{connect_host}]"),
        (true, false) => format!("[{connect_host}]:{port}"),
        (false, true) => connect_host.clone(),
        (false, false) => format!("{connect_host}:{port}"),
    };

    let request_target = format!("{base_path}{path_and_query}");

    Ok(ParsedGatewayEndpoint {
        is_https,
        connect_host,
        port,
        host_header,
        request_target,
    })
}

#[cfg_attr(windows, allow(dead_code))]
pub fn parse_pem_certificates(pem_text: &str) -> Vec<Vec<u8>> {
    const BEGIN_MARKER: &str = "-----BEGIN CERTIFICATE-----";
    const END_MARKER: &str = "-----END CERTIFICATE-----";

    let mut certs = Vec::new();
    let mut in_cert = false;
    let mut b64_buf = String::new();

    for raw_line in pem_text.lines() {
        let line = raw_line.trim();
        if line == BEGIN_MARKER {
            in_cert = true;
            b64_buf.clear();
            continue;
        }
        if line == END_MARKER {
            if in_cert && !b64_buf.is_empty() {
                if let Ok(der) = base64::engine::general_purpose::STANDARD.decode(&b64_buf) {
                    if !der.is_empty() {
                        certs.push(der);
                    }
                }
            }
            in_cert = false;
            b64_buf.clear();
            continue;
        }
        if in_cert && !line.is_empty() {
            for ch in line.chars() {
                if !ch.is_ascii_whitespace() {
                    b64_buf.push(ch);
                }
            }
        }
    }

    certs
}

#[cfg(windows)]
fn load_system_root_certs_der() -> Vec<Vec<u8>> {
    use std::ffi::c_void;

    const X509_ASN_ENCODING: u32 = 0x0000_0001;
    const MAX_ROOT_CERTS: usize = 2048;
    const MAX_SINGLE_CERT_BYTES: usize = 256 * 1024;

    #[repr(C)]
    struct CertContext {
        dw_cert_encoding_type: u32,
        pb_cert_encoded: *const u8,
        cb_cert_encoded: u32,
        _p_cert_info: *const c_void,
        _h_cert_store: *mut c_void,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CertOpenSystemStoreW(h_prov: usize, sz_subsystem_protocol: *const u16) -> *mut c_void;
        fn CertEnumCertificatesInStore(
            h_cert_store: *mut c_void,
            p_prev_cert_context: *const CertContext,
        ) -> *const CertContext;
        fn CertFreeCertificateContext(p_cert_context: *const CertContext) -> i32;
        fn CertCloseStore(h_cert_store: *mut c_void, dw_flags: u32) -> i32;
    }

    struct CertStoreGuard(*mut c_void);
    impl Drop for CertStoreGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = CertCloseStore(self.0, 0);
                }
            }
        }
    }

    const ROOT_STORE_W: [u16; 5] = [b'R' as u16, b'O' as u16, b'O' as u16, b'T' as u16, 0];
    let store = unsafe { CertOpenSystemStoreW(0, ROOT_STORE_W.as_ptr()) };
    if store.is_null() {
        return Vec::new();
    }
    let _guard = CertStoreGuard(store);

    let mut certs = Vec::new();
    let mut prev: *const CertContext = std::ptr::null();
    loop {
        let ctx = unsafe { CertEnumCertificatesInStore(store, prev) };
        if ctx.is_null() {
            break;
        }
        prev = ctx;
        unsafe {
            let entry = &*ctx;
            let len = entry.cb_cert_encoded as usize;
            if (entry.dw_cert_encoding_type & X509_ASN_ENCODING) != 0
                && !entry.pb_cert_encoded.is_null()
                && len > 0
                && len <= MAX_SINGLE_CERT_BYTES
            {
                let der = std::slice::from_raw_parts(entry.pb_cert_encoded, len).to_vec();
                certs.push(der);
            }
        }
        if certs.len() >= MAX_ROOT_CERTS {
            unsafe {
                let _ = CertFreeCertificateContext(ctx);
            }
            break;
        }
    }

    certs
}

#[cfg(not(windows))]
fn load_system_root_certs_der() -> Vec<Vec<u8>> {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(env_path) = std::env::var("SSL_CERT_FILE") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            candidates.push(trimmed.to_string());
        }
    }
    candidates.extend(
        [
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
            "/etc/ssl/ca-bundle.pem",
            "/etc/pki/tls/cacert.pem",
            "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
            "/etc/ssl/cert.pem",
        ]
        .into_iter()
        .map(ToString::to_string),
    );

    for path in candidates {
        if let Ok(pem_text) = std::fs::read_to_string(&path) {
            let parsed = parse_pem_certificates(&pem_text);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }
    Vec::new()
}

fn get_tls_client_config() -> Result<Arc<ClientConfig>, String> {
    TLS_CLIENT_CONFIG
        .get_or_init(|| {
            let der_certs = load_system_root_certs_der();
            let mut root_store = RootCertStore::empty();
            let (valid, _) = root_store.add_parsable_certificates(
                der_certs.into_iter().map(CertificateDer::from),
            );
            if valid == 0 {
                return Err("未能从操作系统证书库加载可用根证书".to_string());
            }

            #[allow(deprecated)]
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .map_err(|e| format!("初始化 HTTPS TLS 配置失败：{e}"))?
                .with_root_certificates(root_store)
                .with_no_client_auth();
            Ok(Arc::new(config))
        })
        .clone()
}

fn build_http_request_head(
    method: &str,
    endpoint: &ParsedGatewayEndpoint,
    bearer_token: &str,
    content_type: Option<&str>,
    accept: &str,
    body_len: usize,
) -> Vec<u8> {
    let mut head = String::with_capacity(256);
    head.push_str(method);
    head.push(' ');
    head.push_str(&endpoint.request_target);
    head.push_str(" HTTP/1.1\r\nHost: ");
    head.push_str(&endpoint.host_header);
    head.push_str("\r\nUser-Agent: ");
    head.push_str(HTTP_USER_AGENT);
    head.push_str("\r\nAccept: ");
    head.push_str(accept);
    head.push_str("\r\nConnection: close\r\n");

    if let Some(tok) = sanitize_bearer_token(bearer_token) {
        head.push_str("Authorization: Bearer ");
        head.push_str(tok);
        head.push_str("\r\n");
    }

    if let Some(ct) = content_type {
        head.push_str("Content-Type: ");
        head.push_str(ct);
        head.push_str("\r\n");
    }

    if body_len > 0 || matches!(method, "POST" | "PUT" | "PATCH") {
        head.push_str("Content-Length: ");
        head.push_str(&body_len.to_string());
        head.push_str("\r\n");
    }

    head.push_str("\r\n");
    head.into_bytes()
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

async fn read_line_crlf<R: AsyncRead + Unpin>(
    reader: &mut R,
    pending: &mut Vec<u8>,
    max_line_bytes: usize,
) -> Result<Vec<u8>, String> {
    loop {
        if let Some(pos) = find_crlf(pending) {
            let line = pending[..pos].to_vec();
            pending.drain(..pos + 2);
            return Ok(line);
        }
        if pending.len() > max_line_bytes {
            return Err("HTTP chunked 行长度超出限制".to_string());
        }
        let mut tmp = [0u8; 4096];
        let n = reader
            .read(&mut tmp)
            .await
            .map_err(|e| format!("读取 HTTP 响应失败：{e}"))?;
        if n == 0 {
            return Err("HTTP chunked 响应提前结束".to_string());
        }
        pending.extend_from_slice(&tmp[..n]);
    }
}

async fn read_exact_buffered<R: AsyncRead + Unpin>(
    reader: &mut R,
    pending: &mut Vec<u8>,
    exact_len: usize,
    out: &mut Vec<u8>,
) -> Result<(), String> {
    if exact_len == 0 {
        return Ok(());
    }
    let from_pending = pending.len().min(exact_len);
    if from_pending > 0 {
        out.extend_from_slice(&pending[..from_pending]);
        pending.drain(..from_pending);
    }
    let remaining = exact_len - from_pending;
    if remaining == 0 {
        return Ok(());
    }
    let start = out.len();
    out.resize(start + remaining, 0);
    reader
        .read_exact(&mut out[start..])
        .await
        .map_err(|e| format!("读取 HTTP 响应体失败：{e}"))?;
    Ok(())
}

async fn read_chunked_body<R: AsyncRead + Unpin>(
    reader: &mut R,
    pending: &mut Vec<u8>,
    max_body_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    loop {
        let size_line = read_line_crlf(reader, pending, 4096).await?;
        let size_str = std::str::from_utf8(&size_line)
            .map_err(|_| "HTTP chunked 大小行非有效 ASCII".to_string())?;
        let size_token = size_str
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_size = usize::from_str_radix(size_token, 16)
            .map_err(|_| format!("HTTP chunked 块大小无效：{size_token:?}"))?;

        if chunk_size == 0 {
            // Drain optional trailer headers until empty line
            let mut trailer_lines = 0usize;
            loop {
                let trailer = read_line_crlf(reader, pending, 4096).await?;
                if trailer.is_empty() {
                    break;
                }
                trailer_lines += 1;
                if trailer_lines > 64 {
                    return Err("HTTP chunked trailer 数量过多".to_string());
                }
            }
            return Ok(body);
        }

        let next_total = body
            .len()
            .checked_add(chunk_size)
            .ok_or_else(|| "HTTP chunked 响应体大小溢出".to_string())?;
        if next_total > max_body_bytes {
            return Err(format!(
                "HTTP chunked 响应体超出上限（{next_total} > {max_body_bytes}）"
            ));
        }

        read_exact_buffered(reader, pending, chunk_size, &mut body).await?;

        let mut crlf = Vec::with_capacity(2);
        read_exact_buffered(reader, pending, 2, &mut crlf).await?;
        if crlf != b"\r\n" {
            return Err("HTTP chunked 块末尾缺少 CRLF".to_string());
        }
    }
}

pub(crate) async fn read_http_response<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_body_bytes: usize,
) -> Result<HttpResponse, String> {
    let mut header_buf = Vec::with_capacity(2048);
    let header_end = loop {
        if let Some(end) = find_header_end(&header_buf) {
            break end;
        }
        if header_buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Err("HTTP 响应头超出长度上限".to_string());
        }
        let mut tmp = [0u8; 4096];
        let n = reader
            .read(&mut tmp)
            .await
            .map_err(|e| format!("读取 HTTP 响应头失败：{e}"))?;
        if n == 0 {
            return Err("读取 HTTP 响应头前连接已关闭".to_string());
        }
        header_buf.extend_from_slice(&tmp[..n]);
    };

    let head_bytes = &header_buf[..header_end - 4];
    let mut pending = header_buf[header_end..].to_vec();

    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| "HTTP 响应头不是有效的 UTF-8/ASCII 文本".to_string())?;
    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "HTTP 响应缺少状态行".to_string())?;
    let mut status_parts = status_line.split_whitespace();
    let http_proto = status_parts.next().unwrap_or("");
    if !http_proto.starts_with("HTTP/1.") {
        return Err(format!("不支持的 HTTP 协议版本：{http_proto:?}"));
    }
    let status = status_parts
        .next()
        .ok_or_else(|| "HTTP 状态行缺少状态码".to_string())?
        .parse::<u16>()
        .map_err(|_| "HTTP 状态码格式无效".to_string())?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut content_type: Option<String> = None;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            continue;
        };
        let key = name.trim().to_ascii_lowercase();
        let val = val.trim();
        match key.as_str() {
            "content-length" => {
                let parsed = val
                    .parse::<usize>()
                    .map_err(|_| format!("HTTP Content-Length 无效：{val:?}"))?;
                content_length = Some(parsed);
            }
            "transfer-encoding" => {
                if val.to_ascii_lowercase().contains("chunked") {
                    is_chunked = true;
                }
            }
            "content-type" => {
                content_type = Some(val.to_string());
            }
            _ => {}
        }
    }

    if status == 204 || status == 304 || (100..200).contains(&status) {
        return Ok(HttpResponse {
            status,
            content_type,
            body: Vec::new(),
        });
    }

    let body = if is_chunked {
        read_chunked_body(reader, &mut pending, max_body_bytes).await?
    } else if let Some(expected_len) = content_length {
        if expected_len > max_body_bytes {
            return Err(format!(
                "HTTP 响应体长度超出上限（{expected_len} > {max_body_bytes}）"
            ));
        }
        let mut out = Vec::with_capacity(expected_len.min(64 * 1024));
        read_exact_buffered(reader, &mut pending, expected_len, &mut out).await?;
        out
    } else {
        if pending.len() > max_body_bytes {
            return Err("HTTP 响应体超出长度上限".to_string());
        }
        let mut out = pending;
        let mut tmp = [0u8; 8192];
        loop {
            match reader.read(&mut tmp).await {
                Ok(0) => break,
                Ok(n) => {
                    if out.len().saturating_add(n) > max_body_bytes {
                        return Err("HTTP 响应体超出长度上限".to_string());
                    }
                    out.extend_from_slice(&tmp[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                    // Some HTTPS servers close TCP without TLS close_notify after sending body
                    break;
                }
                Err(e) => return Err(format!("读取 HTTP 响应体失败：{e}")),
            }
        }
        out
    };

    Ok(HttpResponse {
        status,
        content_type,
        body,
    })
}

async fn send_http_request_on_stream<S>(
    stream: &mut S,
    request_head: &[u8],
    body: &[u8],
    max_response_bytes: usize,
) -> Result<HttpResponse, String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if body.is_empty() {
        stream
            .write_all(request_head)
            .await
            .map_err(|e| format!("写入 HTTP 请求头失败：{e}"))?;
    } else if body.len() <= 64 * 1024 {
        let mut combined = Vec::with_capacity(request_head.len() + body.len());
        combined.extend_from_slice(request_head);
        combined.extend_from_slice(body);
        stream
            .write_all(&combined)
            .await
            .map_err(|e| format!("写入 HTTP 请求失败：{e}"))?;
    } else {
        stream
            .write_all(request_head)
            .await
            .map_err(|e| format!("写入 HTTP 请求头失败：{e}"))?;
        stream
            .write_all(body)
            .await
            .map_err(|e| format!("写入 HTTP 请求体失败：{e}"))?;
    }
    stream
        .flush()
        .await
        .map_err(|e| format!("刷新 HTTP 请求失败：{e}"))?;

    read_http_response(stream, max_response_bytes).await
}

pub(crate) async fn gateway_http_request(
    method: &str,
    base_url: &str,
    path_and_query: &str,
    bearer_token: &str,
    content_type: Option<&str>,
    accept: &str,
    body: &[u8],
    timeout: Duration,
    max_response_bytes: usize,
) -> Result<HttpResponse, String> {
    let endpoint = parse_gateway_endpoint(base_url, path_and_query)?;
    let request_head = build_http_request_head(
        method,
        &endpoint,
        bearer_token,
        content_type,
        accept,
        body.len(),
    );

    let fut = async {
        let mut tcp = TcpStream::connect((endpoint.connect_host.as_str(), endpoint.port))
            .await
            .map_err(|e| {
                format!(
                    "连接网关 {}:{} 失败：{e}",
                    endpoint.connect_host, endpoint.port
                )
            })?;
        let _ = tcp.set_nodelay(true);

        if endpoint.is_https {
            let tls_cfg = get_tls_client_config()?;
            let server_name = ServerName::try_from(endpoint.connect_host.clone())
                .map_err(|_| format!("构造 HTTPS SNI 失败：{}", endpoint.connect_host))?;
            let connector = TlsConnector::from(tls_cfg);
            let mut tls_stream = connector
                .connect(server_name, tcp)
                .await
                .map_err(|e| format!("HTTPS TLS 握手失败：{e}"))?;
            send_http_request_on_stream(&mut tls_stream, &request_head, body, max_response_bytes)
                .await
        } else {
            send_http_request_on_stream(&mut tcp, &request_head, body, max_response_bytes).await
        }
    };

    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| format!("网关请求超时（{}s）", timeout.as_secs()))?
}

pub(crate) async fn gateway_post_json(
    base_url: &str,
    path_and_query: &str,
    bearer_token: &str,
    payload: &serde_json::Value,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let body = serde_json::to_vec(payload)
        .map_err(|e| format!("序列化网关 JSON 请求体失败：{e}"))?;
    gateway_http_request(
        "POST",
        base_url,
        path_and_query,
        bearer_token,
        Some("application/json"),
        "application/json",
        &body,
        timeout,
        MAX_JSON_RESPONSE_BYTES,
    )
    .await
}

// ============================================================================
// Pure-Rust DIB <-> BMP <-> RGBA <-> PNG Image Conversion Engine
// ============================================================================

#[derive(Debug, Clone, Copy)]
#[cfg_attr(not(windows), allow(dead_code))]
struct ParsedDibHeader {
    width: u32,
    height: u32,
    top_down: bool,
    bit_count: u16,
    compression: u32,
    pixel_offset: usize,
    row_stride: usize,
    masks: [u32; 4],
    palette_offset: usize,
    palette_entries: usize,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_le_i32(bytes: &[u8], offset: usize) -> Option<i32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(i32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn extract_masked_channel(word: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let shifted_mask = mask >> shift;
    if shifted_mask == 0 {
        return 0;
    }
    let val = (word & mask) >> shift;
    if shifted_mask == 0xFF {
        val as u8
    } else {
        ((u64::from(val) * 255 + u64::from(shifted_mask) / 2) / u64::from(shifted_mask)).min(255)
            as u8
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_dib_header(dib: &[u8]) -> Result<ParsedDibHeader, String> {
    if dib.len() < 40 {
        return Err("DIB 数据长度不足 40 字节".to_string());
    }
    let header_size = read_le_u32(dib, 0).ok_or_else(|| "读取 biSize 失败".to_string())? as usize;
    if header_size < 40 || header_size > dib.len() {
        return Err(format!("DIB biSize 非法：{header_size}"));
    }

    let raw_w = read_le_i32(dib, 4).ok_or_else(|| "读取 biWidth 失败".to_string())?;
    let raw_h = read_le_i32(dib, 8).ok_or_else(|| "读取 biHeight 失败".to_string())?;
    let planes = read_le_u16(dib, 12).ok_or_else(|| "读取 biPlanes 失败".to_string())?;
    let bit_count = read_le_u16(dib, 14).ok_or_else(|| "读取 biBitCount 失败".to_string())?;
    let compression = read_le_u32(dib, 16).ok_or_else(|| "读取 biCompression 失败".to_string())?;
    let clr_used = read_le_u32(dib, 32).ok_or_else(|| "读取 biClrUsed 失败".to_string())?;

    if raw_w <= 0 || raw_h == 0 {
        return Err(format!("DIB 尺寸无效：{raw_w}x{raw_h}"));
    }
    if planes != 1 {
        return Err(format!("不支持的 DIB planes 值：{planes}"));
    }

    let width = raw_w as u32;
    let top_down = raw_h < 0;
    let height = raw_h.unsigned_abs();
    if width > MAX_DIB_WIDTH || height > MAX_DIB_HEIGHT {
        return Err(format!("DIB 尺寸超出安全上限：{width}x{height}"));
    }
    let total_pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or_else(|| "DIB 像素总数溢出".to_string())?;
    if total_pixels == 0 || total_pixels > MAX_DIB_PIXELS {
        return Err(format!("DIB 像素数超出安全上限：{total_pixels}"));
    }

    if !matches!(bit_count, 8 | 16 | 24 | 32) {
        return Err(format!("不支持的 DIB 色深：{bit_count} bpp"));
    }
    if !matches!(compression, BI_RGB | BI_BITFIELDS | BI_ALPHABITFIELDS) {
        return Err(format!("不支持的 DIB 压缩格式：{compression}"));
    }
    if matches!(compression, BI_BITFIELDS | BI_ALPHABITFIELDS) && !matches!(bit_count, 16 | 32) {
        return Err(format!(
            "BI_BITFIELDS 仅支持 16/32 bpp，当前为 {bit_count} bpp"
        ));
    }

    // For V1 headers (40 bytes), bitfield masks immediately follow the header.
    // For V2/V3/V4/V5 headers (>= 52 bytes), masks live inside the header at offsets 40..56.
    let extra_mask_bytes = if header_size == 40 {
        match compression {
            BI_BITFIELDS => 12usize,
            BI_ALPHABITFIELDS => 16usize,
            _ => 0usize,
        }
    } else {
        0usize
    };

    let masks = if matches!(compression, BI_BITFIELDS | BI_ALPHABITFIELDS) {
        let mask_end = if header_size == 40 {
            40 + extra_mask_bytes
        } else {
            header_size
        };
        if dib.len() < mask_end || mask_end < 52 {
            return Err("DIB 缺少完整的颜色掩码字段".to_string());
        }
        let r_mask = read_le_u32(dib, 40).ok_or_else(|| "读取红通道掩码失败".to_string())?;
        let g_mask = read_le_u32(dib, 44).ok_or_else(|| "读取绿通道掩码失败".to_string())?;
        let b_mask = read_le_u32(dib, 48).ok_or_else(|| "读取蓝通道掩码失败".to_string())?;
        let a_mask = if mask_end >= 56 {
            read_le_u32(dib, 52).unwrap_or(0)
        } else {
            0
        };
        [r_mask, g_mask, b_mask, a_mask]
    } else {
        [0, 0, 0, 0]
    };

    let palette_offset = header_size
        .checked_add(extra_mask_bytes)
        .ok_or_else(|| "DIB 调色板偏移溢出".to_string())?;
    let palette_entries = if bit_count <= 8 {
        if clr_used == 0 {
            1usize << bit_count
        } else {
            (clr_used as usize).min(256)
        }
    } else {
        (clr_used as usize).min(65_536)
    };
    let palette_bytes = palette_entries
        .checked_mul(4)
        .ok_or_else(|| "DIB 调色板大小溢出".to_string())?;
    let pixel_offset = palette_offset
        .checked_add(palette_bytes)
        .ok_or_else(|| "DIB 像素起始偏移溢出".to_string())?;

    let bits_per_row = u64::from(width)
        .checked_mul(u64::from(bit_count))
        .ok_or_else(|| "DIB 行位宽溢出".to_string())?;
    let row_stride_u64 = bits_per_row.div_ceil(32).saturating_mul(4);
    let row_stride =
        usize::try_from(row_stride_u64).map_err(|_| "DIB 行步长超出平台范围".to_string())?;
    let pixel_bytes = row_stride
        .checked_mul(height as usize)
        .ok_or_else(|| "DIB 像素缓冲大小溢出".to_string())?;
    let total_needed = pixel_offset
        .checked_add(pixel_bytes)
        .ok_or_else(|| "DIB 总长度溢出".to_string())?;
    if total_needed > dib.len() {
        return Err(format!(
            "DIB 数据截断：需要 {total_needed} 字节，实际仅 {} 字节",
            dib.len()
        ));
    }

    Ok(ParsedDibHeader {
        width,
        height,
        top_down,
        bit_count,
        compression,
        pixel_offset,
        row_stride,
        masks,
        palette_offset,
        palette_entries,
    })
}

/// Wraps raw Win32 `CF_DIB` / `CF_DIBV5` bytes with a standard 14-byte `BITMAPFILEHEADER`.
#[allow(dead_code)]
pub fn dib_bytes_to_bmp_file(dib: &[u8]) -> Result<Vec<u8>, String> {
    let hdr = parse_dib_header(dib)?;
    let file_size = u32::try_from(14usize.saturating_add(dib.len()))
        .map_err(|_| "BMP 文件尺寸超出 32 位上限".to_string())?;
    let off_bits = u32::try_from(14usize.saturating_add(hdr.pixel_offset))
        .map_err(|_| "BMP bfOffBits 超出 32 位上限".to_string())?;

    let mut bmp = Vec::with_capacity(14 + dib.len());
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&off_bits.to_le_bytes());
    bmp.extend_from_slice(dib);
    Ok(bmp)
}

/// Decodes raw Win32 `CF_DIB` / `CF_DIBV5` bytes directly into an `RgbaImage`
/// without requiring the optional `image/bmp` crate feature.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn dib_bytes_to_rgba(dib: &[u8]) -> Result<RgbaImage, String> {
    let hdr = parse_dib_header(dib)?;
    let w = hdr.width as usize;
    let h = hdr.height as usize;
    let mut rgba = vec![0u8; w * h * 4];
    let mut check_all_zero_alpha = false;
    let mut any_non_zero_alpha = false;

    for y in 0..h {
        let src_y = if hdr.top_down { y } else { h - 1 - y };
        let row_start = hdr.pixel_offset + src_y * hdr.row_stride;
        let row = &dib[row_start..row_start + hdr.row_stride];
        let dst_row = &mut rgba[y * w * 4..(y + 1) * w * 4];

        match (hdr.compression, hdr.bit_count) {
            (BI_RGB, 32) => {
                check_all_zero_alpha = true;
                for x in 0..w {
                    let s = x * 4;
                    let d = x * 4;
                    let a = row[s + 3];
                    any_non_zero_alpha |= a != 0;
                    dst_row[d] = row[s + 2];
                    dst_row[d + 1] = row[s + 1];
                    dst_row[d + 2] = row[s];
                    dst_row[d + 3] = a;
                }
            }
            (BI_RGB, 24) => {
                for x in 0..w {
                    let s = x * 3;
                    let d = x * 4;
                    dst_row[d] = row[s + 2];
                    dst_row[d + 1] = row[s + 1];
                    dst_row[d + 2] = row[s];
                    dst_row[d + 3] = 255;
                }
            }
            (BI_RGB, 16) => {
                for x in 0..w {
                    let s = x * 2;
                    let d = x * 4;
                    let px = u16::from_le_bytes([row[s], row[s + 1]]);
                    dst_row[d] = extract_masked_channel(u32::from(px), 0x7C00);
                    dst_row[d + 1] = extract_masked_channel(u32::from(px), 0x03E0);
                    dst_row[d + 2] = extract_masked_channel(u32::from(px), 0x001F);
                    dst_row[d + 3] = 255;
                }
            }
            (BI_RGB, 8) => {
                for x in 0..w {
                    let d = x * 4;
                    let idx = row[x] as usize;
                    if idx < hdr.palette_entries {
                        let p = hdr.palette_offset + idx * 4;
                        dst_row[d] = dib[p + 2];
                        dst_row[d + 1] = dib[p + 1];
                        dst_row[d + 2] = dib[p];
                        dst_row[d + 3] = 255;
                    } else {
                        dst_row[d..d + 4].copy_from_slice(&[0, 0, 0, 255]);
                    }
                }
            }
            (BI_BITFIELDS | BI_ALPHABITFIELDS, 32) => {
                let [r_mask, g_mask, b_mask, a_mask] = hdr.masks;
                let has_alpha_mask = a_mask != 0;
                if has_alpha_mask {
                    check_all_zero_alpha = true;
                }
                for x in 0..w {
                    let s = x * 4;
                    let d = x * 4;
                    let word = u32::from_le_bytes([row[s], row[s + 1], row[s + 2], row[s + 3]]);
                    dst_row[d] = extract_masked_channel(word, r_mask);
                    dst_row[d + 1] = extract_masked_channel(word, g_mask);
                    dst_row[d + 2] = extract_masked_channel(word, b_mask);
                    if has_alpha_mask {
                        let a = extract_masked_channel(word, a_mask);
                        any_non_zero_alpha |= a != 0;
                        dst_row[d + 3] = a;
                    } else {
                        dst_row[d + 3] = 255;
                    }
                }
            }
            (BI_BITFIELDS | BI_ALPHABITFIELDS, 16) => {
                let [r_mask, g_mask, b_mask, a_mask] = hdr.masks;
                let has_alpha_mask = a_mask != 0;
                if has_alpha_mask {
                    check_all_zero_alpha = true;
                }
                for x in 0..w {
                    let s = x * 2;
                    let d = x * 4;
                    let word = u32::from(u16::from_le_bytes([row[s], row[s + 1]]));
                    dst_row[d] = extract_masked_channel(word, r_mask);
                    dst_row[d + 1] = extract_masked_channel(word, g_mask);
                    dst_row[d + 2] = extract_masked_channel(word, b_mask);
                    if has_alpha_mask {
                        let a = extract_masked_channel(word, a_mask);
                        any_non_zero_alpha |= a != 0;
                        dst_row[d + 3] = a;
                    } else {
                        dst_row[d + 3] = 255;
                    }
                }
            }
            _ => {
                return Err(format!(
                    "不支持的 DIB 组合：compression={} bit_count={}",
                    hdr.compression, hdr.bit_count
                ));
            }
        }
    }

    // Windows GDI screenshots often supply 32bpp BGRX with every alpha byte set to 0.
    // Promote all-zero alpha frames to opaque so screenshots never turn completely transparent.
    if check_all_zero_alpha && !any_non_zero_alpha {
        for px in rgba.chunks_exact_mut(4) {
            px[3] = 255;
        }
    }

    RgbaImage::from_raw(hdr.width, hdr.height, rgba)
        .ok_or_else(|| "构造 RgbaImage 缓冲失败".to_string())
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn encode_rgba_to_png(rgba: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut fast_out = Vec::new();
    let fast_encoder =
        PngEncoder::new_with_quality(&mut fast_out, CompressionType::Fast, FilterType::Adaptive);
    fast_encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("PNG 编码失败：{e}"))?;

    if fast_out.len() <= MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(fast_out);
    }

    let mut best_out = Vec::new();
    let best_encoder =
        PngEncoder::new_with_quality(&mut best_out, CompressionType::Best, FilterType::Adaptive);
    best_encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("PNG 高压缩编码失败：{e}"))?;

    if best_out.len() <= MAX_CLIPBOARD_IMAGE_BYTES {
        Ok(best_out)
    } else {
        Err(format!(
            "PNG 图片超出 8 MiB 上限（{} 字节）",
            best_out.len()
        ))
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn dib_bytes_to_png(dib: &[u8]) -> Result<(Vec<u8>, String), String> {
    let rgba = dib_bytes_to_rgba(dib)?;
    let rgba_sha = sha256_hex(rgba.as_raw());
    let png = encode_rgba_to_png(&rgba)?;
    Ok((png, rgba_sha))
}

/// Returns `true` when clipboard text contains meaningful content beyond whitespace
/// and Unicode Object Replacement Character (`U+FFFC`), which chat/Electron apps
/// frequently place alongside copied images.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_meaningful_clipboard_text(text: &str) -> bool {
    text.chars().any(|c| !c.is_whitespace() && c != '\u{FFFC}')
}

/// Validates PNG chunk framing and strips trailing padding bytes (such as Win32
/// `GlobalSize` heap alignment zeros) past the terminating `IEND` chunk.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn trim_png_trailing_padding(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < PNG_MAGIC.len() + 12 || !bytes.starts_with(PNG_MAGIC) {
        return None;
    }
    let mut pos = PNG_MAGIC.len();
    let mut chunks = 0usize;
    while pos + 12 <= bytes.len() {
        chunks += 1;
        if chunks > 65_536 {
            return None;
        }
        let len = u32::from_be_bytes([
            bytes[pos],
            bytes[pos + 1],
            bytes[pos + 2],
            bytes[pos + 3],
        ]) as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let next_pos = pos.checked_add(12)?.checked_add(len)?;
        if next_pos > bytes.len() {
            return None;
        }
        if chunk_type == b"IEND" {
            return (len == 0).then_some(&bytes[..next_pos]);
        }
        pos = next_pos;
    }
    None
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn decode_png_to_rgba(image_bytes: &[u8]) -> Result<RgbaImage, String> {
    if image_bytes.is_empty() || image_bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err("远端图片字节数为空或超出 8 MiB 上限".to_string());
    }
    if image_bytes.starts_with(PNG_MAGIC) {
        let mut limits = Limits::default();
        limits.max_image_width = Some(MAX_DIB_WIDTH);
        limits.max_image_height = Some(MAX_DIB_HEIGHT);
        limits.max_alloc = Some(MAX_PNG_DECODE_ALLOC_BYTES);

        let decoder = PngDecoder::with_limits(Cursor::new(image_bytes), limits)
            .map_err(|e| format!("PNG 头解码失败：{e}"))?;
        let (decl_w, decl_h) = decoder.dimensions();
        let decl_pixels = u64::from(decl_w).saturating_mul(u64::from(decl_h));
        if decl_w == 0
            || decl_h == 0
            || decl_w > MAX_DIB_WIDTH
            || decl_h > MAX_DIB_HEIGHT
            || decl_pixels > MAX_DIB_PIXELS
        {
            return Err(format!(
                "PNG 尺寸超出安全上限：{decl_w}x{decl_h}（{decl_pixels} > {MAX_DIB_PIXELS}）"
            ));
        }

        let dyn_img =
            DynamicImage::from_decoder(decoder).map_err(|e| format!("PNG 像素解码失败：{e}"))?;
        let rgba = dyn_img.to_rgba8();
        let total_pixels = u64::from(rgba.width()).saturating_mul(u64::from(rgba.height()));
        if total_pixels == 0 || total_pixels > MAX_DIB_PIXELS {
            return Err("解码后图片尺寸超出安全上限".to_string());
        }
        return Ok(rgba);
    }
    if image_bytes.len() >= 54 && &image_bytes[0..2] == b"BM" {
        return dib_bytes_to_rgba(&image_bytes[14..]);
    }
    Err("暂不支持该远端剪贴板图片格式（仅支持 PNG/BMP）".to_string())
}

/// Converts an `RgbaImage` to a standard 32-bit bottom-up `BITMAPINFOHEADER` (`CF_DIB`) payload
/// compatible with all Windows applications (QQ, WeChat, Paint, Word, browsers, CatLink).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn rgba_to_dib32(rgba: &RgbaImage) -> Result<Vec<u8>, String> {
    let width = rgba.width();
    let height = rgba.height();
    if width == 0 || height == 0 || width > MAX_DIB_WIDTH || height > MAX_DIB_HEIGHT {
        return Err(format!("图片尺寸无效：{width}x{height}"));
    }
    let total_pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or_else(|| "DIB 像素总数溢出".to_string())?;
    if total_pixels > MAX_DIB_PIXELS {
        return Err(format!(
            "DIB 像素数超出安全上限：{total_pixels} > {MAX_DIB_PIXELS}"
        ));
    }
    let pixel_bytes_u64 = total_pixels
        .checked_mul(4)
        .ok_or_else(|| "DIB 像素缓冲大小溢出".to_string())?;
    let pixel_bytes =
        usize::try_from(pixel_bytes_u64).map_err(|_| "DIB 缓冲超出平台范围".to_string())?;
    let total_dib_bytes = 40usize
        .checked_add(pixel_bytes)
        .ok_or_else(|| "DIB 总字节数溢出".to_string())?;
    if total_dib_bytes > MAX_RAW_DIB_BYTES {
        return Err(format!(
            "DIB 字节数超出安全上限：{total_dib_bytes} > {MAX_RAW_DIB_BYTES}"
        ));
    }
    let image_size_u32 =
        u32::try_from(pixel_bytes).map_err(|_| "DIB biSizeImage 超出 32 位上限".to_string())?;

    let mut out = Vec::with_capacity(total_dib_bytes);
    // BITMAPINFOHEADER (40 bytes)
    out.extend_from_slice(&40u32.to_le_bytes()); // biSize
    out.extend_from_slice(&(width as i32).to_le_bytes()); // biWidth
    out.extend_from_slice(&(height as i32).to_le_bytes()); // biHeight (>0 = bottom-up)
    out.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    out.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    out.extend_from_slice(&BI_RGB.to_le_bytes()); // biCompression
    out.extend_from_slice(&image_size_u32.to_le_bytes()); // biSizeImage
    out.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    out.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    let raw = rgba.as_raw();
    let row_len = (width as usize) * 4;
    for y in (0..(height as usize)).rev() {
        let src_row = &raw[y * row_len..(y + 1) * row_len];
        for px in src_row.chunks_exact(4) {
            out.push(px[2]); // B
            out.push(px[1]); // G
            out.push(px[0]); // R
            out.push(px[3]); // A
        }
    }

    Ok(out)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn png_bytes_to_dib32(png_bytes: &[u8]) -> Result<(Vec<u8>, String), String> {
    let rgba = decode_png_to_rgba(png_bytes)?;
    let rgba_sha = sha256_hex(rgba.as_raw());
    let dib = rgba_to_dib32(&rgba)?;
    Ok((dib, rgba_sha))
}

// ============================================================================
// Gateway v1.7.7 Clipboard Contract Parsing & Anti-Loop State Machine
// ============================================================================

#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_remote_clipboard_meta(body: &[u8]) -> Result<RemoteClipboardMeta, String> {
    let root: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| format!("解析远端剪贴板 JSON 失败：{e}"))?;
    if root.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
        return Err("网关剪贴板接口返回 ok=false".to_string());
    }
    let data = root.get("data").filter(|v| v.is_object()).unwrap_or(&root);

    let origin_device_id = data
        .get("origin_device_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let seq = data
        .get("seq")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let text = data
        .get("text")
        .and_then(serde_json::Value::as_str)
        .map(ToString::to_string);
    let image_url = data
        .get("image_url")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let image_b64 = data
        .get("image_b64")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let mime = data
        .get("mime")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let bytes = data.get("bytes").and_then(serde_json::Value::as_u64);

    let raw_kind = data
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());

    let kind = match raw_kind.as_deref() {
        Some("image") => RemoteClipboardKind::Image,
        Some("text") => RemoteClipboardKind::Text,
        Some("empty") => RemoteClipboardKind::Empty,
        _ => {
            if text.as_deref().is_some_and(|t| !t.is_empty()) {
                RemoteClipboardKind::Text
            } else if image_url.is_some() || image_b64.is_some() {
                RemoteClipboardKind::Image
            } else {
                RemoteClipboardKind::Empty
            }
        }
    };

    let mut sha256 = data
        .get("sha256")
        .and_then(serde_json::Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    if sha256.is_none() && kind == RemoteClipboardKind::Text {
        if let Some(ref t) = text {
            if !t.is_empty() {
                sha256 = Some(sha256_hex(t.as_bytes()));
            }
        }
    }

    Ok(RemoteClipboardMeta {
        origin_device_id,
        seq,
        kind,
        sha256,
        bytes,
        mime,
        text,
        image_url,
        image_b64,
    })
}

#[derive(Debug, Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct ClipboardLoopGuard {
    last_local_seq: u32,
    last_synced_sha256: Option<String>,
    last_synced_meta_sha256: Option<String>,
    last_remote_seq: u64,
    last_written_rgba_sha256: Option<String>,
    last_failed_remote_sha256: Option<String>,
    last_failed_meta_sha256: Option<String>,
    busy_retry_seq: Option<u32>,
    busy_retry_count: u8,
    push_retry_seq: Option<u32>,
    push_retry_count: u8,
    push_retry_not_before: Option<Instant>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ClipboardLoopGuard {
    fn clear_local_retry_state(&mut self) {
        self.busy_retry_seq = None;
        self.busy_retry_count = 0;
        self.push_retry_seq = None;
        self.push_retry_count = 0;
        self.push_retry_not_before = None;
    }

    pub fn seed_baseline(
        &mut self,
        initial_local_seq: u32,
        initial_remote: Option<&RemoteClipboardMeta>,
    ) {
        self.last_local_seq = initial_local_seq;
        self.clear_local_retry_state();
        if let Some(meta) = initial_remote {
            self.last_remote_seq = meta.seq;
            if meta.kind != RemoteClipboardKind::Empty {
                self.last_synced_sha256 = meta.sha256.clone();
                self.last_synced_meta_sha256 = meta.sha256.clone();
            }
        }
    }

    pub fn last_local_seq(&self) -> u32 {
        self.last_local_seq
    }

    pub fn set_last_local_seq(&mut self, seq: u32) {
        self.last_local_seq = seq;
        self.clear_local_retry_state();
    }

    pub fn clear_local_busy(&mut self) {
        self.busy_retry_seq = None;
        self.busy_retry_count = 0;
    }

    /// Records a transient `OpenClipboard` contention for `cur_seq`.
    /// Returns `true` only after exceeding `MAX_LOCAL_BUSY_RETRIES`, advancing `last_local_seq`
    /// to avoid permanent spinning.
    pub fn record_local_busy(&mut self, cur_seq: u32) -> bool {
        if self.busy_retry_seq == Some(cur_seq) {
            self.busy_retry_count = self.busy_retry_count.saturating_add(1);
        } else {
            self.busy_retry_seq = Some(cur_seq);
            self.busy_retry_count = 1;
        }
        if self.busy_retry_count > MAX_LOCAL_BUSY_RETRIES {
            self.last_local_seq = cur_seq;
            self.clear_local_retry_state();
            true
        } else {
            false
        }
    }

    pub fn is_local_push_backed_off(&self, cur_seq: u32, now: Instant) -> bool {
        self.push_retry_seq == Some(cur_seq)
            && self
                .push_retry_not_before
                .is_some_and(|deadline| now < deadline)
    }

    /// Records a transient HTTP push failure for `seq_inside_lock`.
    /// Retains up to `MAX_LOCAL_PUSH_RETRIES` backoff retries before giving up and advancing
    /// `last_local_seq` to `seq_inside_lock`. Returns `true` if retries were exhausted.
    pub fn record_local_push_failure(&mut self, seq_inside_lock: u32, now: Instant) -> bool {
        if self.push_retry_seq == Some(seq_inside_lock) {
            self.push_retry_count = self.push_retry_count.saturating_add(1);
        } else {
            self.push_retry_seq = Some(seq_inside_lock);
            self.push_retry_count = 1;
        }
        if self.push_retry_count > MAX_LOCAL_PUSH_RETRIES {
            self.last_local_seq = seq_inside_lock;
            self.clear_local_retry_state();
            true
        } else {
            let idx = (self.push_retry_count as usize)
                .saturating_sub(1)
                .min(LOCAL_PUSH_RETRY_BACKOFF_MS.len() - 1);
            let delay = Duration::from_millis(LOCAL_PUSH_RETRY_BACKOFF_MS[idx]);
            self.push_retry_not_before = Some(now + delay);
            false
        }
    }

    pub fn should_apply_remote(&self, meta: &RemoteClipboardMeta) -> bool {
        if meta.kind == RemoteClipboardKind::Empty {
            return false;
        }
        if meta
            .origin_device_id
            .as_deref()
            .is_some_and(|origin| origin.eq_ignore_ascii_case(ORIGIN_DESKTOP_ID))
        {
            return false;
        }
        if let Some(ref sha) = meta.sha256 {
            if self.last_synced_sha256.as_deref() == Some(sha.as_str())
                || self.last_synced_meta_sha256.as_deref() == Some(sha.as_str())
            {
                return false;
            }
            if self.last_failed_remote_sha256.as_deref() == Some(sha.as_str())
                || self.last_failed_meta_sha256.as_deref() == Some(sha.as_str())
            {
                return false;
            }
            true
        } else {
            meta.seq > self.last_remote_seq
        }
    }

    pub fn should_push_local_text(&self, text_sha256: &str) -> bool {
        self.last_synced_sha256.as_deref() != Some(text_sha256)
            && self.last_synced_meta_sha256.as_deref() != Some(text_sha256)
    }

    pub fn should_push_local_image(&self, png_sha256: &str, rgba_sha256: &str) -> bool {
        if self.last_synced_sha256.as_deref() == Some(png_sha256)
            || self.last_synced_meta_sha256.as_deref() == Some(png_sha256)
        {
            return false;
        }
        if self.last_written_rgba_sha256.as_deref() == Some(rgba_sha256) {
            return false;
        }
        true
    }

    #[allow(dead_code)]
    pub fn mark_applied_remote(
        &mut self,
        new_local_seq: u32,
        remote_sha256: Option<String>,
        remote_seq: u64,
        written_rgba_sha256: Option<String>,
    ) {
        self.mark_applied_remote_with_meta(
            new_local_seq,
            remote_sha256.clone(),
            remote_sha256,
            remote_seq,
            written_rgba_sha256,
        );
    }

    pub fn mark_applied_remote_with_meta(
        &mut self,
        new_local_seq: u32,
        actual_sha256: Option<String>,
        meta_sha256: Option<String>,
        remote_seq: u64,
        written_rgba_sha256: Option<String>,
    ) {
        self.last_local_seq = new_local_seq;
        self.last_remote_seq = self.last_remote_seq.max(remote_seq);
        let primary = actual_sha256.or_else(|| meta_sha256.clone());
        if primary.is_some() {
            self.last_synced_sha256 = primary;
        }
        self.last_synced_meta_sha256 = meta_sha256;
        self.last_written_rgba_sha256 = written_rgba_sha256;
        self.last_failed_remote_sha256 = None;
        self.last_failed_meta_sha256 = None;
        self.clear_local_retry_state();
    }

    #[allow(dead_code)]
    pub fn mark_pushed_local(
        &mut self,
        local_seq: u32,
        content_sha256: String,
        remote_seq_hint: Option<u64>,
        pushed_rgba_sha256: Option<String>,
    ) {
        self.mark_pushed_local_with_meta(
            local_seq,
            content_sha256,
            None,
            remote_seq_hint,
            pushed_rgba_sha256,
        );
    }

    pub fn mark_pushed_local_with_meta(
        &mut self,
        local_seq: u32,
        actual_sha256: String,
        reply_meta_sha256: Option<String>,
        remote_seq_hint: Option<u64>,
        pushed_rgba_sha256: Option<String>,
    ) {
        self.last_local_seq = local_seq;
        self.last_synced_sha256 = Some(actual_sha256);
        self.last_synced_meta_sha256 = reply_meta_sha256;
        if let Some(seq) = remote_seq_hint {
            self.last_remote_seq = self.last_remote_seq.max(seq);
        }
        self.last_written_rgba_sha256 = pushed_rgba_sha256;
        self.last_failed_remote_sha256 = None;
        self.last_failed_meta_sha256 = None;
        self.clear_local_retry_state();
    }

    pub fn mark_remote_skipped_or_failed(
        &mut self,
        remote_sha256: Option<String>,
        remote_seq: u64,
    ) {
        self.mark_remote_skipped_or_failed_with_meta(
            remote_sha256.clone(),
            remote_sha256,
            remote_seq,
        );
    }

    pub fn mark_remote_skipped_or_failed_with_meta(
        &mut self,
        actual_sha256: Option<String>,
        meta_sha256: Option<String>,
        remote_seq: u64,
    ) {
        self.last_remote_seq = self.last_remote_seq.max(remote_seq);
        let primary = actual_sha256.or_else(|| meta_sha256.clone());
        if primary.is_some() {
            self.last_failed_remote_sha256 = primary;
        }
        self.last_failed_meta_sha256 = meta_sha256;
    }
}

// ============================================================================
// Pure Win32 Native Clipboard Reader / Writer
// ============================================================================

#[cfg(windows)]
mod win32_clip {
    use super::{
        MAX_CLIPBOARD_IMAGE_BYTES, MAX_CLIPBOARD_TEXT_BYTES, MAX_RAW_DIB_BYTES, PNG_MAGIC,
        is_meaningful_clipboard_text, trim_png_trailing_padding,
    };
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::time::Duration;

    const CF_DIB: u32 = 8;
    const CF_UNICODETEXT: u32 = 13;
    const CF_DIBV5: u32 = 17;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const OPEN_RETRY_ATTEMPTS: usize = 6;
    const OPEN_RETRY_DELAY: Duration = Duration::from_millis(25);
    const PNG_GLOBAL_SIZE_SLACK: usize = 4096;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetClipboardSequenceNumber() -> u32;
        fn OpenClipboard(h_wnd_new_owner: isize) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardData(u_format: u32) -> *mut c_void;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalSize(h_mem: *mut c_void) -> usize;
    }

    pub enum LocalClipboardPayload {
        Text(String),
        Png(Vec<u8>),
        Dib(Vec<u8>),
    }

    pub enum LocalReadOutcome {
        Payload(u32, LocalClipboardPayload),
        EmptyOrUnsupported(u32),
        Busy,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ClipboardWriteError {
        PermanentInvalid(#[allow(dead_code)] String),
        ClipboardBusy(#[allow(dead_code)] String),
    }

    struct ClipboardGuard;

    impl ClipboardGuard {
        fn open() -> Option<Self> {
            for attempt in 0..OPEN_RETRY_ATTEMPTS {
                let opened = unsafe { OpenClipboard(0) };
                if opened != 0 {
                    return Some(Self);
                }
                if attempt + 1 < OPEN_RETRY_ATTEMPTS {
                    std::thread::sleep(OPEN_RETRY_DELAY);
                }
            }
            None
        }
    }

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    struct GlobalLockGuard {
        h_mem: *mut c_void,
        ptr: *mut c_void,
    }

    impl GlobalLockGuard {
        fn lock(h_mem: *mut c_void) -> Option<Self> {
            if h_mem.is_null() {
                return None;
            }
            let ptr = unsafe { GlobalLock(h_mem) };
            if ptr.is_null() {
                return None;
            }
            Some(Self { h_mem, ptr })
        }

        fn as_ptr(&self) -> *const u8 {
            self.ptr as *const u8
        }

        fn as_mut_ptr(&self) -> *mut u8 {
            self.ptr as *mut u8
        }
    }

    impl Drop for GlobalLockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = GlobalUnlock(self.h_mem);
            }
        }
    }

    struct OwnedGlobalMem {
        h_mem: *mut c_void,
    }

    impl OwnedGlobalMem {
        fn alloc_copy(bytes: &[u8]) -> Result<Self, String> {
            let h_mem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) };
            if h_mem.is_null() {
                return Err("Win32 GlobalAlloc 分配剪贴板内存失败".to_string());
            }
            let owned = Self { h_mem };
            {
                let lock = GlobalLockGuard::lock(owned.h_mem)
                    .ok_or_else(|| "Win32 GlobalLock 锁定剪贴板内存失败".to_string())?;
                unsafe {
                    std::ptr::copy_nonoverlapping(bytes.as_ptr(), lock.as_mut_ptr(), bytes.len());
                }
            }
            Ok(owned)
        }

        fn raw(&self) -> *mut c_void {
            self.h_mem
        }

        fn into_raw(mut self) -> *mut c_void {
            let ptr = self.h_mem;
            self.h_mem = std::ptr::null_mut();
            ptr
        }
    }

    impl Drop for OwnedGlobalMem {
        fn drop(&mut self) {
            if !self.h_mem.is_null() {
                unsafe {
                    let _ = GlobalFree(self.h_mem);
                }
            }
        }
    }

    fn png_clipboard_format() -> Option<u32> {
        static PNG_FORMAT: OnceLock<u32> = OnceLock::new();
        let fmt = *PNG_FORMAT.get_or_init(|| {
            const PNG_NAME_W: [u16; 4] = [b'P' as u16, b'N' as u16, b'G' as u16, 0];
            unsafe { RegisterClipboardFormatW(PNG_NAME_W.as_ptr()) }
        });
        (fmt != 0).then_some(fmt)
    }

    pub fn get_sequence_number() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    fn read_unicode_text_locked() -> Option<String> {
        let h_mem = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if h_mem.is_null() {
            return None;
        }
        let byte_size = unsafe { GlobalSize(h_mem) };
        let max_utf16_bytes = (MAX_CLIPBOARD_TEXT_BYTES + 4) * 2;
        if byte_size < 2 || byte_size > max_utf16_bytes {
            return None;
        }
        let lock = GlobalLockGuard::lock(h_mem)?;
        let u16_count = byte_size / 2;
        let raw_bytes = unsafe { std::slice::from_raw_parts(lock.as_ptr(), u16_count * 2) };
        let mut units = Vec::with_capacity(u16_count.min(4096));
        for pair in raw_bytes.chunks_exact(2) {
            let code_unit = u16::from_le_bytes([pair[0], pair[1]]);
            if code_unit == 0 {
                break;
            }
            units.push(code_unit);
        }
        if units.is_empty() {
            return None;
        }
        let text = String::from_utf16_lossy(&units);
        if text.is_empty()
            || text.len() > MAX_CLIPBOARD_TEXT_BYTES
            || !is_meaningful_clipboard_text(&text)
        {
            return None;
        }
        Some(text)
    }

    fn read_png_format_locked(format: u32) -> Option<Vec<u8>> {
        let h_mem = unsafe { GetClipboardData(format) };
        if h_mem.is_null() {
            return None;
        }
        let byte_size = unsafe { GlobalSize(h_mem) };
        if byte_size < PNG_MAGIC.len() + 12
            || byte_size > MAX_CLIPBOARD_IMAGE_BYTES.saturating_add(PNG_GLOBAL_SIZE_SLACK)
        {
            return None;
        }
        let lock = GlobalLockGuard::lock(h_mem)?;
        let raw = unsafe { std::slice::from_raw_parts(lock.as_ptr(), byte_size) };
        let trimmed = trim_png_trailing_padding(raw)?;
        if trimmed.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return None;
        }
        Some(trimmed.to_vec())
    }

    fn read_dib_format_locked(format: u32) -> Option<Vec<u8>> {
        let h_mem = unsafe { GetClipboardData(format) };
        if h_mem.is_null() {
            return None;
        }
        let byte_size = unsafe { GlobalSize(h_mem) };
        if byte_size < 40 || byte_size > MAX_RAW_DIB_BYTES {
            return None;
        }
        let lock = GlobalLockGuard::lock(h_mem)?;
        let bytes = unsafe { std::slice::from_raw_parts(lock.as_ptr(), byte_size).to_vec() };
        Some(bytes)
    }

    /// Reads the current local Windows clipboard payload together with the sequence number
    /// captured while holding the clipboard lock.
    /// Text consisting solely of whitespace and `U+FFFC` placeholders is ignored so image
    /// copies from chat/Electron apps fall through to image formats (`PNG` -> `CF_DIBV5` -> `CF_DIB`).
    pub fn read_local_clipboard() -> LocalReadOutcome {
        let Some(_guard) = ClipboardGuard::open() else {
            return LocalReadOutcome::Busy;
        };
        let seq = get_sequence_number();

        let has_text = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) != 0 };
        if has_text {
            if let Some(text) = read_unicode_text_locked() {
                return LocalReadOutcome::Payload(seq, LocalClipboardPayload::Text(text));
            }
        }

        if let Some(png_fmt) = png_clipboard_format() {
            if unsafe { IsClipboardFormatAvailable(png_fmt) != 0 } {
                if let Some(png) = read_png_format_locked(png_fmt) {
                    return LocalReadOutcome::Payload(seq, LocalClipboardPayload::Png(png));
                }
            }
        }

        let has_dibv5 = unsafe { IsClipboardFormatAvailable(CF_DIBV5) != 0 };
        if has_dibv5 {
            if let Some(dib) = read_dib_format_locked(CF_DIBV5) {
                return LocalReadOutcome::Payload(seq, LocalClipboardPayload::Dib(dib));
            }
        }

        let has_dib = unsafe { IsClipboardFormatAvailable(CF_DIB) != 0 };
        if has_dib {
            if let Some(dib) = read_dib_format_locked(CF_DIB) {
                return LocalReadOutcome::Payload(seq, LocalClipboardPayload::Dib(dib));
            }
        }

        LocalReadOutcome::EmptyOrUnsupported(seq)
    }

    pub fn write_local_text(text: &str) -> Result<u32, ClipboardWriteError> {
        if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
            return Err(ClipboardWriteError::PermanentInvalid(
                "剪贴板文本超出 256 KiB 上限".to_string(),
            ));
        }
        let mut utf16_bytes = Vec::with_capacity((text.len() + 1) * 2);
        for unit in text.encode_utf16() {
            utf16_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        utf16_bytes.extend_from_slice(&0u16.to_le_bytes());

        let owned =
            OwnedGlobalMem::alloc_copy(&utf16_bytes).map_err(ClipboardWriteError::ClipboardBusy)?;
        let seq = {
            let _guard = ClipboardGuard::open().ok_or_else(|| {
                ClipboardWriteError::ClipboardBusy("无法打开本机剪贴板（写入文本）".to_string())
            })?;
            if unsafe { EmptyClipboard() } == 0 {
                return Err(ClipboardWriteError::ClipboardBusy(
                    "Win32 EmptyClipboard 失败".to_string(),
                ));
            }
            let set_res = unsafe { SetClipboardData(CF_UNICODETEXT, owned.raw()) };
            if set_res.is_null() {
                return Err(ClipboardWriteError::ClipboardBusy(
                    "Win32 SetClipboardData(CF_UNICODETEXT) 失败".to_string(),
                ));
            }
            // Ownership transfers to Windows only after SetClipboardData succeeds.
            let _ = owned.into_raw();
            get_sequence_number()
        };
        Ok(seq)
    }

    pub fn write_local_dib(dib_bytes: &[u8]) -> Result<u32, ClipboardWriteError> {
        if dib_bytes.len() < 40 || dib_bytes.len() > MAX_RAW_DIB_BYTES {
            return Err(ClipboardWriteError::PermanentInvalid(format!(
                "DIB 剪贴板字节数非法或超出上限（{} B）",
                dib_bytes.len()
            )));
        }
        let owned =
            OwnedGlobalMem::alloc_copy(dib_bytes).map_err(ClipboardWriteError::ClipboardBusy)?;
        let seq = {
            let _guard = ClipboardGuard::open().ok_or_else(|| {
                ClipboardWriteError::ClipboardBusy("无法打开本机剪贴板（写入图片）".to_string())
            })?;
            if unsafe { EmptyClipboard() } == 0 {
                return Err(ClipboardWriteError::ClipboardBusy(
                    "Win32 EmptyClipboard 失败".to_string(),
                ));
            }
            let set_res = unsafe { SetClipboardData(CF_DIB, owned.raw()) };
            if set_res.is_null() {
                return Err(ClipboardWriteError::ClipboardBusy(
                    "Win32 SetClipboardData(CF_DIB) 失败".to_string(),
                ));
            }
            let _ = owned.into_raw();
            get_sequence_number()
        };
        Ok(seq)
    }
}

// ============================================================================
// Gateway Clipboard HTTP Operations & Bidirectional Background Sync Loop
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum RemoteImageFetchError {
    Permanent(#[allow(dead_code)] String),
    Transient(#[allow(dead_code)] String),
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_terminal_remote_image_http_status(status: u16) -> bool {
    matches!(status, 404 | 410 | 413 | 415 | 422)
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum RemotePushError {
    Permanent(#[allow(dead_code)] String),
    Transient(#[allow(dead_code)] String),
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_terminal_push_http_status(status: u16) -> bool {
    matches!(status, 400 | 401 | 403 | 413 | 415 | 422)
}

#[cfg(windows)]
async fn fetch_remote_clipboard_meta(
    cfg: &ClipboardSyncConfig,
) -> Result<RemoteClipboardMeta, String> {
    let enc_dev = percent_encode_query_value(&cfg.device_id);
    let path = format!("/api/v1/remote/clipboard?device_id={enc_dev}&include_image=0");
    let resp = gateway_http_request(
        "GET",
        &cfg.gateway_base_url,
        &path,
        &cfg.gateway_token,
        None,
        "application/json",
        &[],
        CLIPBOARD_META_TIMEOUT,
        MAX_JSON_RESPONSE_BYTES,
    )
    .await?;
    if !(200..300).contains(&resp.status) {
        return Err(format!(
            "拉取远端剪贴板元信息失败（HTTP {}）",
            resp.status
        ));
    }
    parse_remote_clipboard_meta(&resp.body)
}

#[cfg_attr(not(windows), allow(dead_code))]
async fn fetch_remote_clipboard_image(
    cfg: &ClipboardSyncConfig,
    fallback_b64: Option<&str>,
) -> Result<Vec<u8>, RemoteImageFetchError> {
    let enc_dev = percent_encode_query_value(&cfg.device_id);
    let path = format!("/api/v1/remote/clipboard/image?device_id={enc_dev}");
    let resp = gateway_http_request(
        "GET",
        &cfg.gateway_base_url,
        &path,
        &cfg.gateway_token,
        None,
        "image/png, image/*;q=0.8, */*;q=0.5",
        &[],
        CLIPBOARD_IMAGE_TIMEOUT,
        MAX_CLIPBOARD_IMAGE_BYTES,
    )
    .await;

    match resp {
        Ok(r) if (200..300).contains(&r.status) && !r.body.is_empty() => Ok(r.body),
        Ok(r) if matches!(r.status, 404 | 405) => {
            if let Some(b64) = fallback_b64 {
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .map_err(|e| {
                        RemoteImageFetchError::Permanent(format!(
                            "回退解码远端剪贴板 base64 图片失败：{e}"
                        ))
                    })?;
                if decoded.is_empty() || decoded.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                    return Err(RemoteImageFetchError::Permanent(
                        "回退解码远端剪贴板 base64 图片为空或超出 8 MiB 上限".to_string(),
                    ));
                }
                Ok(decoded)
            } else if is_terminal_remote_image_http_status(r.status) {
                Err(RemoteImageFetchError::Permanent(format!(
                    "拉取远端剪贴板图片失败（HTTP {}）",
                    r.status
                )))
            } else {
                Err(RemoteImageFetchError::Transient(format!(
                    "拉取远端剪贴板图片失败（HTTP {}）",
                    r.status
                )))
            }
        }
        Ok(r) if is_terminal_remote_image_http_status(r.status) => Err(
            RemoteImageFetchError::Permanent(format!(
                "拉取远端剪贴板图片失败（HTTP {}）",
                r.status
            )),
        ),
        Ok(r) => Err(RemoteImageFetchError::Transient(format!(
            "拉取远端剪贴板图片失败（HTTP {}）",
            r.status
        ))),
        Err(e) => Err(RemoteImageFetchError::Transient(e)),
    }
}

#[cfg(windows)]
async fn push_remote_clipboard_text(
    cfg: &ClipboardSyncConfig,
    text: &str,
) -> Result<Option<RemoteClipboardMeta>, RemotePushError> {
    let payload = serde_json::json!({
        "device_id": cfg.device_id,
        "origin_device_id": ORIGIN_DESKTOP_ID,
        "kind": "text",
        "text": text,
    });
    let resp = gateway_post_json(
        &cfg.gateway_base_url,
        "/api/v1/remote/clipboard",
        &cfg.gateway_token,
        &payload,
        CLIPBOARD_META_TIMEOUT,
    )
    .await
    .map_err(RemotePushError::Transient)?;
    if (200..300).contains(&resp.status) {
        return Ok(parse_remote_clipboard_meta(&resp.body).ok());
    }
    let msg = format!("推送剪贴板文本失败（HTTP {}）", resp.status);
    if is_terminal_push_http_status(resp.status) {
        Err(RemotePushError::Permanent(msg))
    } else {
        Err(RemotePushError::Transient(msg))
    }
}

#[cfg(windows)]
async fn push_remote_clipboard_image(
    cfg: &ClipboardSyncConfig,
    png_bytes: &[u8],
) -> Result<Option<RemoteClipboardMeta>, RemotePushError> {
    let enc_dev = percent_encode_query_value(&cfg.device_id);
    let enc_origin = percent_encode_query_value(ORIGIN_DESKTOP_ID);
    let path = format!(
        "/api/v1/remote/clipboard/image?device_id={enc_dev}&origin_device_id={enc_origin}"
    );
    let resp = gateway_http_request(
        "POST",
        &cfg.gateway_base_url,
        &path,
        &cfg.gateway_token,
        Some("image/png"),
        "application/json",
        png_bytes,
        CLIPBOARD_IMAGE_TIMEOUT,
        MAX_JSON_RESPONSE_BYTES,
    )
    .await
    .map_err(RemotePushError::Transient)?;

    if (200..300).contains(&resp.status) {
        return Ok(parse_remote_clipboard_meta(&resp.body).ok());
    }

    // Backward-compatible fallback for older gateways without binary /clipboard/image endpoint
    if matches!(resp.status, 404 | 405) {
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let fallback_payload = serde_json::json!({
            "device_id": cfg.device_id,
            "origin_device_id": ORIGIN_DESKTOP_ID,
            "kind": "image",
            "mime": "image/png",
            "image_b64": b64,
        });
        let fb_resp = gateway_post_json(
            &cfg.gateway_base_url,
            "/api/v1/remote/clipboard",
            &cfg.gateway_token,
            &fallback_payload,
            CLIPBOARD_IMAGE_TIMEOUT,
        )
        .await
        .map_err(RemotePushError::Transient)?;
        if (200..300).contains(&fb_resp.status) {
            return Ok(parse_remote_clipboard_meta(&fb_resp.body).ok());
        }
        let msg = format!("降级推送剪贴板图片失败（HTTP {}）", fb_resp.status);
        return if is_terminal_push_http_status(fb_resp.status) {
            Err(RemotePushError::Permanent(msg))
        } else {
            Err(RemotePushError::Transient(msg))
        };
    }

    let msg = format!("推送剪贴板图片失败（HTTP {}）", resp.status);
    if is_terminal_push_http_status(resp.status) {
        Err(RemotePushError::Permanent(msg))
    } else {
        Err(RemotePushError::Transient(msg))
    }
}

#[cfg(windows)]
fn is_stop_signaled(stop_rx: &watch::Receiver<bool>) -> bool {
    *stop_rx.borrow() || stop_rx.has_changed().is_err()
}

#[cfg(windows)]
async fn wait_stop_signal(stop_rx: &mut watch::Receiver<bool>) {
    loop {
        if *stop_rx.borrow_and_update() {
            return;
        }
        if stop_rx.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(windows)]
async fn sync_remote_to_local(
    cfg: &ClipboardSyncConfig,
    guard: &mut ClipboardLoopGuard,
    stop_rx: &mut watch::Receiver<bool>,
) {
    let meta = tokio::select! {
        biased;
        _ = wait_stop_signal(stop_rx) => return,
        res = fetch_remote_clipboard_meta(cfg) => match res {
            Ok(m) => m,
            Err(_) => return,
        }
    };

    if !guard.should_apply_remote(&meta) {
        return;
    }

    match meta.kind {
        RemoteClipboardKind::Empty => {}
        RemoteClipboardKind::Text => {
            let Some(text) = meta.text.clone().filter(|t| !t.is_empty()) else {
                guard.mark_remote_skipped_or_failed(meta.sha256, meta.seq);
                return;
            };
            if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
                guard.mark_remote_skipped_or_failed(meta.sha256, meta.seq);
                return;
            }
            let actual_text_sha = sha256_hex(text.as_bytes());
            let meta_sha = meta.sha256.clone();

            enum TextApplyError {
                PermanentInvalid,
                ClipboardBusy,
                Stopped,
            }

            let stop_check = stop_rx.clone();
            let write_res = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = tokio::task::spawn_blocking(move || -> Result<u32, TextApplyError> {
                    if is_stop_signaled(&stop_check) {
                        return Err(TextApplyError::Stopped);
                    }
                    match win32_clip::write_local_text(&text) {
                        Ok(seq) => Ok(seq),
                        Err(win32_clip::ClipboardWriteError::PermanentInvalid(_)) => {
                            Err(TextApplyError::PermanentInvalid)
                        }
                        Err(win32_clip::ClipboardWriteError::ClipboardBusy(_)) => {
                            Err(TextApplyError::ClipboardBusy)
                        }
                    }
                }) => res,
            };

            match write_res {
                Ok(Ok(new_seq)) => {
                    guard.mark_applied_remote_with_meta(
                        new_seq,
                        Some(actual_text_sha),
                        meta_sha,
                        meta.seq,
                        None,
                    );
                }
                Ok(Err(TextApplyError::PermanentInvalid)) => {
                    guard.mark_remote_skipped_or_failed_with_meta(
                        Some(actual_text_sha),
                        meta_sha,
                        meta.seq,
                    );
                }
                Ok(Err(TextApplyError::Stopped))
                | Ok(Err(TextApplyError::ClipboardBusy))
                | Err(_) => {}
            }
        }
        RemoteClipboardKind::Image => {
            if meta
                .bytes
                .is_some_and(|b| b == 0 || b > MAX_CLIPBOARD_IMAGE_BYTES as u64)
            {
                guard.mark_remote_skipped_or_failed(meta.sha256, meta.seq);
                return;
            }
            let img_bytes = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = fetch_remote_clipboard_image(cfg, meta.image_b64.as_deref()) => match res {
                    Ok(bytes) => bytes,
                    Err(RemoteImageFetchError::Permanent(_)) => {
                        guard.mark_remote_skipped_or_failed(meta.sha256, meta.seq);
                        return;
                    }
                    Err(RemoteImageFetchError::Transient(_)) => return,
                }
            };
            let actual_img_sha = sha256_hex(&img_bytes);
            let meta_sha = meta.sha256.clone();

            enum ImageApplyError {
                Decode,
                PermanentInvalid,
                ClipboardBusy,
                Stopped,
            }

            let stop_check = stop_rx.clone();
            let convert_and_write = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = tokio::task::spawn_blocking(move || -> Result<(u32, String), ImageApplyError> {
                    if is_stop_signaled(&stop_check) {
                        return Err(ImageApplyError::Stopped);
                    }
                    let (dib, rgba_sha) =
                        png_bytes_to_dib32(&img_bytes).map_err(|_| ImageApplyError::Decode)?;
                    if is_stop_signaled(&stop_check) {
                        return Err(ImageApplyError::Stopped);
                    }
                    let new_seq = match win32_clip::write_local_dib(&dib) {
                        Ok(seq) => seq,
                        Err(win32_clip::ClipboardWriteError::PermanentInvalid(_)) => {
                            return Err(ImageApplyError::PermanentInvalid);
                        }
                        Err(win32_clip::ClipboardWriteError::ClipboardBusy(_)) => {
                            return Err(ImageApplyError::ClipboardBusy);
                        }
                    };
                    Ok((new_seq, rgba_sha))
                }) => res,
            };

            match convert_and_write {
                Ok(Ok((new_seq, rgba_sha))) => {
                    guard.mark_applied_remote_with_meta(
                        new_seq,
                        Some(actual_img_sha),
                        meta_sha,
                        meta.seq,
                        Some(rgba_sha),
                    );
                }
                Ok(Err(ImageApplyError::Decode)) | Ok(Err(ImageApplyError::PermanentInvalid)) => {
                    // Prevent infinite retry loop on corrupt, oversized, or unsupported image payloads
                    guard.mark_remote_skipped_or_failed_with_meta(
                        Some(actual_img_sha),
                        meta_sha,
                        meta.seq,
                    );
                }
                Ok(Err(ImageApplyError::Stopped))
                | Ok(Err(ImageApplyError::ClipboardBusy))
                | Err(_) => {
                    // Session stopped or transient clipboard lock contention
                }
            }
        }
    }
}

#[cfg(windows)]
async fn push_local_png_and_update_guard(
    cfg: &ClipboardSyncConfig,
    guard: &mut ClipboardLoopGuard,
    stop_rx: &mut watch::Receiver<bool>,
    seq_inside_lock: u32,
    png_bytes: &[u8],
    rgba_sha: String,
) {
    let png_sha = sha256_hex(png_bytes);
    if !guard.should_push_local_image(&png_sha, &rgba_sha) {
        guard.set_last_local_seq(seq_inside_lock);
        return;
    }
    let push_res = tokio::select! {
        biased;
        _ = wait_stop_signal(stop_rx) => return,
        res = push_remote_clipboard_image(cfg, png_bytes) => res,
    };
    match push_res {
        Ok(reply_meta) => {
            let reply_sha = reply_meta.as_ref().and_then(|m| m.sha256.clone());
            let seq_hint = reply_meta.as_ref().map(|m| m.seq);
            guard.mark_pushed_local_with_meta(
                seq_inside_lock,
                png_sha,
                reply_sha,
                seq_hint,
                Some(rgba_sha),
            );
        }
        Err(RemotePushError::Permanent(_)) => {
            guard.set_last_local_seq(seq_inside_lock);
        }
        Err(RemotePushError::Transient(_)) => {
            guard.record_local_push_failure(seq_inside_lock, Instant::now());
        }
    }
}

#[cfg(windows)]
async fn sync_local_to_remote(
    cfg: &ClipboardSyncConfig,
    guard: &mut ClipboardLoopGuard,
    stop_rx: &mut watch::Receiver<bool>,
) {
    let cur_seq = win32_clip::get_sequence_number();
    if cur_seq == guard.last_local_seq() {
        return;
    }
    if guard.is_local_push_backed_off(cur_seq, Instant::now()) {
        return;
    }

    let read_outcome = tokio::select! {
        biased;
        _ = wait_stop_signal(stop_rx) => return,
        res = tokio::task::spawn_blocking(win32_clip::read_local_clipboard) => match res {
            Ok(outcome) => outcome,
            Err(_) => return,
        }
    };

    let (seq_inside_lock, payload) = match read_outcome {
        win32_clip::LocalReadOutcome::Busy => {
            guard.record_local_busy(cur_seq);
            return;
        }
        win32_clip::LocalReadOutcome::EmptyOrUnsupported(seq) => {
            guard.set_last_local_seq(seq);
            return;
        }
        win32_clip::LocalReadOutcome::Payload(seq, payload) => {
            guard.clear_local_busy();
            (seq, payload)
        }
    };

    if seq_inside_lock == guard.last_local_seq() {
        return;
    }
    if guard.is_local_push_backed_off(seq_inside_lock, Instant::now()) {
        return;
    }

    match payload {
        win32_clip::LocalClipboardPayload::Text(text) => {
            let text_sha = sha256_hex(text.as_bytes());
            if !guard.should_push_local_text(&text_sha) {
                guard.set_last_local_seq(seq_inside_lock);
                return;
            }
            let push_res = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = push_remote_clipboard_text(cfg, &text) => res,
            };
            match push_res {
                Ok(reply_meta) => {
                    let reply_sha = reply_meta.as_ref().and_then(|m| m.sha256.clone());
                    let seq_hint = reply_meta.as_ref().map(|m| m.seq);
                    guard.mark_pushed_local_with_meta(
                        seq_inside_lock,
                        text_sha,
                        reply_sha,
                        seq_hint,
                        None,
                    );
                }
                Err(RemotePushError::Permanent(_)) => {
                    guard.set_last_local_seq(seq_inside_lock);
                }
                Err(RemotePushError::Transient(_)) => {
                    guard.record_local_push_failure(seq_inside_lock, Instant::now());
                }
            }
        }
        win32_clip::LocalClipboardPayload::Png(png_bytes) => {
            let decoded_res = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, String), String> {
                    let rgba = decode_png_to_rgba(&png_bytes)?;
                    let rgba_sha = sha256_hex(rgba.as_raw());
                    Ok((png_bytes, rgba_sha))
                }) => res,
            };
            let (png_bytes, rgba_sha) = match decoded_res {
                Ok(Ok(pair)) => pair,
                Ok(Err(_)) => {
                    guard.set_last_local_seq(seq_inside_lock);
                    return;
                }
                Err(_) => return,
            };
            push_local_png_and_update_guard(
                cfg,
                guard,
                stop_rx,
                seq_inside_lock,
                &png_bytes,
                rgba_sha,
            )
            .await;
        }
        win32_clip::LocalClipboardPayload::Dib(dib_bytes) => {
            let encoded_res = tokio::select! {
                biased;
                _ = wait_stop_signal(stop_rx) => return,
                res = tokio::task::spawn_blocking(move || dib_bytes_to_png(&dib_bytes)) => res,
            };
            let (png_bytes, rgba_sha) = match encoded_res {
                Ok(Ok(pair)) => pair,
                Ok(Err(_)) => {
                    guard.set_last_local_seq(seq_inside_lock);
                    return;
                }
                Err(_) => return,
            };
            push_local_png_and_update_guard(
                cfg,
                guard,
                stop_rx,
                seq_inside_lock,
                &png_bytes,
                rgba_sha,
            )
            .await;
        }
    }
}

/// Spawns the bidirectional desktop remote clipboard synchronization engine bound to the
/// lifetime of the active Moonlight session (`stop_rx`).
pub(crate) fn spawn_clipboard_sync_task(
    config: ClipboardSyncConfig,
    notify: Arc<Notify>,
    stop_rx: watch::Receiver<bool>,
) {
    #[cfg(windows)]
    {
        if config.gateway_base_url.trim().is_empty() || config.device_id.trim().is_empty() {
            return;
        }
        if validate_gateway_base_url(&config.gateway_base_url).is_err() {
            return;
        }

        tokio::spawn(async move {
            let mut stop_rx = stop_rx;
            if *stop_rx.borrow() {
                return;
            }

            let initial_local_seq = win32_clip::get_sequence_number();
            let initial_remote = tokio::select! {
                biased;
                _ = wait_stop_signal(&mut stop_rx) => return,
                res = fetch_remote_clipboard_meta(&config) => res.ok(),
            };

            let mut guard = ClipboardLoopGuard::default();
            guard.seed_baseline(initial_local_seq, initial_remote.as_ref());

            let mut local_ticker = tokio::time::interval(LOCAL_POLL_INTERVAL);
            local_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            local_ticker.tick().await; // consume immediate first tick

            let mut remote_ticker = tokio::time::interval(REMOTE_POLL_INTERVAL);
            remote_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            remote_ticker.tick().await; // consume immediate first tick

            loop {
                tokio::select! {
                    biased;
                    _ = wait_stop_signal(&mut stop_rx) => break,
                    _ = notify.notified() => {
                        sync_remote_to_local(&config, &mut guard, &mut stop_rx).await;
                        remote_ticker.reset();
                    }
                    _ = local_ticker.tick() => {
                        sync_local_to_remote(&config, &mut guard, &mut stop_rx).await;
                    }
                    _ = remote_ticker.tick() => {
                        sync_remote_to_local(&config, &mut guard, &mut stop_rx).await;
                    }
                }
            }
        });
    }

    #[cfg(not(windows))]
    {
        let _ = (config, notify, stop_rx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn dib_png_roundtrip_preserves_channels_and_orientation() {
        // 2x2 RGBA image with distinct colors in every corner:
        // (0,0)=Red, (1,0)=Green, (0,1)=Blue, (1,1)=Semi-transparent Yellow
        let mut img = RgbaImage::new(2, 2);
        img.put_pixel(0, 0, image::Rgba([255, 0, 0, 255]));
        img.put_pixel(1, 0, image::Rgba([0, 255, 0, 255]));
        img.put_pixel(0, 1, image::Rgba([0, 0, 255, 255]));
        img.put_pixel(1, 1, image::Rgba([255, 255, 0, 128]));

        let png = encode_rgba_to_png(&img).expect("encode PNG");
        assert!(png.starts_with(PNG_MAGIC));

        let (dib, rgba_sha_from_png) = png_bytes_to_dib32(&png).expect("PNG -> DIB32");
        assert_eq!(dib.len(), 40 + 2 * 2 * 4);
        assert_eq!(rgba_sha_from_png, sha256_hex(img.as_raw()));

        // Verify BITMAPFILEHEADER assembly
        let bmp_file = dib_bytes_to_bmp_file(&dib).expect("DIB32 -> BMP file");
        assert_eq!(&bmp_file[0..2], b"BM");
        assert_eq!(
            u32::from_le_bytes([bmp_file[2], bmp_file[3], bmp_file[4], bmp_file[5]]) as usize,
            14 + dib.len()
        );
        assert_eq!(
            u32::from_le_bytes([bmp_file[10], bmp_file[11], bmp_file[12], bmp_file[13]]),
            54
        );

        // Decode DIB32 back to RGBA and verify zero channel swap / zero vertical flip
        let decoded = dib_bytes_to_rgba(&dib).expect("DIB32 -> RGBA");
        assert_eq!(decoded.dimensions(), (2, 2));
        assert_eq!(decoded.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(decoded.get_pixel(1, 0).0, [0, 255, 0, 255]);
        assert_eq!(decoded.get_pixel(0, 1).0, [0, 0, 255, 255]);
        assert_eq!(decoded.get_pixel(1, 1).0, [255, 255, 0, 128]);

        // BMP file input through decode_png_to_rgba also decodes identically
        let decoded_from_bmp = decode_png_to_rgba(&bmp_file).expect("BMP -> RGBA");
        assert_eq!(decoded_from_bmp.as_raw(), img.as_raw());
    }

    #[test]
    fn dib_parser_supports_24bpp_padding_top_down_bitfields_and_bgrx_opaque_fix() {
        // 1) 3x2 24bpp bottom-up BI_RGB (row stride = 12 bytes: 9 bytes pixels + 3 bytes padding)
        let mut dib24 = vec![0u8; 40 + 12 * 2];
        dib24[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib24[4..8].copy_from_slice(&3i32.to_le_bytes());
        dib24[8..12].copy_from_slice(&2i32.to_le_bytes());
        dib24[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib24[14..16].copy_from_slice(&24u16.to_le_bytes());
        // Bottom row (y=1): [Blue, Green, Red]
        let row0 = &mut dib24[40..52];
        row0[0..3].copy_from_slice(&[255, 0, 0]); // BGR -> Blue
        row0[3..6].copy_from_slice(&[0, 255, 0]); // BGR -> Green
        row0[6..9].copy_from_slice(&[0, 0, 255]); // BGR -> Red
        // Top row (y=0): [White, Gray, Black]
        let row1 = &mut dib24[52..64];
        row1[0..3].copy_from_slice(&[255, 255, 255]);
        row1[3..6].copy_from_slice(&[100, 120, 140]); // BGR -> (140, 120, 100)
        row1[6..9].copy_from_slice(&[0, 0, 0]);

        let img24 = dib_bytes_to_rgba(&dib24).expect("decode 24bpp DIB");
        assert_eq!(img24.dimensions(), (3, 2));
        assert_eq!(img24.get_pixel(0, 0).0, [255, 255, 255, 255]);
        assert_eq!(img24.get_pixel(1, 0).0, [140, 120, 100, 255]);
        assert_eq!(img24.get_pixel(2, 0).0, [0, 0, 0, 255]);
        assert_eq!(img24.get_pixel(0, 1).0, [0, 0, 255, 255]);
        assert_eq!(img24.get_pixel(1, 1).0, [0, 255, 0, 255]);
        assert_eq!(img24.get_pixel(2, 1).0, [255, 0, 0, 255]);

        // 2) 2x1 32bpp top-down (negative height) BGRX with all alpha bytes == 0
        let mut bgrx = vec![0u8; 40 + 8];
        bgrx[0..4].copy_from_slice(&40u32.to_le_bytes());
        bgrx[4..8].copy_from_slice(&2i32.to_le_bytes());
        bgrx[8..12].copy_from_slice(&(-1i32).to_le_bytes());
        bgrx[12..14].copy_from_slice(&1u16.to_le_bytes());
        bgrx[14..16].copy_from_slice(&32u16.to_le_bytes());
        bgrx[40..44].copy_from_slice(&[10, 20, 30, 0]); // BGRX -> (30, 20, 10, 255)
        bgrx[44..48].copy_from_slice(&[40, 50, 60, 0]); // BGRX -> (60, 50, 40, 255)
        let img_bgrx = dib_bytes_to_rgba(&bgrx).expect("decode top-down BGRX");
        assert_eq!(img_bgrx.get_pixel(0, 0).0, [30, 20, 10, 255]);
        assert_eq!(img_bgrx.get_pixel(1, 0).0, [60, 50, 40, 255]);

        // 3) V1 40B + BI_BITFIELDS 16bpp RGB565 (1x1 pure red 0xF800)
        let mut bf16 = vec![0u8; 40 + 12 + 4];
        bf16[0..4].copy_from_slice(&40u32.to_le_bytes());
        bf16[4..8].copy_from_slice(&1i32.to_le_bytes());
        bf16[8..12].copy_from_slice(&1i32.to_le_bytes());
        bf16[12..14].copy_from_slice(&1u16.to_le_bytes());
        bf16[14..16].copy_from_slice(&16u16.to_le_bytes());
        bf16[16..20].copy_from_slice(&BI_BITFIELDS.to_le_bytes());
        bf16[40..44].copy_from_slice(&0xF800u32.to_le_bytes());
        bf16[44..48].copy_from_slice(&0x07E0u32.to_le_bytes());
        bf16[48..52].copy_from_slice(&0x001Fu32.to_le_bytes());
        bf16[52..54].copy_from_slice(&0xF800u16.to_le_bytes());
        let img16 = dib_bytes_to_rgba(&bf16).expect("decode 16bpp RGB565");
        assert_eq!(img16.get_pixel(0, 0).0, [255, 0, 0, 255]);
        let bmp16 = dib_bytes_to_bmp_file(&bf16).expect("BMP offbits for V1 bitfields");
        assert_eq!(
            u32::from_le_bytes([bmp16[10], bmp16[11], bmp16[12], bmp16[13]]),
            14 + 40 + 12
        );

        // 4) V5 124B + BI_BITFIELDS 32bpp with embedded masks at 40..56
        let mut dibv5 = vec![0u8; 124 + 4];
        dibv5[0..4].copy_from_slice(&124u32.to_le_bytes());
        dibv5[4..8].copy_from_slice(&1i32.to_le_bytes());
        dibv5[8..12].copy_from_slice(&1i32.to_le_bytes());
        dibv5[12..14].copy_from_slice(&1u16.to_le_bytes());
        dibv5[14..16].copy_from_slice(&32u16.to_le_bytes());
        dibv5[16..20].copy_from_slice(&BI_BITFIELDS.to_le_bytes());
        dibv5[40..44].copy_from_slice(&0x00FF_0000u32.to_le_bytes()); // R
        dibv5[44..48].copy_from_slice(&0x0000_FF00u32.to_le_bytes()); // G
        dibv5[48..52].copy_from_slice(&0x0000_00FFu32.to_le_bytes()); // B
        dibv5[52..56].copy_from_slice(&0xFF00_0000u32.to_le_bytes()); // A
        dibv5[124..128].copy_from_slice(&0x8011_2233u32.to_le_bytes()); // A=0x80, R=0x11, G=0x22, B=0x33
        let imgv5 = dib_bytes_to_rgba(&dibv5).expect("decode V5 bitfields");
        assert_eq!(imgv5.get_pixel(0, 0).0, [0x11, 0x22, 0x33, 0x80]);

        // 5) Malformed / truncated / oversized headers rejected cleanly
        assert!(dib_bytes_to_rgba(&[0u8; 12]).is_err());
        assert!(dib_bytes_to_rgba(&dib24[..50]).is_err());
    }

    #[tokio::test]
    async fn http_response_parser_handles_content_length_chunked_and_limits() {
        // Content-Length response
        let raw_cl = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let mut cursor = Cursor::new(&raw_cl[..]);
        let resp = read_http_response(&mut cursor, 1024).await.expect("parse CL");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.content_type.as_deref(), Some("application/json"));
        assert_eq!(resp.body, br#"{"ok":true}"#);

        // Chunked response with chunk extension and trailer
        let raw_chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: ok\r\n\r\n";
        let mut cursor2 = Cursor::new(&raw_chunked[..]);
        let resp2 = read_http_response(&mut cursor2, 1024)
            .await
            .expect("parse chunked");
        assert_eq!(resp2.status, 200);
        assert_eq!(resp2.body, b"hello world");

        // 204 No Content
        let raw_204 = b"HTTP/1.1 204 No Content\r\n\r\n";
        let mut cursor3 = Cursor::new(&raw_204[..]);
        let resp3 = read_http_response(&mut cursor3, 1024).await.expect("parse 204");
        assert_eq!(resp3.status, 204);
        assert!(resp3.body.is_empty());

        // Oversized Content-Length rejected
        let mut cursor4 = Cursor::new(&raw_cl[..]);
        assert!(read_http_response(&mut cursor4, 4).await.is_err());

        // Oversized chunked rejected
        let mut cursor5 = Cursor::new(&raw_chunked[..]);
        assert!(read_http_response(&mut cursor5, 8).await.is_err());
    }

    #[test]
    fn gateway_endpoint_parser_query_encoding_and_pem_parsing() {
        let ep1 = parse_gateway_endpoint("http://127.0.0.1:19800", "/api/v1/remote/signal")
            .expect("local http");
        assert!(!ep1.is_https);
        assert_eq!(ep1.connect_host, "127.0.0.1");
        assert_eq!(ep1.port, 19800);
        assert_eq!(ep1.host_header, "127.0.0.1:19800");
        assert_eq!(ep1.request_target, "/api/v1/remote/signal");

        let ep2 = parse_gateway_endpoint(
            "https://gw.example.com/subpath/",
            "/api/v1/remote/clipboard?device_id=dev-1",
        )
        .expect("https with base path");
        assert!(ep2.is_https);
        assert_eq!(ep2.connect_host, "gw.example.com");
        assert_eq!(ep2.port, 443);
        assert_eq!(ep2.host_header, "gw.example.com");
        assert_eq!(
            ep2.request_target,
            "/subpath/api/v1/remote/clipboard?device_id=dev-1"
        );

        let ep3 = parse_gateway_endpoint("http://[::1]:19800", "/api/v1/remote/signal")
            .expect("ipv6 loopback");
        assert_eq!(ep3.connect_host, "::1");
        assert_eq!(ep3.host_header, "[::1]:19800");

        // Reject public plain HTTP and CRLF injection in path
        assert!(parse_gateway_endpoint("http://gw.example.com", "/api/v1/remote/signal").is_err());
        assert!(
            parse_gateway_endpoint("http://127.0.0.1:19800", "/api\r\nX-Inject: 1").is_err()
        );

        assert_eq!(
            percent_encode_query_value("dev-1 a+b/c&d=e"),
            "dev-1%20a%2Bb%2Fc%26d%3De"
        );

        let pem = "\
-----BEGIN CERTIFICATE-----\n\
AQIDBA==\n\
-----END CERTIFICATE-----\n\
-----BEGIN CERTIFICATE-----\n\
BP//\n\
-----END CERTIFICATE-----\n";
        let ders = parse_pem_certificates(pem);
        assert_eq!(ders.len(), 2);
        assert_eq!(ders[0], vec![1, 2, 3, 4]);
    }

    #[test]
    fn remote_clipboard_meta_parsing_and_anti_loop_guard() {
        // v1.7.7 envelope with text
        let text_json = br#"{"ok":true,"data":{"device_id":"dev-1","origin_device_id":"remote_host","seq":7,"kind":"text","sha256":"aabbcc","text":"hello remote"}}"#;
        let meta = parse_remote_clipboard_meta(text_json).expect("parse text meta");
        assert_eq!(meta.kind, RemoteClipboardKind::Text);
        assert_eq!(meta.seq, 7);
        assert_eq!(meta.origin_device_id.as_deref(), Some("remote_host"));
        assert_eq!(meta.sha256.as_deref(), Some("aabbcc"));
        assert_eq!(meta.text.as_deref(), Some("hello remote"));

        // Legacy gateway without `kind` or `sha256` falls back to Text + computed sha256
        let legacy_json = br#"{"ok":true,"data":{"seq":2,"text":"legacy text"}}"#;
        let legacy = parse_remote_clipboard_meta(legacy_json).expect("parse legacy meta");
        assert_eq!(legacy.kind, RemoteClipboardKind::Text);
        assert_eq!(legacy.sha256, Some(sha256_hex(b"legacy text")));

        // Image metadata envelope
        let img_json = br#"{"ok":true,"data":{"origin_device_id":"remote_host","seq":8,"kind":"image","sha256":"112233","bytes":4096,"mime":"image/png"}}"#;
        let img_meta = parse_remote_clipboard_meta(img_json).expect("parse image meta");
        assert_eq!(img_meta.kind, RemoteClipboardKind::Image);
        assert_eq!(img_meta.bytes, Some(4096));

        // Anti-loop state machine
        let mut guard = ClipboardLoopGuard::default();
        // Seed baseline with initial remote meta -> must NOT overwrite local clipboard on startup
        guard.seed_baseline(10, Some(&meta));
        assert_eq!(guard.last_local_seq(), 10);
        assert!(!guard.should_apply_remote(&meta));

        // Self-origin echo is always ignored
        let self_echo = RemoteClipboardMeta {
            origin_device_id: Some(ORIGIN_DESKTOP_ID.to_string()),
            seq: 9,
            kind: RemoteClipboardKind::Text,
            sha256: Some("999999".to_string()),
            bytes: Some(5),
            mime: None,
            text: Some("hello".to_string()),
            image_url: None,
            image_b64: None,
        };
        assert!(!guard.should_apply_remote(&self_echo));

        // New remote image should be applied
        assert!(guard.should_apply_remote(&img_meta));
        guard.mark_applied_remote(11, img_meta.sha256.clone(), img_meta.seq, Some("rgba_fp_1".to_string()));
        assert!(!guard.should_apply_remote(&img_meta));
        // Even if re-encoded PNG bytes produce a different sha256, identical RGBA pixel hash blocks echo push
        assert!(!guard.should_push_local_image("reencoded_png_sha", "rgba_fp_1"));
        // Distinct new local screenshot is allowed to push
        assert!(guard.should_push_local_image("new_png_sha", "rgba_fp_2"));

        // Local push updates synced sha256 and blocks immediate re-push
        let local_text_sha = sha256_hex(b"local copy");
        assert!(guard.should_push_local_text(&local_text_sha));
        guard.mark_pushed_local(12, local_text_sha.clone(), Some(10), None);
        assert!(!guard.should_push_local_text(&local_text_sha));

        // Failed remote item is remembered so it does not spin
        let bad_meta = RemoteClipboardMeta {
            origin_device_id: Some("remote_host".to_string()),
            seq: 11,
            kind: RemoteClipboardKind::Image,
            sha256: Some("bad_sha".to_string()),
            bytes: Some(128),
            mime: Some("image/jpeg".to_string()),
            text: None,
            image_url: None,
            image_b64: None,
        };
        assert!(guard.should_apply_remote(&bad_meta));
        guard.mark_remote_skipped_or_failed(bad_meta.sha256.clone(), bad_meta.seq);
        assert!(!guard.should_apply_remote(&bad_meta));
    }

    #[tokio::test]
    async fn native_http_client_post_json_roundtrip_over_loopback() {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 1024];
            let header_end = loop {
                if let Some(end) = find_header_end(&req_buf) {
                    break end;
                }
                let n = socket.read(&mut tmp).await.expect("read req head");
                assert!(n > 0, "unexpected EOF reading request headers");
                req_buf.extend_from_slice(&tmp[..n]);
            };
            let head_str = String::from_utf8_lossy(&req_buf[..header_end]).to_string();
            let content_len = head_str
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            while req_buf.len() < header_end + content_len {
                let n = socket.read(&mut tmp).await.expect("read req body");
                assert!(n > 0, "unexpected EOF reading request body");
                req_buf.extend_from_slice(&tmp[..n]);
            }
            let req_text = String::from_utf8_lossy(&req_buf).to_string();
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n15\r\n{\"ok\":true,\"data\":{}}\r\n0\r\n\r\n";
            socket.write_all(resp.as_bytes()).await.expect("write resp");
            let _ = socket.shutdown().await;
            req_text
        });

        let base_url = format!("http://127.0.0.1:{port}");
        let payload = serde_json::json!({
            "action": "heartbeat",
            "device_id": "dev-1",
            "session_id": "sess-1"
        });
        let resp = gateway_post_json(
            &base_url,
            "/api/v1/remote/signal",
            "demo_token_123",
            &payload,
            Duration::from_secs(3),
        )
        .await
        .expect("gateway_post_json succeeds");

        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, br#"{"ok":true,"data":{}}"#);

        let captured = server.await.expect("server task");
        assert!(captured.starts_with("POST /api/v1/remote/signal HTTP/1.1\r\n"));
        assert!(captured.contains("Authorization: Bearer demo_token_123\r\n"));
        assert!(captured.contains("Content-Type: application/json\r\n"));
        assert!(captured.contains("\"action\":\"heartbeat\""));
        assert!(captured.contains(&format!("User-Agent: {HTTP_USER_AGENT}\r\n")));
    }

    fn build_png_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &b in chunk_type.iter().chain(data.iter()) {
            crc ^= u32::from(b);
            for _ in 0..8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        crc ^= 0xFFFF_FFFF;
        let mut out = Vec::with_capacity(12 + data.len());
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        out.extend_from_slice(&crc.to_be_bytes());
        out
    }

    #[test]
    fn u_fffc_text_filtering_png_padding_trim_and_user_agent() {
        assert!(!is_meaningful_clipboard_text(""));
        assert!(!is_meaningful_clipboard_text("   \r\n\t  "));
        assert!(!is_meaningful_clipboard_text("\u{FFFC}"));
        assert!(!is_meaningful_clipboard_text(" \u{FFFC}\r\n\u{FFFC}\t "));
        assert!(is_meaningful_clipboard_text("\u{FFFC}图片说明"));
        assert!(is_meaningful_clipboard_text("  hello  "));

        let mut img = RgbaImage::new(1, 1);
        img.put_pixel(0, 0, image::Rgba([12, 34, 56, 200]));
        let valid_png = encode_rgba_to_png(&img).expect("encode 1x1 PNG");
        let mut padded = valid_png.clone();
        padded.extend_from_slice(&[0u8; 16]);
        assert_eq!(trim_png_trailing_padding(&padded), Some(valid_png.as_slice()));
        assert_eq!(trim_png_trailing_padding(&valid_png[..valid_png.len() - 4]), None);
        assert_eq!(trim_png_trailing_padding(b"not a png payload"), None);

        assert_eq!(
            HTTP_USER_AGENT,
            format!("CatLink-Desktop/{}", env!("CARGO_PKG_VERSION"))
        );
        assert_eq!(REMOTE_POLL_INTERVAL, Duration::from_millis(6_000));
    }

    #[test]
    fn oversized_16mp_dib_and_png_rejected_consistently() {
        assert_eq!(MAX_DIB_PIXELS, 16_000_000);
        assert!(40 + (MAX_DIB_PIXELS as usize) * 4 <= MAX_RAW_DIB_BYTES);

        // 4001x4000 = 16,004,000 px (> 16 MP): rejected in DIB header check before pixel allocation
        let mut oversized_dib = vec![0u8; 40];
        oversized_dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        oversized_dib[4..8].copy_from_slice(&4001i32.to_le_bytes());
        oversized_dib[8..12].copy_from_slice(&4000i32.to_le_bytes());
        oversized_dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        oversized_dib[14..16].copy_from_slice(&32u16.to_le_bytes());
        assert!(parse_dib_header(&oversized_dib).is_err());

        // Minimal PNG with valid IHDR declaring 4001x4000 (> 16 MP): rejected before decoding pixels
        let mut ihdr_data = Vec::with_capacity(13);
        ihdr_data.extend_from_slice(&4001u32.to_be_bytes());
        ihdr_data.extend_from_slice(&4000u32.to_be_bytes());
        ihdr_data.push(8); // bit depth
        ihdr_data.push(6); // RGBA
        ihdr_data.push(0); // compression
        ihdr_data.push(0); // filter
        ihdr_data.push(0); // interlace
        let mut oversized_png = Vec::new();
        oversized_png.extend_from_slice(PNG_MAGIC);
        oversized_png.extend_from_slice(&build_png_chunk(b"IHDR", &ihdr_data));
        oversized_png.extend_from_slice(&build_png_chunk(b"IEND", &[]));
        assert!(decode_png_to_rgba(&oversized_png).is_err());

        // Direct rgba_to_dib32 guard also rejects > 16 MP buffers
        let oversized_rgba = RgbaImage::new(4001, 4000);
        assert!(rgba_to_dib32(&oversized_rgba).is_err());
    }

    #[tokio::test]
    async fn terminal_404_413_errors_prevent_retry_loops_while_503_remains_transient() {
        for status in [404u16, 410, 413, 415, 422] {
            assert!(is_terminal_remote_image_http_status(status));
        }
        for status in [429u16, 500, 502, 503, 504] {
            assert!(!is_terminal_remote_image_http_status(status));
        }

        async fn serve_single_status(status_line: &'static str) -> String {
            let listener = TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("bind mock gateway");
            let port = listener.local_addr().expect("local addr").port();
            tokio::spawn(async move {
                if let Ok((mut socket, _)) = listener.accept().await {
                    let mut tmp = [0u8; 1024];
                    let _ = socket.read(&mut tmp).await;
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.shutdown().await;
                }
            });
            format!("http://127.0.0.1:{port}")
        }

        let cfg_404 = ClipboardSyncConfig {
            gateway_base_url: serve_single_status("404 Not Found").await,
            gateway_token: "tok_test".to_string(),
            device_id: "dev-5g".to_string(),
        };
        let err_404 = fetch_remote_clipboard_image(&cfg_404, None)
            .await
            .expect_err("404 without fallback_b64 must fail permanently");
        assert!(matches!(err_404, RemoteImageFetchError::Permanent(_)));

        // Marking failed remote item stops repeated polling on identical metadata
        let meta_404 = RemoteClipboardMeta {
            origin_device_id: Some("mobile_5g".to_string()),
            seq: 42,
            kind: RemoteClipboardKind::Image,
            sha256: Some("large_5g_img_sha".to_string()),
            bytes: Some(1_500_000),
            mime: Some("image/png".to_string()),
            text: None,
            image_url: None,
            image_b64: None,
        };
        let mut guard = ClipboardLoopGuard::default();
        assert!(guard.should_apply_remote(&meta_404));
        guard.mark_remote_skipped_or_failed(meta_404.sha256.clone(), meta_404.seq);
        assert!(!guard.should_apply_remote(&meta_404));

        // 413 Payload Too Large is also terminal
        let cfg_413 = ClipboardSyncConfig {
            gateway_base_url: serve_single_status("413 Payload Too Large").await,
            gateway_token: "tok_test".to_string(),
            device_id: "dev-5g".to_string(),
        };
        let err_413 = fetch_remote_clipboard_image(&cfg_413, None)
            .await
            .expect_err("413 must fail permanently");
        assert!(matches!(err_413, RemoteImageFetchError::Permanent(_)));

        // 503 Service Unavailable stays transient so next poll/notify can retry
        let cfg_503 = ClipboardSyncConfig {
            gateway_base_url: serve_single_status("503 Service Unavailable").await,
            gateway_token: "tok_test".to_string(),
            device_id: "dev-5g".to_string(),
        };
        let err_503 = fetch_remote_clipboard_image(&cfg_503, None)
            .await
            .expect_err("503 must be transient");
        assert!(matches!(err_503, RemoteImageFetchError::Transient(_)));

        // 404 with valid legacy fallback_b64 succeeds transparently
        let cfg_fb = ClipboardSyncConfig {
            gateway_base_url: serve_single_status("404 Not Found").await,
            gateway_token: "tok_test".to_string(),
            device_id: "dev-legacy".to_string(),
        };
        let decoded = fetch_remote_clipboard_image(&cfg_fb, Some("AQIDBA=="))
            .await
            .expect("404 with valid fallback_b64 must decode");
        assert_eq!(decoded, vec![1, 2, 3, 4]);
    }

    #[test]
    fn loop_guard_busy_retry_push_backoff_and_dual_hash_dedup() {
        let mut guard = ClipboardLoopGuard::default();
        guard.set_last_local_seq(10);

        // Busy contention keeps last_local_seq unchanged for up to 6 consecutive retries
        for _ in 0..MAX_LOCAL_BUSY_RETRIES {
            assert!(!guard.record_local_busy(11));
            assert_eq!(guard.last_local_seq(), 10);
        }
        // Exceeding 6 retries advances last_local_seq to avoid permanent spin
        assert!(guard.record_local_busy(11));
        assert_eq!(guard.last_local_seq(), 11);

        // Transient HTTP push failure retains up to 2 backoff retries before advancing
        let t0 = Instant::now();
        assert!(!guard.record_local_push_failure(12, t0));
        assert_eq!(guard.last_local_seq(), 11);
        assert!(guard.is_local_push_backed_off(12, t0 + Duration::from_millis(200)));
        assert!(!guard.is_local_push_backed_off(12, t0 + Duration::from_millis(900)));
        // Newer local seq (rapid second Ctrl+C) is never blocked by old seq backoff
        assert!(!guard.is_local_push_backed_off(13, t0 + Duration::from_millis(100)));

        let t1 = t0 + Duration::from_millis(900);
        assert!(!guard.record_local_push_failure(12, t1));
        assert_eq!(guard.last_local_seq(), 11);
        assert!(guard.is_local_push_backed_off(12, t1 + Duration::from_millis(500)));

        let t2 = t1 + Duration::from_millis(1_700);
        assert!(guard.record_local_push_failure(12, t2));
        assert_eq!(guard.last_local_seq(), 12);

        // Dual hash anti-loop remembers both actual received sha256 and remote meta sha256
        guard.mark_applied_remote_with_meta(
            15,
            Some("actual_bytes_sha".to_string()),
            Some("meta_declared_sha".to_string()),
            20,
            Some("rgba_pixel_sha".to_string()),
        );
        let repeated_meta = RemoteClipboardMeta {
            origin_device_id: Some("remote_host".to_string()),
            seq: 20,
            kind: RemoteClipboardKind::Image,
            sha256: Some("meta_declared_sha".to_string()),
            bytes: Some(512),
            mime: Some("image/png".to_string()),
            text: None,
            image_url: None,
            image_b64: None,
        };
        assert!(!guard.should_apply_remote(&repeated_meta));
        assert!(!guard.should_push_local_image("actual_bytes_sha", "other_rgba"));
        assert!(!guard.should_push_local_image("meta_declared_sha", "other_rgba"));
    }
}
