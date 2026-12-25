use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, Error as RustlsError, OtherError, SignatureScheme};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::AbortHandle;
use tokio_rustls::TlsConnector;

pub const WIRE_MAGIC: &[u8; 6] = b"CRMT1\0";

pub const FLAG_HIGH_PRIO: u8 = 0x00;
pub const FLAG_VIDEO_DROPPABLE: u8 = 0x01;
pub const FLAG_PING: u8 = 0x80;
pub const FLAG_PONG: u8 = 0x81;

pub const MUX_OP_TCP_OPEN: u8 = 0x01;
pub const MUX_OP_TCP_DATA: u8 = 0x02;
pub const MUX_OP_TCP_CLOSE: u8 = 0x03;
pub const MUX_OP_UDP_DGRAM: u8 = 0x04;

pub const MAX_HANDSHAKE_BYTES: usize = 4_096;
pub const MAX_PING_PAYLOAD_BYTES: usize = 64;
pub const MAX_DATA_FRAME_BYTES: usize = 65_536;
pub const MUX_HEADER_BYTES: usize = 8;
pub const MAX_MUX_BODY_BYTES: usize = MAX_DATA_FRAME_BYTES - MUX_HEADER_BYTES; // 65_528
pub const MAX_UDP_PAYLOAD_BYTES: usize = 65_507;

pub const DEFAULT_RELAY_SNI: &str = "catremote-v1.internal";
pub const DEFAULT_UDP_PORTS: [u16; 5] = [47998, 47999, 48000, 48002, 48010];
pub const CONTROL_TCP_PORT: u16 = 48010;
pub const LOOPBACK_CANDIDATE_START: u8 = 2;
pub const LOOPBACK_CANDIDATE_END: u8 = 20;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_PAIR_TIMEOUT: Duration = Duration::from_secs(30);
const PING_INTERVAL: Duration = Duration::from_secs(15);
const WATCHDOG_DEAD_MS: u64 = 60_000;
const TCP_HALF_CLOSE_LINGER: Duration = Duration::from_secs(2);
const MAX_TCP_STREAMS: usize = 32;
const UDP_PEER_TABLE_CAPACITY: usize = 32;
const HIGH_PRIO_CHANNEL_CAP: usize = 512;
const HIGH_PRIO_MAX_QUEUED_BYTES: usize = 2 * 1024 * 1024; // 2 MiB hard byte cap
const PER_STREAM_DOWNLINK_CAP: usize = 128;
const TLS_READ_BUF_BYTES: usize = 128 * 1024;
const TLS_WRITE_BUF_BYTES: usize = 64 * 1024;
const TLS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const TLS_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(1);
const TLS_WRITE_COALESCE_MAX_FRAMES: usize = 32;
const TLS_WRITE_COALESCE_MAX_BYTES: usize = 32 * 1024;
const UDP_SOCKET_BUF_CANDIDATES: [usize; 4] = [
    4 * 1024 * 1024,
    2 * 1024 * 1024,
    1024 * 1024,
    512 * 1024,
];

#[derive(Debug, Clone)]
pub struct RelayTunnelConfig {
    pub relay_host: String,
    pub relay_port: u16,
    pub relay_sni: String,
    pub relay_cert_sha256: String,
    pub ticket: String,
    pub http_port: u16,
    pub https_port: u16,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct HandshakeReply {
    #[serde(default)]
    pub ok: Option<bool>,
    #[serde(default)]
    pub paired: Option<bool>,
    #[serde(default)]
    pub sid: Option<String>,
    #[serde(default)]
    pub cap_kbps: Option<u32>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
}

impl HandshakeReply {
    pub fn is_ok(&self) -> bool {
        self.ok.unwrap_or(false)
    }

    pub fn is_paired(&self) -> bool {
        self.paired.unwrap_or(false)
    }

    pub fn sid_str(&self) -> &str {
        self.sid.as_deref().unwrap_or("")
    }

    pub fn cap_kbps_or_zero(&self) -> u32 {
        self.cap_kbps.unwrap_or(0)
    }

    pub fn error_code_str(&self) -> &str {
        self.error_code.as_deref().unwrap_or("")
    }

    pub fn error_message_str(&self) -> &str {
        self.error_message.as_deref().unwrap_or("")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayFrame {
    pub flags: u8,
    pub payload: Vec<u8>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MuxFrame {
    pub op: u8,
    pub target_port: u16,
    pub stream_id: u32,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MuxFrameRef<'a> {
    op: u8,
    target_port: u16,
    stream_id: u32,
    body: &'a [u8],
}

enum TcpDownlinkMsg {
    Data(Vec<u8>),
    RemoteEof,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Normalizes a SHA-256 certificate pin string (ignoring ASCII whitespace, colons, and letter case)
/// into its exact 32-byte digest. Empty or malformed pins are always rejected.
pub fn normalize_cert_pin_sha256(raw: &str) -> Result<[u8; 32], String> {
    let mut cleaned = String::with_capacity(64);
    for ch in raw.chars() {
        if ch.is_ascii_whitespace() || ch == ':' {
            continue;
        }
        if !ch.is_ascii_hexdigit() {
            return Err("443 中继证书指纹包含非法非十六进制字符，拒绝连接".to_string());
        }
        cleaned.push(ch.to_ascii_lowercase());
    }
    if cleaned.len() != 64 {
        return Err("缺少有效的 64 位 SHA-256 中继证书指纹，拒绝非钉扎 TLS 连接".to_string());
    }
    let decoded = hex::decode(&cleaned)
        .map_err(|_| "443 中继证书 SHA-256 指纹解码失败，拒绝连接".to_string())?;
    let arr: [u8; 32] = decoded
        .try_into()
        .map_err(|_| "443 中继证书 SHA-256 指纹字节长度无效".to_string())?;
    Ok(arr)
}

/// Constant-time 32-byte equality comparison (no early exit).
pub fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    std::hint::black_box(diff) == 0
}

/// Strictly validates RFC 1035 DNS SNI hostnames (aligned with Android `RemoteTunnelProtocol`).
pub fn is_valid_sni_hostname(sni: &str) -> bool {
    let clean = sni.trim();
    if clean.is_empty() || clean.len() > 253 {
        return false;
    }
    if clean.contains(':') || clean.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return false;
    }
    clean.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn resolve_sni_hostname(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let candidate = if trimmed.is_empty() {
        DEFAULT_RELAY_SNI
    } else {
        trimmed
    };
    if !is_valid_sni_hostname(candidate) {
        return Err(format!("443 中继 SNI 主机名无效：{candidate}"));
    }
    Ok(candidate.to_string())
}

#[derive(Debug)]
struct PinnedLeafCertVerifier {
    expected_sha256: [u8; 32],
    supported_algs: WebPkiSupportedAlgorithms,
}

impl PinnedLeafCertVerifier {
    fn new(expected_sha256: [u8; 32], supported_algs: WebPkiSupportedAlgorithms) -> Self {
        Self {
            expected_sha256,
            supported_algs,
        }
    }

    fn verify_leaf_der(&self, der: &[u8]) -> Result<(), RustlsError> {
        if der.is_empty() {
            return Err(RustlsError::NoCertificatesPresented);
        }
        let actual: [u8; 32] = Sha256::digest(der).into();
        if constant_time_eq_32(&actual, &self.expected_sha256) {
            return Ok(());
        }
        let expected_hex = hex::encode(self.expected_sha256);
        let actual_hex = hex::encode(actual);
        Err(RustlsError::InvalidCertificate(CertificateError::Other(
            OtherError(Arc::new(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "CERT_PIN_MISMATCH: expected={} actual={}",
                    &expected_hex[..12],
                    &actual_hex[..12]
                ),
            ))),
        )))
    }
}

impl ServerCertVerifier for PinnedLeafCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        self.verify_leaf_der(end_entity.as_ref())?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.supported_algs)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.supported_algs)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported_algs.supported_schemes()
    }
}

pub fn build_client_handshake_bytes(ticket: &str) -> Result<Vec<u8>, String> {
    let clean_ticket = ticket.trim();
    if clean_ticket.is_empty() {
        return Err("缺少 443 中继会话票据（ticket）".to_string());
    }
    let body = serde_json::json!({
        "role": "client",
        "ticket": clean_ticket,
    })
    .to_string();
    let body_bytes = body.as_bytes();
    if body_bytes.is_empty() || body_bytes.len() > MAX_HANDSHAKE_BYTES {
        return Err(format!(
            "客户端握手 JSON 长度（{} B）超出上限 {MAX_HANDSHAKE_BYTES} B",
            body_bytes.len()
        ));
    }
    let mut out = Vec::with_capacity(WIRE_MAGIC.len() + 4 + body_bytes.len());
    out.extend_from_slice(WIRE_MAGIC);
    out.extend_from_slice(&(body_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(body_bytes);
    Ok(out)
}

pub fn parse_handshake_reply(json_bytes: &[u8]) -> Result<HandshakeReply, String> {
    serde_json::from_slice::<HandshakeReply>(json_bytes)
        .map_err(|e| format!("解析 443 中继握手响应 JSON 失败：{e}"))
}

pub async fn read_handshake_reply<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<HandshakeReply, String> {
    let mut len_buf = [0u8; 4];
    reader
        .read_exact(&mut len_buf)
        .await
        .map_err(|e| format!("读取 443 中继握手长度头失败：{e}"))?;
    let reply_len = u32::from_be_bytes(len_buf) as usize;
    if reply_len == 0 || reply_len > MAX_HANDSHAKE_BYTES {
        return Err(format!("443 中继握手响应长度非法：{reply_len}"));
    }
    let mut body = vec![0u8; reply_len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("读取 443 中继握手响应体失败：{e}"))?;
    parse_handshake_reply(&body)
}

pub fn encode_relay_frame(flags: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_DATA_FRAME_BYTES {
        return Err(format!(
            "外层中继帧负载（{} B）超出上限 {MAX_DATA_FRAME_BYTES} B",
            payload.len()
        ));
    }
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(flags);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn encode_mux_relay_frame(
    flags: u8,
    op: u8,
    target_port: u16,
    stream_id: u32,
    body: &[u8],
) -> Result<Vec<u8>, String> {
    if target_port == 0 {
        return Err("CRMT-MUX-V1 目标端口不能为 0".to_string());
    }
    if body.len() > MAX_MUX_BODY_BYTES {
        return Err(format!(
            "CRMT-MUX-V1 负载（{} B）超出上限 {MAX_MUX_BODY_BYTES} B",
            body.len()
        ));
    }
    let payload_len = MUX_HEADER_BYTES + body.len();
    let mut out = Vec::with_capacity(5 + payload_len);
    out.push(flags);
    out.extend_from_slice(&(payload_len as u32).to_be_bytes());
    out.push(op);
    out.push(0u8);
    out.extend_from_slice(&target_port.to_be_bytes());
    out.extend_from_slice(&stream_id.to_be_bytes());
    out.extend_from_slice(body);
    Ok(out)
}

#[allow(dead_code)]
pub fn decode_mux_payload(payload: &[u8]) -> Option<MuxFrame> {
    let r = decode_mux_payload_ref(payload)?;
    Some(MuxFrame {
        op: r.op,
        target_port: r.target_port,
        stream_id: r.stream_id,
        body: r.body.to_vec(),
    })
}

fn decode_mux_payload_ref(payload: &[u8]) -> Option<MuxFrameRef<'_>> {
    if payload.len() < MUX_HEADER_BYTES {
        return None;
    }
    let op = payload[0];
    let target_port = u16::from_be_bytes([payload[2], payload[3]]);
    let stream_id = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
    Some(MuxFrameRef {
        op,
        target_port,
        stream_id,
        body: &payload[MUX_HEADER_BYTES..],
    })
}

/// Expands loopback UDP socket SO_RCVBUF / SO_SNDBUF from Windows' default 64 KiB
/// so 2K/120fps IDR keyframe bursts (150-250 packets) never drop silently in kernel buffers.
/// Returns the actual OS-applied `(recv_bytes, send_bytes)` via getsockopt (accounting for
/// silent kernel clamping such as Linux `net.core.rmem_max`).
fn configure_udp_socket_buffers(sock: &UdpSocket) -> (Option<usize>, Option<usize>) {
    let sock_ref = socket2::SockRef::from(sock);
    let mut recv_ok = false;
    let mut send_ok = false;
    for &bytes in &UDP_SOCKET_BUF_CANDIDATES {
        if !recv_ok && sock_ref.set_recv_buffer_size(bytes).is_ok() {
            recv_ok = true;
        }
        if !send_ok && sock_ref.set_send_buffer_size(bytes).is_ok() {
            send_ok = true;
        }
        if recv_ok && send_ok {
            break;
        }
    }
    (
        sock_ref.recv_buffer_size().ok(),
        sock_ref.send_buffer_size().ok(),
    )
}

async fn read_relay_frame_into<R: AsyncRead + Unpin>(
    reader: &mut R,
    payload_buf: &mut Vec<u8>,
) -> io::Result<Option<u8>> {
    let mut first = [0u8; 1];
    match reader.read(&mut first).await? {
        0 => return Ok(None),
        _ => {}
    }
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf).await?;
    let payload_len = u32::from_be_bytes(len_buf) as usize;
    if payload_len > MAX_DATA_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("inbound relay frame length {payload_len} exceeds max {MAX_DATA_FRAME_BYTES}"),
        ));
    }
    payload_buf.resize(payload_len, 0);
    if payload_len > 0 {
        reader.read_exact(payload_buf.as_mut_slice()).await?;
    }
    Ok(Some(first[0]))
}

#[allow(dead_code)]
pub async fn read_relay_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> io::Result<Option<RelayFrame>> {
    let mut payload = Vec::new();
    let Some(flags) = read_relay_frame_into(reader, &mut payload).await? else {
        return Ok(None);
    };
    Ok(Some(RelayFrame { flags, payload }))
}

/// Per-UDP-port bounded LRU peer table mapping local client `SocketAddr` <-> `stream_id`.
#[derive(Debug)]
pub struct UdpPeerTable {
    max_entries: usize,
    addr_to_entry: HashMap<SocketAddr, (u32, u64)>,
    stream_to_addr: HashMap<u32, SocketAddr>,
    next_stream_id: u32,
    touch_seq: u64,
}

impl UdpPeerTable {
    pub fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            addr_to_entry: HashMap::new(),
            stream_to_addr: HashMap::new(),
            next_stream_id: 0,
            touch_seq: 0,
        }
    }

    pub fn get_or_allocate(&mut self, addr: SocketAddr) -> u32 {
        self.touch_seq = self.touch_seq.wrapping_add(1);
        let seq = self.touch_seq;

        if let Some((stream_id, last_seq)) = self.addr_to_entry.get_mut(&addr) {
            *last_seq = seq;
            return *stream_id;
        }

        if self.addr_to_entry.len() >= self.max_entries {
            if let Some(oldest_addr) = self
                .addr_to_entry
                .iter()
                .min_by_key(|(_, (_, seen))| *seen)
                .map(|(k, _)| *k)
            {
                if let Some((evicted_sid, _)) = self.addr_to_entry.remove(&oldest_addr) {
                    self.stream_to_addr.remove(&evicted_sid);
                }
            }
        }

        loop {
            self.next_stream_id = self.next_stream_id.wrapping_add(1);
            if self.next_stream_id == 0 {
                self.next_stream_id = 1;
            }
            if !self.stream_to_addr.contains_key(&self.next_stream_id) {
                break;
            }
        }

        let sid = self.next_stream_id;
        self.addr_to_entry.insert(addr, (sid, seq));
        self.stream_to_addr.insert(sid, addr);
        sid
    }

    pub fn lookup(&mut self, stream_id: u32) -> Option<SocketAddr> {
        let addr = *self.stream_to_addr.get(&stream_id)?;
        self.touch_seq = self.touch_seq.wrapping_add(1);
        if let Some((_, last_seq)) = self.addr_to_entry.get_mut(&addr) {
            *last_seq = self.touch_seq;
        }
        Some(addr)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.addr_to_entry.len()
    }
}

pub fn candidate_loopback_ips() -> Vec<Ipv4Addr> {
    (LOOPBACK_CANDIDATE_START..=LOOPBACK_CANDIDATE_END)
        .map(|last_octet| Ipv4Addr::new(127, 0, 0, last_octet))
        .collect()
}

pub fn dedup_tcp_ports(https_port: u16, http_port: u16) -> Vec<u16> {
    let mut ports = Vec::with_capacity(3);
    for port in [https_port, http_port, CONTROL_TCP_PORT] {
        if port > 0 && !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

async fn bind_loopback_port_set(
    tcp_ports: &[u16],
    udp_ports: &[u16],
) -> Result<(Ipv4Addr, Vec<(u16, TcpListener)>, Vec<(u16, Arc<UdpSocket>)>), String> {
    let mut last_err = String::new();
    for ip in candidate_loopback_ips() {
        let mut bound_tcp = Vec::with_capacity(tcp_ports.len());
        let mut bound_udp = Vec::with_capacity(udp_ports.len());
        let mut ok = true;

        for &port in tcp_ports {
            match TcpListener::bind(SocketAddr::from((ip, port))).await {
                Ok(listener) => bound_tcp.push((port, listener)),
                Err(e) => {
                    last_err = format!("TCP {ip}:{port} -> {e}");
                    ok = false;
                    break;
                }
            }
        }

        if ok {
            for &port in udp_ports {
                match UdpSocket::bind(SocketAddr::from((ip, port))).await {
                    Ok(sock) => {
                        let _ = configure_udp_socket_buffers(&sock);
                        bound_udp.push((port, Arc::new(sock)));
                    }
                    Err(e) => {
                        last_err = format!("UDP {ip}:{port} -> {e}");
                        ok = false;
                        break;
                    }
                }
            }
        }

        if ok {
            return Ok((ip, bound_tcp, bound_udp));
        }
        // Drop partial listeners/sockets on this candidate IP before trying the next one.
        drop(bound_tcp);
        drop(bound_udp);
    }

    Err(format!(
        "本地回环 127.0.0.{LOOPBACK_CANDIDATE_START}..=127.0.0.{LOOPBACK_CANDIDATE_END} 端口组均无法完整绑定（最后错误：{last_err}）"
    ))
}

struct LocalUdpSlot {
    socket: Arc<UdpSocket>,
    peers: StdMutex<UdpPeerTable>,
}

struct StreamCancelOnDrop(watch::Sender<bool>);

impl Drop for StreamCancelOnDrop {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

async fn wait_watch_true_or_closed(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

async fn wait_cancel_signal(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

fn release_queued_bytes(queued_bytes: &AtomicUsize, space_notify: &Notify, len: usize) {
    let mut cur = queued_bytes.load(Ordering::Acquire);
    loop {
        let next = cur.saturating_sub(len);
        match queued_bytes.compare_exchange_weak(
            cur,
            next,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
    space_notify.notify_waiters();
}

#[derive(Clone)]
struct BoundedRelaySender {
    tx: mpsc::Sender<Vec<u8>>,
    queued_bytes: Arc<AtomicUsize>,
    space_notify: Arc<Notify>,
    max_bytes: usize,
}

impl BoundedRelaySender {
    fn new(
        tx: mpsc::Sender<Vec<u8>>,
        queued_bytes: Arc<AtomicUsize>,
        space_notify: Arc<Notify>,
        max_bytes: usize,
    ) -> Self {
        Self {
            tx,
            queued_bytes,
            space_notify,
            max_bytes,
        }
    }

    fn try_reserve_bytes(&self, len: usize) -> bool {
        let mut cur = self.queued_bytes.load(Ordering::Acquire);
        loop {
            if cur > 0 && cur.saturating_add(len) > self.max_bytes {
                return false;
            }
            match self.queued_bytes.compare_exchange_weak(
                cur,
                cur.saturating_add(len),
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(actual) => cur = actual,
            }
        }
    }

    fn try_send(&self, frame: Vec<u8>) -> bool {
        let len = frame.len();
        if !self.try_reserve_bytes(len) {
            return false;
        }
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(_) => {
                release_queued_bytes(&self.queued_bytes, &self.space_notify, len);
                false
            }
        }
    }

    async fn send_cancellable(
        &self,
        frame: Vec<u8>,
        shutdown_rx: &mut watch::Receiver<bool>,
    ) -> Result<(), ()> {
        let len = frame.len();
        loop {
            if *shutdown_rx.borrow_and_update() || self.tx.is_closed() {
                return Err(());
            }
            if self.try_reserve_bytes(len) {
                break;
            }
            let notified = self.space_notify.notified();
            tokio::pin!(notified);
            if self.try_reserve_bytes(len) {
                break;
            }
            tokio::select! {
                biased;
                _ = wait_watch_true_or_closed(shutdown_rx) => return Err(()),
                _ = &mut notified => {}
            }
        }

        let res = tokio::select! {
            biased;
            _ = wait_watch_true_or_closed(shutdown_rx) => Err(()),
            r = self.tx.send(frame) => r.map_err(|_| ()),
        };
        if res.is_err() {
            release_queued_bytes(&self.queued_bytes, &self.space_notify, len);
        }
        res
    }
}

/// Active multiplexed TLS 1.3 443 tunnel handle bound to an available `127.0.0.2..20` IP.
pub struct RelayTunnelHandle {
    bind_ip: String,
    #[allow(dead_code)]
    sid: String,
    cap_kbps: u32,
    closed: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    tcp_streams: Arc<StdMutex<HashMap<u32, mpsc::Sender<TcpDownlinkMsg>>>>,
    abort_handles: Arc<StdMutex<Vec<AbortHandle>>>,
}

impl RelayTunnelHandle {
    pub fn bind_ip(&self) -> &str {
        &self.bind_ip
    }

    #[allow(dead_code)]
    pub fn sid(&self) -> &str {
        &self.sid
    }

    pub fn cap_kbps(&self) -> u32 {
        self.cap_kbps
    }

    #[allow(dead_code)]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Deterministically shuts down all listeners, active TCP/UDP pumps, and the upstream TLS link.
    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.shutdown_tx.send(true);
        if let Ok(mut streams) = self.tcp_streams.lock() {
            streams.clear();
        }
        if let Ok(mut handles) = self.abort_handles.lock() {
            for handle in handles.drain(..) {
                handle.abort();
            }
        }
    }

    pub async fn start(
        config: RelayTunnelConfig,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<Self, String> {
        if *cancel_rx.borrow() {
            return Err("443 中继隧道建立已取消".to_string());
        }

        let relay_host = config.relay_host.trim().to_string();
        if relay_host.is_empty() {
            return Err("缺少 443 中继服务器地址（relay_host）".to_string());
        }
        let relay_port = if config.relay_port == 0 {
            443
        } else {
            config.relay_port
        };
        let sni_host = resolve_sni_hostname(&config.relay_sni)?;
        let expected_pin = normalize_cert_pin_sha256(&config.relay_cert_sha256)?;
        let handshake_bytes = build_client_handshake_bytes(&config.ticket)?;

        let http_port = if config.http_port == 0 {
            47989
        } else {
            config.http_port
        };
        let https_port = if config.https_port == 0 {
            47984
        } else {
            config.https_port
        };

        // 1. Bind local loopback port set (127.0.0.2..=127.0.0.20) BEFORE TLS/CRMT1 handshake
        // so port exhaustion never consumes the one-time relay ticket.
        let tcp_ports = dedup_tcp_ports(https_port, http_port);
        let (bind_ipv4, bound_tcp, bound_udp) =
            bind_loopback_port_set(&tcp_ports, &DEFAULT_UDP_PORTS).await?;
        let bind_ip = bind_ipv4.to_string();

        if *cancel_rx.borrow() {
            return Err("443 中继隧道建立已取消".to_string());
        }

        // 2. Explicit ring CryptoProvider + TLS 1.3 + mandatory leaf cert DER SHA-256 pinning
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let supported_algs = provider.signature_verification_algorithms;
        let verifier = Arc::new(PinnedLeafCertVerifier::new(expected_pin, supported_algs));
        let tls_config = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| format!("初始化 TLS 1.3 配置失败：{e}"))?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();

        let server_name = ServerName::try_from(sni_host.clone())
            .map_err(|e| format!("构造 TLS SNI ({sni_host}) 失败：{e}"))?;

        let tcp_stream = tokio::select! {
            biased;
            _ = wait_cancel_signal(&mut cancel_rx) => {
                return Err("443 中继隧道建立已取消".to_string());
            }
            res = tokio::time::timeout(
                CONNECT_TIMEOUT,
                TcpStream::connect((relay_host.as_str(), relay_port)),
            ) => {
                res.map_err(|_| format!("连接 443 中继节点 {relay_host}:{relay_port} 超时"))?
                    .map_err(|e| format!("连接 443 中继节点 {relay_host}:{relay_port} 失败：{e}"))?
            }
        };
        let _ = tcp_stream.set_nodelay(true);

        let connector = TlsConnector::from(Arc::new(tls_config));
        let mut tls_stream = tokio::select! {
            biased;
            _ = wait_cancel_signal(&mut cancel_rx) => {
                return Err("443 中继隧道建立已取消".to_string());
            }
            res = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp_stream)) => {
                res.map_err(|_| format!("与 443 中继 {relay_host}:{relay_port} TLS 1.3 握手超时"))?
                    .map_err(|e| format!("443 中继 TLS 1.3 钉扎握手失败：{e}"))?
            }
        };

        // Belt-and-suspenders post-handshake constant-time leaf certificate SHA-256 assertion
        {
            let (_, conn) = tls_stream.get_ref();
            let leaf = conn
                .peer_certificates()
                .and_then(|chain| chain.first())
                .ok_or_else(|| "443 中继未提供服务端 X.509 证书，拒绝连接".to_string())?;
            let actual: [u8; 32] = Sha256::digest(leaf.as_ref()).into();
            if !constant_time_eq_32(&actual, &expected_pin) {
                return Err("443 中继握手后二次证书指纹钉扎校验失败".to_string());
            }
        }

        // 3. CRMT1\0 handshake
        tokio::select! {
            biased;
            _ = wait_cancel_signal(&mut cancel_rx) => {
                return Err("443 中继隧道建立已取消".to_string());
            }
            res = async {
                tls_stream
                    .write_all(&handshake_bytes)
                    .await
                    .map_err(|e| format!("发送 CRMT1 握手报文失败：{e}"))?;
                tls_stream
                    .flush()
                    .await
                    .map_err(|e| format!("刷新 CRMT1 握手报文失败：{e}"))?;
                Ok::<(), String>(())
            } => {
                res?;
            }
        }

        let (tls_read, tls_write) = tokio::io::split(tls_stream);
        let mut tls_buf_read = BufReader::with_capacity(TLS_READ_BUF_BYTES, tls_read);

        let reply = tokio::select! {
            biased;
            _ = wait_cancel_signal(&mut cancel_rx) => {
                return Err("443 中继隧道建立已取消".to_string());
            }
            res = tokio::time::timeout(
                HANDSHAKE_PAIR_TIMEOUT,
                read_handshake_reply(&mut tls_buf_read),
            ) => {
                res.map_err(|_| "等待 443 中继与远端主机配对超时（30s）".to_string())??
            }
        };

        if !reply.is_ok() || !reply.is_paired() {
            let reason = if !reply.error_message_str().is_empty() {
                reply.error_message_str().to_string()
            } else if !reply.error_code_str().is_empty() {
                reply.error_code_str().to_string()
            } else {
                "RELAY_REJECTED".to_string()
            };
            return Err(format!("443 中继拒绝建立远控隧道：{reason}"));
        }

        // 4. Wire up full-duplex async mux pipelines
        let closed = Arc::new(AtomicBool::new(false));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (high_tx_raw, mut high_rx) = mpsc::channel::<Vec<u8>>(HIGH_PRIO_CHANNEL_CAP);
        let high_queued_bytes = Arc::new(AtomicUsize::new(0));
        let high_space_notify = Arc::new(Notify::new());
        let high_tx = BoundedRelaySender::new(
            high_tx_raw,
            Arc::clone(&high_queued_bytes),
            Arc::clone(&high_space_notify),
            HIGH_PRIO_MAX_QUEUED_BYTES,
        );

        let tcp_streams: Arc<StdMutex<HashMap<u32, mpsc::Sender<TcpDownlinkMsg>>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        let next_tcp_stream_id = Arc::new(AtomicU32::new(1));
        let last_inbound_ms = Arc::new(AtomicU64::new(now_epoch_ms()));
        let pending_pings: Arc<StdMutex<HashMap<String, Instant>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        let abort_handles: Arc<StdMutex<Vec<AbortHandle>>> = Arc::new(StdMutex::new(Vec::new()));

        let mut udp_map: HashMap<u16, Arc<LocalUdpSlot>> = HashMap::with_capacity(bound_udp.len());
        for (port, sock) in bound_udp {
            udp_map.insert(
                port,
                Arc::new(LocalUdpSlot {
                    socket: sock,
                    peers: StdMutex::new(UdpPeerTable::new(UDP_PEER_TABLE_CAPACITY)),
                }),
            );
        }
        let udp_slots = Arc::new(udp_map);

        let register_handle = |handles: &Arc<StdMutex<Vec<AbortHandle>>>, h: AbortHandle| {
            if let Ok(mut list) = handles.lock() {
                if list.len() >= 64 {
                    list.retain(|item| !item.is_finished());
                }
                list.push(h);
            }
        };

        // 4a. Relay TLS writer task (client -> host frames are all high-priority: TCP, UDP input/probes, PING/PONG)
        {
            let mut tls_writer = BufWriter::with_capacity(TLS_WRITE_BUF_BYTES, tls_write);
            let mut writer_shutdown = shutdown_rx.clone();
            let writer_closed = Arc::clone(&closed);
            let writer_shutdown_tx = shutdown_tx.clone();
            let writer_queued_bytes = Arc::clone(&high_queued_bytes);
            let writer_space_notify = Arc::clone(&high_space_notify);
            let jh = tokio::spawn(async move {
                loop {
                    if *writer_shutdown.borrow_and_update() {
                        break;
                    }
                    let frame = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut writer_shutdown) => break,
                        maybe_high = high_rx.recv() => {
                            match maybe_high {
                                Some(buf) => buf,
                                None => break,
                            }
                        }
                    };
                    let mut batch_bytes = frame.len();
                    release_queued_bytes(&writer_queued_bytes, &writer_space_notify, frame.len());

                    let write_first_ok = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut writer_shutdown) => false,
                        res = tokio::time::timeout(TLS_WRITE_TIMEOUT, tls_writer.write_all(&frame)) => {
                            matches!(res, Ok(Ok(())))
                        }
                    };
                    if !write_first_ok {
                        break;
                    }
                    // Coalesce immediately-ready high-priority frames into one buffered TLS flush
                    let mut write_failed = false;
                    for _ in 1..TLS_WRITE_COALESCE_MAX_FRAMES {
                        if batch_bytes >= TLS_WRITE_COALESCE_MAX_BYTES {
                            break;
                        }
                        match high_rx.try_recv() {
                            Ok(extra) => {
                                batch_bytes = batch_bytes.saturating_add(extra.len());
                                release_queued_bytes(
                                    &writer_queued_bytes,
                                    &writer_space_notify,
                                    extra.len(),
                                );
                                let extra_ok = tokio::select! {
                                    biased;
                                    _ = wait_watch_true_or_closed(&mut writer_shutdown) => false,
                                    res = tokio::time::timeout(TLS_WRITE_TIMEOUT, tls_writer.write_all(&extra)) => {
                                        matches!(res, Ok(Ok(())))
                                    }
                                };
                                if !extra_ok {
                                    write_failed = true;
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    if write_failed {
                        break;
                    }
                    let flush_ok = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut writer_shutdown) => false,
                        res = tokio::time::timeout(TLS_WRITE_TIMEOUT, tls_writer.flush()) => {
                            matches!(res, Ok(Ok(())))
                        }
                    };
                    if !flush_ok {
                        break;
                    }
                }
                writer_closed.store(true, Ordering::SeqCst);
                let _ = writer_shutdown_tx.send(true);
                high_rx.close();
                while high_rx.recv().await.is_some() {}
                writer_queued_bytes.store(0, Ordering::Release);
                writer_space_notify.notify_waiters();
                let _ = tokio::time::timeout(TLS_SHUTDOWN_TIMEOUT, tls_writer.shutdown()).await;
            });
            register_handle(&abort_handles, jh.abort_handle());
        }

        // 4b. Relay TLS reader task
        {
            let mut reader_shutdown = shutdown_rx.clone();
            let reader_closed = Arc::clone(&closed);
            let reader_shutdown_tx = shutdown_tx.clone();
            let reader_high_tx = high_tx.clone();
            let reader_tcp_streams = Arc::clone(&tcp_streams);
            let reader_udp_slots = Arc::clone(&udp_slots);
            let reader_last_inbound = Arc::clone(&last_inbound_ms);
            let reader_pending_pings = Arc::clone(&pending_pings);

            let jh = tokio::spawn(async move {
                let mut payload_buf: Vec<u8> = Vec::with_capacity(2048);
                loop {
                    if *reader_shutdown.borrow_and_update() {
                        break;
                    }
                    let frame_res = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut reader_shutdown) => break,
                        res = read_relay_frame_into(&mut tls_buf_read, &mut payload_buf) => res,
                    };

                    let flags = match frame_res {
                        Ok(Some(f)) => f,
                        Ok(None) | Err(_) => break,
                    };

                    reader_last_inbound.store(now_epoch_ms(), Ordering::Relaxed);

                    match flags {
                        FLAG_PING => {
                            if payload_buf.len() <= MAX_PING_PAYLOAD_BYTES {
                                if let Ok(pong) = encode_relay_frame(FLAG_PONG, &payload_buf) {
                                    let _ = reader_high_tx.try_send(pong);
                                }
                            }
                        }
                        FLAG_PONG => {
                            if let Ok(key) = std::str::from_utf8(&payload_buf) {
                                if let Ok(mut map) = reader_pending_pings.lock() {
                                    let _ = map.remove(key);
                                }
                            }
                        }
                        FLAG_HIGH_PRIO | FLAG_VIDEO_DROPPABLE => {
                            let Some(mux) = decode_mux_payload_ref(&payload_buf) else {
                                continue;
                            };
                            match mux.op {
                                MUX_OP_TCP_DATA => {
                                    if mux.body.is_empty() {
                                        continue;
                                    }
                                    let tx_opt = reader_tcp_streams
                                        .lock()
                                        .ok()
                                        .and_then(|m| m.get(&mux.stream_id).cloned());
                                    if let Some(tx) = tx_opt {
                                        if tx.try_send(TcpDownlinkMsg::Data(mux.body.to_vec())).is_err() {
                                            // Slow/closed local TCP stream: drop and notify remote without stalling reader
                                            if let Ok(mut m) = reader_tcp_streams.lock() {
                                                m.remove(&mux.stream_id);
                                            }
                                            if let Ok(close_frame) = encode_mux_relay_frame(
                                                FLAG_HIGH_PRIO,
                                                MUX_OP_TCP_CLOSE,
                                                mux.target_port,
                                                mux.stream_id,
                                                &[],
                                            ) {
                                                let _ = reader_high_tx.try_send(close_frame);
                                            }
                                        }
                                    }
                                }
                                MUX_OP_TCP_CLOSE => {
                                    let tx_opt = reader_tcp_streams
                                        .lock()
                                        .ok()
                                        .and_then(|m| m.get(&mux.stream_id).cloned());
                                    if let Some(tx) = tx_opt {
                                        if tx.try_send(TcpDownlinkMsg::RemoteEof).is_err() {
                                            if let Ok(mut m) = reader_tcp_streams.lock() {
                                                m.remove(&mux.stream_id);
                                            }
                                        }
                                    }
                                }
                                MUX_OP_UDP_DGRAM => {
                                    if mux.body.is_empty()
                                        || mux.body.len() > MAX_UDP_PAYLOAD_BYTES
                                    {
                                        continue;
                                    }
                                    if let Some(slot) = reader_udp_slots.get(&mux.target_port) {
                                        let peer_opt = slot
                                            .peers
                                            .lock()
                                            .ok()
                                            .and_then(|mut tbl| tbl.lookup(mux.stream_id));
                                        if let Some(peer_addr) = peer_opt {
                                            let _ = slot.socket.send_to(mux.body, peer_addr).await;
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }

                reader_closed.store(true, Ordering::SeqCst);
                let _ = reader_shutdown_tx.send(true);
            });
            register_handle(&abort_handles, jh.abort_handle());
        }

        // 4c. 15s keepalive PING + 60s silent watchdog task
        {
            let mut ka_shutdown = shutdown_rx.clone();
            let ka_closed = Arc::clone(&closed);
            let ka_shutdown_tx = shutdown_tx.clone();
            let ka_high_tx = high_tx.clone();
            let ka_last_inbound = Arc::clone(&last_inbound_ms);
            let ka_pending_pings = Arc::clone(&pending_pings);

            let jh = tokio::spawn(async move {
                let mut seq: u64 = 0;
                let mut ticker = tokio::time::interval_at(
                    tokio::time::Instant::now() + PING_INTERVAL,
                    PING_INTERVAL,
                );
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

                loop {
                    if *ka_shutdown.borrow_and_update() {
                        break;
                    }
                    tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut ka_shutdown) => break,
                        _ = ticker.tick() => {
                            if ka_closed.load(Ordering::SeqCst) {
                                break;
                            }
                            let silent_ms = now_epoch_ms()
                                .saturating_sub(ka_last_inbound.load(Ordering::Relaxed));
                            if silent_ms > WATCHDOG_DEAD_MS {
                                ka_closed.store(true, Ordering::SeqCst);
                                let _ = ka_shutdown_tx.send(true);
                                break;
                            }
                            seq = seq.wrapping_add(1);
                            let key = format!("p{seq}");
                            if let Ok(mut map) = ka_pending_pings.lock() {
                                if map.len() >= 8 {
                                    map.clear();
                                }
                                map.insert(key.clone(), Instant::now());
                            }
                            if let Ok(ping_frame) = encode_relay_frame(FLAG_PING, key.as_bytes()) {
                                let _ = ka_high_tx.try_send(ping_frame);
                            }
                        }
                    }
                }
            });
            register_handle(&abort_handles, jh.abort_handle());
        }

        // 4d. Local loopback TCP acceptors
        for (target_port, listener) in bound_tcp {
            let mut acc_shutdown = shutdown_rx.clone();
            let acc_closed = Arc::clone(&closed);
            let acc_high_tx = high_tx.clone();
            let acc_streams = Arc::clone(&tcp_streams);
            let acc_next_sid = Arc::clone(&next_tcp_stream_id);
            let acc_handles = Arc::clone(&abort_handles);

            let jh = tokio::spawn(async move {
                loop {
                    if *acc_shutdown.borrow_and_update() {
                        break;
                    }
                    let accept_res = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut acc_shutdown) => break,
                        res = listener.accept() => res,
                    };

                    let (client_sock, _) = match accept_res {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    if acc_closed.load(Ordering::SeqCst) {
                        drop(client_sock);
                        break;
                    }
                    let _ = client_sock.set_nodelay(true);

                    let stream_id = allocate_tcp_stream_id(&acc_next_sid);
                    let (down_tx, mut down_rx) =
                        mpsc::channel::<TcpDownlinkMsg>(PER_STREAM_DOWNLINK_CAP);
                    let accepted = {
                        let Ok(mut map) = acc_streams.lock() else {
                            drop(client_sock);
                            continue;
                        };
                        if map.len() >= MAX_TCP_STREAMS {
                            false
                        } else {
                            map.insert(stream_id, down_tx);
                            true
                        }
                    };
                    if !accepted {
                        drop(client_sock);
                        continue;
                    }

                    if let Ok(open_frame) = encode_mux_relay_frame(
                        FLAG_HIGH_PRIO,
                        MUX_OP_TCP_OPEN,
                        target_port,
                        stream_id,
                        &[],
                    ) {
                        if acc_high_tx
                            .send_cancellable(open_frame, &mut acc_shutdown)
                            .await
                            .is_err()
                        {
                            if let Ok(mut map) = acc_streams.lock() {
                                map.remove(&stream_id);
                            }
                            drop(client_sock);
                            break;
                        }
                    }

                    let (mut local_read, mut local_write) = client_sock.into_split();
                    let remote_half_closed = Arc::new(AtomicBool::new(false));
                    let (stream_cancel_tx, stream_cancel_rx) = watch::channel(false);

                    // Uplink: local loopback TCP -> 443 relay
                    {
                        let mut up_shutdown = acc_shutdown.clone();
                        let mut up_stream_cancel = stream_cancel_rx.clone();
                        let up_cancel_guard = StreamCancelOnDrop(stream_cancel_tx.clone());
                        let up_high_tx = acc_high_tx.clone();
                        let up_streams = Arc::clone(&acc_streams);
                        let up_remote_hc = Arc::clone(&remote_half_closed);

                        let up_jh = tokio::spawn(async move {
                            let _stream_cancel_on_exit = up_cancel_guard;
                            let mut buf = vec![0u8; 16_384];
                            let mut abnormal = false;
                            loop {
                                if *up_shutdown.borrow_and_update()
                                    || *up_stream_cancel.borrow_and_update()
                                {
                                    abnormal = true;
                                    break;
                                }
                                let read_res = tokio::select! {
                                    biased;
                                    _ = wait_watch_true_or_closed(&mut up_shutdown) => {
                                        abnormal = true;
                                        break;
                                    }
                                    _ = wait_watch_true_or_closed(&mut up_stream_cancel) => {
                                        abnormal = true;
                                        break;
                                    }
                                    res = local_read.read(&mut buf) => res,
                                };
                                match read_res {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        if let Ok(data_frame) = encode_mux_relay_frame(
                                            FLAG_HIGH_PRIO,
                                            MUX_OP_TCP_DATA,
                                            target_port,
                                            stream_id,
                                            &buf[..n],
                                        ) {
                                            let send_res = tokio::select! {
                                                biased;
                                                _ = wait_watch_true_or_closed(&mut up_stream_cancel) => Err(()),
                                                r = up_high_tx.send_cancellable(data_frame, &mut up_shutdown) => r,
                                            };
                                            if send_res.is_err() {
                                                abnormal = true;
                                                break;
                                            }
                                        }
                                    }
                                    Err(_) => {
                                        abnormal = true;
                                        break;
                                    }
                                }
                            }

                            if !up_remote_hc.load(Ordering::SeqCst) {
                                if let Ok(close_frame) = encode_mux_relay_frame(
                                    FLAG_HIGH_PRIO,
                                    MUX_OP_TCP_CLOSE,
                                    target_port,
                                    stream_id,
                                    &[],
                                ) {
                                    let _ = up_high_tx.try_send(close_frame);
                                }
                            }

                            if !abnormal && !up_remote_hc.load(Ordering::SeqCst) {
                                // Allow response tail to finish draining unless peer/downlink finishes earlier
                                tokio::select! {
                                    biased;
                                    _ = wait_watch_true_or_closed(&mut up_shutdown) => {}
                                    _ = wait_watch_true_or_closed(&mut up_stream_cancel) => {}
                                    _ = tokio::time::sleep(TCP_HALF_CLOSE_LINGER) => {}
                                }
                            }
                            if let Ok(mut map) = up_streams.lock() {
                                map.remove(&stream_id);
                            }
                        });
                        if let Ok(mut list) = acc_handles.lock() {
                            if list.len() >= 64 {
                                list.retain(|item| !item.is_finished());
                            }
                            list.push(up_jh.abort_handle());
                        }
                    }

                    // Downlink: 443 relay -> local loopback TCP
                    {
                        let mut dn_shutdown = acc_shutdown.clone();
                        let mut dn_stream_cancel = stream_cancel_rx;
                        let dn_cancel_guard = StreamCancelOnDrop(stream_cancel_tx);
                        let dn_high_tx = acc_high_tx.clone();
                        let dn_streams = Arc::clone(&acc_streams);
                        let dn_remote_hc = Arc::clone(&remote_half_closed);

                        let dn_jh = tokio::spawn(async move {
                            let _stream_cancel_on_exit = dn_cancel_guard;
                            loop {
                                if *dn_shutdown.borrow_and_update()
                                    || *dn_stream_cancel.borrow_and_update()
                                {
                                    break;
                                }
                                let msg_opt = tokio::select! {
                                    biased;
                                    _ = wait_watch_true_or_closed(&mut dn_shutdown) => break,
                                    _ = wait_watch_true_or_closed(&mut dn_stream_cancel) => break,
                                    msg = down_rx.recv() => msg,
                                };
                                match msg_opt {
                                    Some(TcpDownlinkMsg::Data(chunk)) => {
                                        if local_write.write_all(&chunk).await.is_err() {
                                            if !dn_remote_hc.load(Ordering::SeqCst) {
                                                if let Ok(close_frame) = encode_mux_relay_frame(
                                                    FLAG_HIGH_PRIO,
                                                    MUX_OP_TCP_CLOSE,
                                                    target_port,
                                                    stream_id,
                                                    &[],
                                                ) {
                                                    let _ = dn_high_tx.try_send(close_frame);
                                                }
                                            }
                                            break;
                                        }
                                    }
                                    Some(TcpDownlinkMsg::RemoteEof) => {
                                        dn_remote_hc.store(true, Ordering::SeqCst);
                                        let _ = local_write.flush().await;
                                        let _ = local_write.shutdown().await;
                                        break;
                                    }
                                    None => break,
                                }
                            }
                            if let Ok(mut map) = dn_streams.lock() {
                                map.remove(&stream_id);
                            }
                        });
                        if let Ok(mut list) = acc_handles.lock() {
                            if list.len() >= 64 {
                                list.retain(|item| !item.is_finished());
                            }
                            list.push(dn_jh.abort_handle());
                        }
                    }
                }
            });
            register_handle(&abort_handles, jh.abort_handle());
        }

        // 4e. Local loopback UDP pumps (client -> host always FLAG_HIGH_PRIO 0x00)
        for (&target_port, slot) in udp_slots.iter() {
            let mut udp_shutdown = shutdown_rx.clone();
            let udp_closed = Arc::clone(&closed);
            let udp_high_tx = high_tx.clone();
            let udp_slot = Arc::clone(slot);

            let jh = tokio::spawn(async move {
                let mut buf = vec![0u8; MAX_UDP_PAYLOAD_BYTES + 1];
                loop {
                    if *udp_shutdown.borrow_and_update() {
                        break;
                    }
                    let recv_res = tokio::select! {
                        biased;
                        _ = wait_watch_true_or_closed(&mut udp_shutdown) => break,
                        res = udp_slot.socket.recv_from(&mut buf) => res,
                    };

                    let (n, peer_addr) = match recv_res {
                        Ok(pair) => pair,
                        Err(err) => {
                            if udp_closed.load(Ordering::SeqCst) {
                                break;
                            }
                            match err.kind() {
                                io::ErrorKind::ConnectionReset
                                | io::ErrorKind::Interrupted
                                | io::ErrorKind::WouldBlock => continue,
                                _ => {
                                    tokio::time::sleep(Duration::from_millis(20)).await;
                                    continue;
                                }
                            }
                        }
                    };
                    if n == 0 || n > MAX_UDP_PAYLOAD_BYTES {
                        continue;
                    }
                    let stream_id = match udp_slot.peers.lock() {
                        Ok(mut tbl) => tbl.get_or_allocate(peer_addr),
                        Err(_) => continue,
                    };
                    if let Ok(frame) = encode_mux_relay_frame(
                        FLAG_HIGH_PRIO,
                        MUX_OP_UDP_DGRAM,
                        target_port,
                        stream_id,
                        &buf[..n],
                    ) {
                        if udp_high_tx
                            .send_cancellable(frame, &mut udp_shutdown)
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            });
            register_handle(&abort_handles, jh.abort_handle());
        }

        Ok(Self {
            bind_ip,
            sid: reply.sid_str().to_string(),
            cap_kbps: reply.cap_kbps_or_zero(),
            closed,
            shutdown_tx,
            tcp_streams,
            abort_handles,
        })
    }
}

impl Drop for RelayTunnelHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn allocate_tcp_stream_id(counter: &AtomicU32) -> u32 {
    loop {
        let cur = counter.load(Ordering::Relaxed);
        let next = if cur == u32::MAX || cur == 0 {
            1
        } else {
            cur + 1
        };
        if counter
            .compare_exchange(cur, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn cert_pin_normalization_and_constant_time_verification() {
        let raw_cert = b"fake-x509-leaf-certificate-der-bytes-for-catlink";
        let expected_digest: [u8; 32] = Sha256::digest(raw_cert).into();
        let hex_lower = hex::encode(expected_digest);

        // Colons, spaces, uppercase should normalize to the exact 32-byte digest
        let spaced_colon_upper = hex_lower
            .as_bytes()
            .chunks(2)
            .map(|c| std::str::from_utf8(c).unwrap().to_ascii_uppercase())
            .collect::<Vec<_>>()
            .join(" : ");

        let parsed_clean = normalize_cert_pin_sha256(&hex_lower).expect("plain hex must pass");
        let parsed_fancy =
            normalize_cert_pin_sha256(&spaced_colon_upper).expect("colon/space/upper must pass");
        assert!(constant_time_eq_32(&parsed_clean, &expected_digest));
        assert!(constant_time_eq_32(&parsed_fancy, &expected_digest));

        // Empty, short, non-hex, wrong length must be rejected
        assert!(normalize_cert_pin_sha256("").is_err());
        assert!(normalize_cert_pin_sha256("   :::  ").is_err());
        assert!(normalize_cert_pin_sha256("abcd").is_err());
        assert!(normalize_cert_pin_sha256(&"g".repeat(64)).is_err());
        assert!(normalize_cert_pin_sha256(&format!("{hex_lower}00")).is_err());

        // Verifier accepts matching DER and rejects mismatched/empty DER
        let provider = rustls::crypto::ring::default_provider();
        let verifier =
            PinnedLeafCertVerifier::new(parsed_fancy, provider.signature_verification_algorithms);
        assert!(verifier.verify_leaf_der(raw_cert).is_ok());
        assert!(verifier.verify_leaf_der(b"tampered-cert-bytes").is_err());
        assert!(verifier.verify_leaf_der(&[]).is_err());
    }

    #[test]
    fn handshake_bytes_and_reply_roundtrip() {
        let bytes = build_client_handshake_bytes("ticket_abc_123").expect("handshake build");
        assert_eq!(&bytes[..6], b"CRMT1\0");
        let json_len = u32::from_be_bytes([bytes[6], bytes[7], bytes[8], bytes[9]]) as usize;
        assert_eq!(bytes.len(), 10 + json_len);
        let parsed: serde_json::Value = serde_json::from_slice(&bytes[10..]).unwrap();
        assert_eq!(parsed["role"], "client");
        assert_eq!(parsed["ticket"], "ticket_abc_123");

        assert!(build_client_handshake_bytes("   ").is_err());

        let reply = parse_handshake_reply(
            br#"{"ok":true,"paired":true,"sid":"sid_42","cap_kbps":45000}"#,
        )
        .expect("reply json");
        assert!(reply.is_ok());
        assert!(reply.is_paired());
        assert_eq!(reply.sid_str(), "sid_42");
        assert_eq!(reply.cap_kbps_or_zero(), 45_000);

        // Explicit JSON nulls from relay must deserialize safely without error
        let nullable_reply = parse_handshake_reply(
            br#"{"ok":true,"paired":true,"sid":null,"cap_kbps":null,"error_code":null,"error_message":null}"#,
        )
        .expect("reply with explicit nulls must deserialize");
        assert!(nullable_reply.is_ok());
        assert!(nullable_reply.is_paired());
        assert_eq!(nullable_reply.sid_str(), "");
        assert_eq!(nullable_reply.cap_kbps_or_zero(), 0);
        assert_eq!(nullable_reply.error_code_str(), "");
        assert_eq!(nullable_reply.error_message_str(), "");

        let rejected_nulls = parse_handshake_reply(
            br#"{"ok":null,"paired":null,"error_code":"TICKET_EXPIRED","error_message":null}"#,
        )
        .expect("rejected reply with nulls must deserialize");
        assert!(!rejected_nulls.is_ok());
        assert!(!rejected_nulls.is_paired());
        assert_eq!(rejected_nulls.error_code_str(), "TICKET_EXPIRED");
    }

    #[tokio::test]
    async fn bounded_relay_sender_enforces_byte_watermark_and_backpressure() {
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let notify = Arc::new(Notify::new());
        let sender = BoundedRelaySender::new(tx, Arc::clone(&queued_bytes), Arc::clone(&notify), 1024);

        assert!(sender.try_send(vec![1u8; 600]));
        assert_eq!(queued_bytes.load(Ordering::Acquire), 600);
        // Second 600B frame exceeds 1024B cap so non-blocking try_send rejects without leaking counter
        assert!(!sender.try_send(vec![2u8; 600]));
        assert_eq!(queued_bytes.load(Ordering::Acquire), 600);

        // Async send blocks until consumer drains and releases bytes
        let (_shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let sender_bg = sender.clone();
        let bg = tokio::spawn(async move {
            sender_bg
                .send_cancellable(vec![3u8; 600], &mut shutdown_rx)
                .await
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!bg.is_finished());

        let first = rx.recv().await.expect("first frame");
        release_queued_bytes(&queued_bytes, &notify, first.len());

        bg.await.expect("join").expect("send should resume after drain");
        assert_eq!(queued_bytes.load(Ordering::Acquire), 600);
        let second = rx.recv().await.expect("second frame");
        assert_eq!(second.len(), 600);
        release_queued_bytes(&queued_bytes, &notify, second.len());
        assert_eq!(queued_bytes.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn relay_and_mux_frame_roundtrip_matches_wire_layout() {
        let body = b"hello-apollo-stream";
        let wire = encode_mux_relay_frame(
            FLAG_HIGH_PRIO,
            MUX_OP_UDP_DGRAM,
            47998,
            0x0102_0304,
            body,
        )
        .expect("encode mux relay frame");

        // Verify exact byte-for-byte wire offsets matching RemoteTunnelProtocol.kt:
        // [0]=flags, [1..5]=len, [5]=op, [6]=0, [7..9]=port_be, [9..13]=sid_be, [13..]=body
        assert_eq!(wire[0], FLAG_HIGH_PRIO);
        assert_eq!(
            u32::from_be_bytes([wire[1], wire[2], wire[3], wire[4]]) as usize,
            MUX_HEADER_BYTES + body.len()
        );
        assert_eq!(wire[5], MUX_OP_UDP_DGRAM);
        assert_eq!(wire[6], 0u8);
        assert_eq!(u16::from_be_bytes([wire[7], wire[8]]), 47998);
        assert_eq!(
            u32::from_be_bytes([wire[9], wire[10], wire[11], wire[12]]),
            0x0102_0304
        );
        assert_eq!(&wire[13..], body);

        let mut cursor = Cursor::new(wire);
        let decoded_outer = read_relay_frame(&mut cursor)
            .await
            .expect("read frame")
            .expect("some frame");
        assert_eq!(decoded_outer.flags, FLAG_HIGH_PRIO);

        let decoded_mux =
            decode_mux_payload(&decoded_outer.payload).expect("decode mux payload");
        assert_eq!(decoded_mux.op, MUX_OP_UDP_DGRAM);
        assert_eq!(decoded_mux.target_port, 47998);
        assert_eq!(decoded_mux.stream_id, 0x0102_0304);
        assert_eq!(decoded_mux.body, body);

        // Clean EOF returns Ok(None)
        assert!(read_relay_frame(&mut cursor).await.unwrap().is_none());

        // Oversized payload is rejected
        assert!(encode_relay_frame(FLAG_HIGH_PRIO, &vec![0u8; MAX_DATA_FRAME_BYTES + 1]).is_err());
        assert!(
            encode_mux_relay_frame(
                FLAG_HIGH_PRIO,
                MUX_OP_TCP_DATA,
                47989,
                1,
                &vec![0u8; MAX_MUX_BODY_BYTES + 1]
            )
            .is_err()
        );
    }

    #[test]
    fn loopback_candidates_dedup_ports_and_sni_validation() {
        let ips = candidate_loopback_ips();
        assert_eq!(ips.len(), 19);
        assert_eq!(ips.first(), Some(&Ipv4Addr::new(127, 0, 0, 2)));
        assert_eq!(ips.last(), Some(&Ipv4Addr::new(127, 0, 0, 20)));
        assert!(!ips.contains(&Ipv4Addr::new(127, 0, 0, 1)));

        assert_eq!(dedup_tcp_ports(47984, 47989), vec![47984, 47989, 48010]);
        assert_eq!(dedup_tcp_ports(48010, 47989), vec![48010, 47989]);

        assert_eq!(
            resolve_sni_hostname("").unwrap(),
            DEFAULT_RELAY_SNI.to_string()
        );
        assert_eq!(
            resolve_sni_hostname("relay-1.example.internal").unwrap(),
            "relay-1.example.internal"
        );
        assert!(resolve_sni_hostname("203.0.113.10").is_err());
        assert!(resolve_sni_hostname("-bad.example.com").is_err());
    }

    #[test]
    fn udp_peer_table_enforces_lru_capacity_32() {
        let mut tbl = UdpPeerTable::new(32);
        let first_addr: SocketAddr = SocketAddr::from((Ipv4Addr::new(127, 0, 0, 2), 50000));
        let first_sid = tbl.get_or_allocate(first_addr);
        assert_eq!(tbl.get_or_allocate(first_addr), first_sid);

        for offset in 1..32u16 {
            let addr = SocketAddr::from((Ipv4Addr::new(127, 0, 0, 2), 50000 + offset));
            tbl.get_or_allocate(addr);
        }
        assert_eq!(tbl.len(), 32);

        // Touch first_addr so entry at 50001 becomes LRU
        assert_eq!(tbl.lookup(first_sid), Some(first_addr));

        // Insert 33rd peer -> evicts 50001, keeps first_addr
        let extra = SocketAddr::from((Ipv4Addr::new(127, 0, 0, 2), 51000));
        let extra_sid = tbl.get_or_allocate(extra);
        assert_eq!(tbl.len(), 32);
        assert_eq!(tbl.lookup(first_sid), Some(first_addr));
        assert_eq!(tbl.lookup(extra_sid), Some(extra));
        // Second entry (stream_id = 2) was LRU and must be evicted
        assert_eq!(tbl.lookup(2), None);
    }

    #[tokio::test]
    async fn udp_loopback_buffers_expand_and_sustain_200_packet_idr_burst_without_loss() {
        let sender = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("bind sender");
        let receiver = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("bind receiver");

        let (s_rx, s_tx) = configure_udp_socket_buffers(&sender);
        let (r_rx, r_tx) = configure_udp_socket_buffers(&receiver);
        let min_expected = if cfg!(windows) {
            512 * 1024
        } else {
            128 * 1024
        };
        assert!(
            s_rx.unwrap_or(0) >= min_expected && s_tx.unwrap_or(0) >= min_expected,
            "sender UDP buffers below floor: rx={s_rx:?} tx={s_tx:?}"
        );
        assert!(
            r_rx.unwrap_or(0) >= min_expected && r_tx.unwrap_or(0) >= min_expected,
            "receiver UDP buffers below floor: rx={r_rx:?} tx={r_tx:?}"
        );

        let dst = receiver.local_addr().expect("receiver local_addr");
        const BURST_PACKETS: u32 = 200;

        #[cfg(windows)]
        {
            // On Windows, 4 MiB SO_RCVBUF must absorb an entire unconsumed 200-packet 2K IDR burst synchronously
            let mut pkt = vec![0x5Au8; 1024];
            for seq in 0..BURST_PACKETS {
                pkt[0..4].copy_from_slice(&seq.to_be_bytes());
                sender.send_to(&pkt, dst).await.expect("send idr packet");
            }

            let mut received = vec![false; BURST_PACKETS as usize];
            let mut buf = vec![0u8; 2048];
            for _ in 0..BURST_PACKETS {
                let (n, _) =
                    tokio::time::timeout(Duration::from_secs(2), receiver.recv_from(&mut buf))
                        .await
                        .expect("timed out waiting for IDR packet")
                        .expect("recv_from failed");
                assert_eq!(n, 1024);
                let seq = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                assert!(seq < BURST_PACKETS as usize);
                received[seq] = true;
            }
            assert!(
                received.iter().all(|&seen| seen),
                "all 200 IDR burst packets must arrive with 0% loss"
            );
        }

        #[cfg(not(windows))]
        {
            // Standard Linux clamps unprivileged SO_RCVBUF to 2*rmem_max (~416 KiB); drain concurrently.
            let rx_task = tokio::spawn(async move {
                let mut received = vec![false; BURST_PACKETS as usize];
                let mut buf = vec![0u8; 2048];
                for _ in 0..BURST_PACKETS {
                    let (n, _) =
                        tokio::time::timeout(Duration::from_secs(2), receiver.recv_from(&mut buf))
                            .await
                            .expect("timed out waiting for IDR packet")
                            .expect("recv_from failed");
                    assert_eq!(n, 1024);
                    let seq = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                    assert!(seq < BURST_PACKETS as usize);
                    received[seq] = true;
                }
                received
            });

            let mut pkt = vec![0x5Au8; 1024];
            for seq in 0..BURST_PACKETS {
                pkt[0..4].copy_from_slice(&seq.to_be_bytes());
                sender.send_to(&pkt, dst).await.expect("send idr packet");
            }
            let received = rx_task.await.expect("receiver task panicked");
            assert!(
                received.iter().all(|&seen| seen),
                "all 200 IDR burst packets must arrive with 0% loss"
            );
        }
    }

    #[test]
    fn decode_mux_payload_ref_matches_owned_decode() {
        let body = b"video-slice-payload";
        let wire = encode_mux_relay_frame(
            FLAG_VIDEO_DROPPABLE,
            MUX_OP_UDP_DGRAM,
            47998,
            77,
            body,
        )
        .expect("encode mux frame");
        let payload = &wire[5..];
        let owned = decode_mux_payload(payload).expect("owned decode");
        let borrowed = decode_mux_payload_ref(payload).expect("borrowed decode");
        assert_eq!(borrowed.op, owned.op);
        assert_eq!(borrowed.target_port, owned.target_port);
        assert_eq!(borrowed.stream_id, owned.stream_id);
        assert_eq!(borrowed.body, owned.body.as_slice());
    }
}
