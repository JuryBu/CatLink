use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, DigitallySignedStruct, Error as RustlsError, OtherError, SignatureScheme,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::AbortHandle;
use tokio_rustls::TlsConnector;

use super::array_pass::{
    decode_array_access_pass_a1, parse_jcs_lite_json, sign_auth_v3, AuthV3SignParams,
    MAX_DOMAIN_TOPOLOGY_BYTES,
};
use super::crypto::{
    ct_eq, hex_to_array, random_hex, sign_auth_v2_user, sign_recovery_enroll, CardRelayEndpoint,
    DeviceCert, SocialEnvelopeV2, DEFAULT_RELAY_SNI, WIRE_PREFACE_V2,
};

pub const PROTOCOL_VERSION_V2: &str = "CAT-RELAY-V2";
pub const FRAME_HEADER_BYTES: usize = 5;
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
pub const BUNDLE_CHUNK_BYTES: usize = 64 * 1024;

pub const FRAME_SERVER_HELLO: u8 = 0x01;
pub const FRAME_CLIENT_AUTH: u8 = 0x02;
pub const FRAME_AUTH_OK: u8 = 0x03;
pub const FRAME_DRAIN_NOTICE: u8 = 0x05;
pub const FRAME_PING: u8 = 0x06;
pub const FRAME_PONG: u8 = 0x07;
pub const FRAME_PEER_PRESENCE: u8 = 0x08;

pub const FRAME_RELAY_ENVELOPE: u8 = 0x10;
pub const FRAME_ENVELOPE_ACK: u8 = 0x11;
pub const FRAME_STATE_TRACK_UPDATE: u8 = 0x12;
pub const FRAME_RANGE_SYNC_REQ: u8 = 0x13;
pub const FRAME_RANGE_SYNC_RES: u8 = 0x14;

pub const FRAME_BUNDLE_UPLOAD_INIT: u8 = 0x20;
pub const FRAME_BUNDLE_CHUNK: u8 = 0x21;
pub const FRAME_BUNDLE_COMPLETE: u8 = 0x22;
pub const FRAME_BUNDLE_DOWNLOAD_REQ: u8 = 0x23;
pub const FRAME_BUNDLE_DOWNLOAD_RES: u8 = 0x24;
pub const FRAME_BUNDLE_RELEASE_ACK: u8 = 0x25;

pub const FRAME_SOCIAL_CONTROL: u8 = 0x50;
pub const FRAME_SOCIAL_RESULT: u8 = 0x51;
pub const FRAME_SUBSCRIPTIONS_UPDATE: u8 = 0x52;
pub const FRAME_SUBSCRIPTIONS_ACK: u8 = 0x53;
pub const FRAME_PUBLIC_TOPOLOGY_UPDATE: u8 = 0x54;
pub const FRAME_SOCIAL_EVENT: u8 = 0x55;
pub const FRAME_DOMAIN_CONTROL: u8 = 0x60;
pub const FRAME_DOMAIN_RESULT: u8 = 0x61;
pub const FRAME_DOMAIN_TOPOLOGY_UPDATE: u8 = 0x62;
pub const FRAME_DOMAIN_EVENT: u8 = 0x63;
pub const FRAME_ERROR_FRAME: u8 = 0x7f;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
const PING_INTERVAL: Duration = Duration::from_secs(20);
const PONG_TIMEOUT_MS: u64 = 90_000;
const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_DOWNLOAD_BYTES: usize = 34 * 1024 * 1024;

pub fn is_revocation_auth_error(code_or_msg: &str) -> bool {
    code_or_msg.contains("DEVICE_REVOKED") || code_or_msg.contains("ACCOUNT_REVOKED")
}

fn relay_endpoint_same(a: &CardRelayEndpoint, b: &CardRelayEndpoint) -> bool {
    a.node_id == b.node_id
        && a.host == b.host
        && a.port == b.port
        && a.cert_sha256.eq_ignore_ascii_case(&b.cert_sha256)
        && a.sni.eq_ignore_ascii_case(&b.sni)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---- Wire Protocol Models (100% aligned with relay-server v2) ----

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EndpointDescriptor {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub high_bandwidth: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servername: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PublicNodeDescriptor {
    pub node_id: String,
    pub endpoints: Vec<EndpointDescriptor>,
    pub cert_sha256: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub priority: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PublicTopology {
    pub epoch: u64,
    pub updated_at_ms: i64,
    pub nodes: Vec<PublicNodeDescriptor>,
    pub topology_sig_hex: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerLimitsV2 {
    #[serde(default)]
    pub owner_retention_ms: i64,
    #[serde(default)]
    pub social_retention_ms: i64,
    #[serde(default)]
    pub social_max_bundle_plain_bytes: u64,
    #[serde(default)]
    pub social_max_bundle_wire_bytes: u64,
    #[serde(default)]
    pub social_user_quota_bytes: u64,
    #[serde(default)]
    pub social_max_envelope_bytes: usize,
    #[serde(default)]
    pub range_sync_max_fetch_ids: usize,
    #[serde(default)]
    pub range_sync_max_fetch_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerHelloV2 {
    pub protocol: String,
    pub node_id: String,
    #[serde(default)]
    pub node_state: String,
    pub cert_sha256: String,
    #[serde(default)]
    pub topology_ed25519_pk: String,
    pub epoch: u64,
    pub server_time_ms: i64,
    pub challenge: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub limits: Option<ServerLimitsV2>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_ed25519_pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_root_pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_epoch: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AccountAdmissionCert {
    pub v: u8,
    pub uid: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub role: String,
    pub issued_at_ms: i64,
    pub issuer_sig_hex: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClientAuthV2 {
    pub protocol: String,
    pub auth_mode: String,
    #[serde(default)]
    pub peer_id: String,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub role: String,
    pub timestamp_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cluster_hmac: Option<String>,
    pub device_cert: DeviceCert,
    pub device_sig_hex: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admission_card_b64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_cert: Option<AccountAdmissionCert>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_enroll_token: Option<String>,
    #[serde(default)]
    pub recovery_enroll: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_sig_hex: Option<String>,
    #[serde(default)]
    pub auto_subscribe_authorized: bool,
    #[serde(default)]
    pub subscribed_entities: Vec<String>,
    #[serde(default)]
    pub known_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_sig_version: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_pass_a1: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_grant_cert: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator_delegation_cert: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct UserQuotaPolicy {
    #[serde(default)]
    pub max_disk_bytes: u64,
    #[serde(default)]
    pub max_bundle_plain_bytes: u64,
    #[serde(default)]
    pub max_bundle_wire_bytes: u64,
    #[serde(default)]
    pub retention_days: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct QuotaUsageRecord {
    #[serde(default)]
    pub msg_count: u64,
    #[serde(default)]
    pub msg_bytes: u64,
    #[serde(default)]
    pub bundle_count: u64,
    #[serde(default)]
    pub bundle_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoomSummary {
    pub room_id: String,
    pub room_kind: String,
    #[serde(default)]
    pub peer_uid: Option<String>,
    #[serde(default)]
    pub peer_ed25519_pk: Option<String>,
    #[serde(default)]
    pub peer_x25519_pk: Option<String>,
    #[serde(default)]
    pub members_count: usize,
    #[serde(default)]
    pub key_epoch: u64,
    #[serde(default)]
    pub blocked: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialContextSummary {
    pub uid: String,
    pub device_id: String,
    pub role: String,
    pub account_cert: AccountAdmissionCert,
    #[serde(default)]
    pub authorized_entities: Vec<String>,
    #[serde(default)]
    pub authorized_rooms: Vec<RoomSummary>,
    #[serde(default)]
    pub quota_policy: UserQuotaPolicy,
    #[serde(default)]
    pub quota_usage: QuotaUsageRecord,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthOkV2 {
    pub ok: bool,
    pub protocol: String,
    pub auth_mode: String,
    pub node_id: String,
    #[serde(default)]
    pub node_state: String,
    pub epoch: u64,
    pub server_time_ms: i64,
    #[serde(default)]
    pub public_topology: Option<PublicTopology>,
    pub social_context: SocialContextSummary,
    #[serde(default)]
    pub limits: Option<ServerLimitsV2>,
    #[serde(default)]
    pub domain_context: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PingFrame {
    pub seq: u64,
    pub client_ts_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PongFrame {
    pub seq: u64,
    pub client_ts_ms: i64,
    pub server_ts_ms: i64,
    #[serde(default)]
    pub node_state: String,
    #[serde(default)]
    pub free_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PeerPresence {
    pub peer_id: String,
    pub machine_id: String,
    pub online: bool,
    pub observed_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DrainNotice {
    pub node_id: String,
    #[serde(default)]
    pub node_state: String,
    pub epoch: u64,
    #[serde(default)]
    pub replacement_nodes: Vec<PublicNodeDescriptor>,
    #[serde(default)]
    pub public_topology: Option<PublicTopology>,
    #[serde(default)]
    pub reconnect_jitter_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WireRelayEnvelope {
    #[serde(default)]
    pub req_id: String,
    pub msg_id: String,
    #[serde(default)]
    pub dedupe_key: String,
    pub from_peer: String,
    #[serde(default)]
    pub from_machine: String,
    pub target_entity: String,
    #[serde(default)]
    pub origin_kind: String,
    pub created_at_ms: i64,
    #[serde(default)]
    pub ttl_sec: u64,
    #[serde(default)]
    pub compression: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
    #[serde(default)]
    pub backfill: bool,
    #[serde(default)]
    pub drain_handoff: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default)]
    pub node_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_scheme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg_salt_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_cert: Option<DeviceCert>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_sig_hex: Option<String>,
}

impl From<&SocialEnvelopeV2> for WireRelayEnvelope {
    fn from(e: &SocialEnvelopeV2) -> Self {
        Self {
            req_id: e.req_id.clone(),
            msg_id: e.msg_id.clone(),
            dedupe_key: e.dedupe_key.clone(),
            from_peer: e.from_peer.clone(),
            from_machine: e.from_machine.clone(),
            target_entity: e.target_entity.clone(),
            origin_kind: e.origin_kind.clone(),
            created_at_ms: e.created_at_ms,
            ttl_sec: e.ttl_sec,
            compression: e.compression.clone(),
            nonce_hex: e.nonce_hex.clone(),
            ciphertext_b64: e.ciphertext_b64.clone(),
            plain_sha256: e.plain_sha256.clone(),
            backfill: false,
            drain_handoff: false,
            node_id: None,
            node_seq: 0,
            from_uid: Some(e.from_uid.clone()),
            enc_scheme: Some(e.enc_scheme.clone()),
            key_epoch: Some(e.key_epoch),
            key_id: Some(e.key_id.clone()),
            msg_salt_hex: Some(e.msg_salt_hex.clone()),
            sender_device_cert: e.sender_device_cert.clone(),
            sender_sig_hex: Some(e.sender_sig_hex.clone()),
        }
    }
}

impl WireRelayEnvelope {
    pub fn to_social_v2(&self) -> Result<SocialEnvelopeV2, String> {
        let from_uid = self
            .from_uid
            .clone()
            .or_else(|| self.from_peer.split(':').next().map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing from_uid on wire envelope".to_string())?;
        Ok(SocialEnvelopeV2 {
            req_id: self.req_id.clone(),
            msg_id: self.msg_id.clone(),
            dedupe_key: self.dedupe_key.clone(),
            from_peer: self.from_peer.clone(),
            from_uid,
            from_machine: self.from_machine.clone(),
            target_entity: self.target_entity.clone(),
            origin_kind: self.origin_kind.clone(),
            enc_scheme: self
                .enc_scheme
                .clone()
                .ok_or_else(|| "missing enc_scheme".to_string())?,
            key_epoch: self.key_epoch.unwrap_or(1),
            key_id: self
                .key_id
                .clone()
                .ok_or_else(|| "missing key_id".to_string())?,
            msg_salt_hex: self
                .msg_salt_hex
                .clone()
                .ok_or_else(|| "missing msg_salt_hex".to_string())?,
            sender_device_cert: self.sender_device_cert.clone(),
            sender_sig_hex: self
                .sender_sig_hex
                .clone()
                .ok_or_else(|| "missing sender_sig_hex".to_string())?,
            created_at_ms: self.created_at_ms,
            ttl_sec: self.ttl_sec,
            compression: if self.compression.is_empty() {
                "none".to_string()
            } else {
                self.compression.clone()
            },
            nonce_hex: self.nonce_hex.clone(),
            ciphertext_b64: self.ciphertext_b64.clone(),
            plain_sha256: self.plain_sha256.clone(),
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EnvelopeAck {
    pub req_id: String,
    pub msg_id: String,
    #[serde(default)]
    pub dedupe_key: String,
    pub status: String,
    pub node_id: String,
    #[serde(default)]
    pub node_seq: Option<u64>,
    #[serde(default)]
    pub stored_at_ms: i64,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StateTrackUpdate {
    pub msg_id: String,
    pub target_entity: String,
    pub from_peer: String,
    pub reporter_peer: String,
    pub stage: u8,
    #[serde(default)]
    pub ack_seq: u64,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub meta: serde_json::Value,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TombstoneRecord {
    pub kind: String,
    pub target_id: String,
    pub deleted_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_uid: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BucketSummary {
    pub bucket_id: i64,
    pub count: u64,
    pub xor_hex: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RangeSyncReq {
    pub req_id: String,
    pub phase: String,
    #[serde(default)]
    pub entities: Vec<String>,
    #[serde(default)]
    pub tombstones: Vec<TombstoneRecord>,
    #[serde(default)]
    pub total_count: u64,
    #[serde(default)]
    pub total_xor_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_xor_hex: Option<String>,
    #[serde(default)]
    pub buckets: Vec<BucketSummary>,
    #[serde(default)]
    pub want_msg_ids: Vec<String>,
    #[serde(default)]
    pub want_states_for: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RangeSyncRes {
    pub req_id: String,
    pub phase: String,
    pub in_sync: bool,
    #[serde(default)]
    pub tombstones: Vec<TombstoneRecord>,
    #[serde(default)]
    pub diff_buckets: Option<BTreeMap<String, Vec<String>>>,
    #[serde(default)]
    pub server_state_xor_hex: Option<String>,
    #[serde(default)]
    pub envelopes: Vec<WireRelayEnvelope>,
    #[serde(default)]
    pub state_updates: Vec<StateTrackUpdate>,
    #[serde(default)]
    pub need_msg_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleUploadInit {
    pub req_id: String,
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub target_entity: String,
    #[serde(default)]
    pub expected_receivers: Vec<String>,
    pub ttl_sec: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleChunkHeader {
    pub bundle_id: String,
    pub offset: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BundleComplete {
    #[serde(default)]
    pub req_id: String,
    pub bundle_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleDownloadReq {
    pub req_id: String,
    pub bundle_id: String,
    pub offset: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleDownloadResHeader {
    pub req_id: String,
    pub bundle_id: String,
    pub offset: u64,
    pub total_bytes: u64,
    pub eof: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BundleReleaseAck {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub req_id: Option<String>,
    pub bundle_id: String,
    pub receiver_peer: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialControlReq {
    pub req_id: String,
    pub action: String,
    pub params: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialControlRes {
    pub req_id: String,
    pub action: String,
    pub ok: bool,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SubscriptionsUpdateReq {
    pub req_id: String,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RejectedSubscription {
    pub entity: String,
    pub code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SubscriptionsUpdateAck {
    pub req_id: String,
    #[serde(default)]
    pub subscribed_entities: Vec<String>,
    #[serde(default)]
    pub rejected: Vec<RejectedSubscription>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SocialEventFrame {
    pub event: String,
    pub data: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainControlWireReq {
    pub req_id: String,
    pub action: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainControlWireRes {
    pub req_id: String,
    pub action: String,
    pub ok: bool,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomainEventWireFrame {
    pub event: String,
    #[serde(default)]
    pub domain_id: String,
    #[serde(default, alias = "data")]
    pub payload: serde_json::Value,
    #[serde(default)]
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ErrorFrame {
    #[serde(default)]
    pub req_id: Option<String>,
    pub code: String,
    pub message: String,
}

// ---- Wire Framing Codec ----

pub fn encode_frame(frame_type: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(format!("wire frame payload too large: {}", payload.len()));
    }
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    buf.push(frame_type);
    buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buf.extend_from_slice(payload);
    Ok(buf)
}

pub fn encode_json_frame<T: Serialize>(frame_type: u8, val: &T) -> Result<Vec<u8>, String> {
    let payload = serde_json::to_vec(val).map_err(|e| format!("json serialize error: {e}"))?;
    encode_frame(frame_type, &payload)
}

pub fn encode_hybrid_frame<H: Serialize>(
    frame_type: u8,
    header: &H,
    binary_body: &[u8],
) -> Result<Vec<u8>, String> {
    let header_json =
        serde_json::to_vec(header).map_err(|e| format!("hybrid header json error: {e}"))?;
    if header_json.len() > u16::MAX as usize {
        return Err("hybrid header exceeds u16::MAX".to_string());
    }
    let total_payload = 2 + header_json.len() + binary_body.len();
    if total_payload > MAX_FRAME_PAYLOAD_BYTES {
        return Err(format!("hybrid frame too large: {total_payload}"));
    }
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + total_payload);
    buf.push(frame_type);
    buf.extend_from_slice(&(total_payload as u32).to_be_bytes());
    buf.extend_from_slice(&(header_json.len() as u16).to_be_bytes());
    buf.extend_from_slice(&header_json);
    buf.extend_from_slice(binary_body);
    Ok(buf)
}

pub fn decode_hybrid_payload<H: DeserializeOwned>(payload: &[u8]) -> Result<(H, &[u8]), String> {
    if payload.len() < 2 {
        return Err("hybrid payload shorter than 2B header len".to_string());
    }
    let header_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
    if payload.len() < 2 + header_len {
        return Err("hybrid payload truncated".to_string());
    }
    let header: H = serde_json::from_slice(&payload[2..2 + header_len])
        .map_err(|e| format!("invalid hybrid header json: {e}"))?;
    Ok((header, &payload[2 + header_len..]))
}

pub async fn read_frame_with_limit<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_payload_bytes: usize,
) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    let mut read = 0usize;
    while read < FRAME_HEADER_BYTES {
        let n = reader.read(&mut header[read..]).await?;
        if n == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated wire frame header",
            ));
        }
        read += n;
    }
    let frame_type = header[0];
    let payload_len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let effective_limit = max_payload_bytes.min(MAX_FRAME_PAYLOAD_BYTES);
    if payload_len > effective_limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame payload exceeds limit: {payload_len} > {effective_limit}"),
        ));
    }
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload).await?;
    }
    Ok(Some((frame_type, payload)))
}

// ---- Mandatory SHA-256 Leaf Certificate Pinning ----

pub fn normalize_cert_pin_sha256(raw: &str) -> Result<[u8; 32], String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != ':')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if cleaned.len() != 64 || !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("CERT_PIN_INVALID: 必须提供 64 位十六进制 SHA-256 证书指纹".to_string());
    }
    hex_to_array::<32>(&cleaned, "cert_sha256")
}

pub fn resolve_sni_hostname(raw: &str) -> Result<String, String> {
    let clean = raw.trim();
    let candidate = if clean.is_empty() {
        DEFAULT_RELAY_SNI
    } else {
        clean
    };
    if candidate.len() > 253
        || candidate.contains(':')
        || candidate.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || !candidate.split('.').all(|lbl| {
            !lbl.is_empty()
                && lbl.len() <= 63
                && !lbl.starts_with('-')
                && !lbl.ends_with('-')
                && lbl.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err(format!("INVALID_SNI: {candidate}"));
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
        if ct_eq(&actual, &self.expected_sha256) {
            return Ok(());
        }
        Err(RustlsError::InvalidCertificate(CertificateError::Other(
            OtherError(Arc::new(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "CERT_PIN_MISMATCH: expected={} actual={}",
                    &hex::encode(self.expected_sha256)[..12],
                    &hex::encode(actual)[..12]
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

fn build_pinned_tls_connector(expected_sha256: [u8; 32]) -> Result<TlsConnector, String> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let supported_algs = provider.signature_verification_algorithms;
    let verifier = Arc::new(PinnedLeafCertVerifier::new(expected_sha256, supported_algs));
    let tls_config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("failed to build pinned TLS config: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(tls_config)))
}

// ---- Multi-Cloud Social Wire Pool ----

#[derive(Clone, Debug)]
pub struct SocialAuthParams {
    pub uid: String,
    pub device_id: String,
    pub device_ed25519_seed: [u8; 32],
    pub account_ed25519_seed: [u8; 32],
    pub device_cert: DeviceCert,
    pub account_cert: Option<AccountAdmissionCert>,
    pub admission_card_b64: Option<String>,
    pub device_enroll_token: Option<String>,
    pub recovery_enroll: bool,
    pub subscribed_entities: Vec<String>,
    pub array_domain_id: Option<String>,
    pub array_access_pass_a1: Option<String>,
    pub array_tenant_grant_cert: Option<serde_json::Value>,
    pub array_operator_delegation_cert: Option<serde_json::Value>,
}

fn infer_local_array_domain_id(auth: &SocialAuthParams) -> Option<String> {
    if let Some(ref did) = auth.array_domain_id {
        let t = did.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(did) = auth
        .array_tenant_grant_cert
        .as_ref()
        .and_then(|v| v.get("domain_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(did.to_string());
    }
    if let Some(did) = auth
        .array_operator_delegation_cert
        .as_ref()
        .and_then(|v| v.get("domain_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(did.to_string());
    }
    if let Some(ref a1) = auth.array_access_pass_a1 {
        if let Ok(decoded) = decode_array_access_pass_a1(a1) {
            return Some(decoded.domain_id);
        }
    }
    None
}

pub(crate) fn build_client_auth_v2_or_v3(
    auth_snapshot: &SocialAuthParams,
    hello: &ServerHelloV2,
    fallback_cert_sha256: &str,
    ts: i64,
) -> Result<ClientAuthV2, String> {
    let recovery_sig_hex = if auth_snapshot.recovery_enroll {
        Some(sign_recovery_enroll(
            &auth_snapshot.account_ed25519_seed,
            &hello.challenge,
            &auth_snapshot.uid,
            &auth_snapshot.device_id,
            ts,
        )?)
    } else {
        None
    };

    let access_pass_a1 = auth_snapshot
        .array_access_pass_a1
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let has_v3_cred = access_pass_a1.is_some()
        || auth_snapshot.array_tenant_grant_cert.is_some()
        || auth_snapshot.array_operator_delegation_cert.is_some();
    let local_domain_id = infer_local_array_domain_id(auth_snapshot);
    let server_domain_id = hello
        .domain_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let use_tenant_v3 = has_v3_cred
        && server_domain_id.is_some_and(|srv_did| {
            local_domain_id
                .as_deref()
                .is_none_or(|local_did| local_did == srv_did)
        });

    if use_tenant_v3 {
        let target_domain_id = server_domain_id.unwrap();
        let pass_or_grant_id = if let Some(ref a1_uri) = access_pass_a1 {
            decode_array_access_pass_a1(a1_uri)
                .map(|d| d.pass_id)
                .map_err(|e| format!("INVALID_LOCAL_A1_PASS: {e}"))?
        } else if let Some(gid) = auth_snapshot
            .array_tenant_grant_cert
            .as_ref()
            .and_then(|v| v.get("grant_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            gid.to_string()
        } else {
            String::new()
        };

        let enroll_token_sha256 = auth_snapshot
            .device_enroll_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|tok| hex::encode(Sha256::digest(tok.as_bytes())))
            .unwrap_or_default();

        let raw_cert = if !hello.cert_sha256.trim().is_empty() {
            hello.cert_sha256.as_str()
        } else {
            fallback_cert_sha256
        };
        let cert_norm: String = raw_cert
            .chars()
            .filter(|c| !c.is_ascii_whitespace() && *c != ':')
            .map(|c| c.to_ascii_lowercase())
            .collect();

        let device_sig_hex = sign_auth_v3(
            &auth_snapshot.device_ed25519_seed,
            &AuthV3SignParams {
                challenge: &hello.challenge,
                node_id: &hello.node_id,
                cert_sha256: &cert_norm,
                domain_id: target_domain_id,
                uid: &auth_snapshot.uid,
                device_id: &auth_snapshot.device_id,
                auth_mode: "tenant_ed25519_v3",
                pass_or_grant_id: &pass_or_grant_id,
                enroll_token_sha256: &enroll_token_sha256,
                timestamp_ms: ts,
            },
        )
        .map_err(|e| e.to_string())?;

        return Ok(ClientAuthV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            auth_mode: "tenant_ed25519_v3".to_string(),
            peer_id: format!("{}:{}", auth_snapshot.uid, auth_snapshot.device_id),
            machine_id: auth_snapshot.device_cert.platform.clone(),
            role: "user_device".to_string(),
            timestamp_ms: ts,
            cluster_hmac: None,
            device_cert: auth_snapshot.device_cert.clone(),
            device_sig_hex,
            admission_card_b64: None,
            account_cert: auth_snapshot.account_cert.clone(),
            device_enroll_token: auth_snapshot.device_enroll_token.clone(),
            recovery_enroll: auth_snapshot.recovery_enroll,
            recovery_sig_hex,
            auto_subscribe_authorized: true,
            subscribed_entities: auth_snapshot.subscribed_entities.clone(),
            known_epoch: 0,
            auth_sig_version: Some(3),
            domain_id: Some(target_domain_id.to_string()),
            access_pass_a1,
            tenant_grant_cert: auth_snapshot.array_tenant_grant_cert.clone(),
            operator_delegation_cert: auth_snapshot.array_operator_delegation_cert.clone(),
        });
    }

    let device_sig_hex = sign_auth_v2_user(
        &auth_snapshot.device_ed25519_seed,
        &hello.challenge,
        &auth_snapshot.uid,
        &auth_snapshot.device_id,
        ts,
    )?;
    Ok(ClientAuthV2 {
        protocol: PROTOCOL_VERSION_V2.to_string(),
        auth_mode: "user_ed25519_v2".to_string(),
        peer_id: format!("{}:{}", auth_snapshot.uid, auth_snapshot.device_id),
        machine_id: auth_snapshot.device_cert.platform.clone(),
        role: "user_device".to_string(),
        timestamp_ms: ts,
        cluster_hmac: None,
        device_cert: auth_snapshot.device_cert.clone(),
        device_sig_hex,
        admission_card_b64: auth_snapshot.admission_card_b64.clone(),
        account_cert: auth_snapshot.account_cert.clone(),
        device_enroll_token: auth_snapshot.device_enroll_token.clone(),
        recovery_enroll: auth_snapshot.recovery_enroll,
        recovery_sig_hex,
        auto_subscribe_authorized: true,
        subscribed_entities: auth_snapshot.subscribed_entities.clone(),
        known_epoch: 0,
        auth_sig_version: None,
        domain_id: None,
        access_pass_a1: None,
        tenant_grant_cert: None,
        operator_delegation_cert: None,
    })
}

#[allow(dead_code)]
#[derive(Clone, Debug)]
pub enum WireEvent {
    Connected {
        node_id: String,
        auth_ok: AuthOkV2,
        topology_ed25519_pk: String,
    },
    Disconnected {
        node_id: String,
        reason: String,
    },
    AuthRejected {
        node_id: String,
        code: String,
        message: String,
    },
    InboundEnvelope {
        node_id: String,
        envelope: WireRelayEnvelope,
    },
    StateTrack {
        node_id: String,
        state: StateTrackUpdate,
    },
    PeerPresence {
        node_id: String,
        presence: PeerPresence,
    },
    PublicTopology {
        node_id: String,
        topology: PublicTopology,
    },
    DrainNotice {
        node_id: String,
        notice: DrainNotice,
    },
    SocialEvent {
        node_id: String,
        event: SocialEventFrame,
    },
    DomainTopologyUpdated {
        node_id: String,
        raw_json: String,
    },
    DomainEvent {
        node_id: String,
        event: String,
        domain_id: String,
        payload: serde_json::Value,
        created_at_ms: i64,
    },
    SelfDeviceRevoked {
        node_id: String,
        uid: String,
        device_id: String,
        code: String,
        message: String,
    },
}

enum PendingReply {
    SocialControl(oneshot::Sender<Result<SocialControlRes, String>>),
    DomainControl(oneshot::Sender<Result<DomainControlWireRes, String>>),
    EnvelopeAck(oneshot::Sender<Result<EnvelopeAck, String>>),
    RangeSync(oneshot::Sender<Result<RangeSyncRes, String>>),
    SubAck(oneshot::Sender<Result<SubscriptionsUpdateAck, String>>),
    BundleComplete(oneshot::Sender<Result<BundleComplete, String>>),
    BundleDownload(mpsc::Sender<Result<(BundleDownloadResHeader, Vec<u8>), String>>),
}

struct NodeConnSlot {
    node_id: String,
    tx: mpsc::Sender<Vec<u8>>,
    pending: Arc<StdMutex<HashMap<String, PendingReply>>>,
    last_rtt_ms: Arc<AtomicU64>,
}

struct RelayWorkerEntry {
    endpoint: CardRelayEndpoint,
    stop_tx: watch::Sender<bool>,
    abort_handle: AbortHandle,
}

pub struct SocialWirePool {
    auth: Arc<StdMutex<SocialAuthParams>>,
    workers: Arc<StdMutex<HashMap<String, RelayWorkerEntry>>>,
    conns: Arc<StdMutex<HashMap<String, Arc<NodeConnSlot>>>>,
    last_auth_error: Arc<StdMutex<Option<String>>>,
    connect_notify: Arc<Notify>,
    closed: Arc<AtomicBool>,
    revoked_halt: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    event_tx: mpsc::Sender<WireEvent>,
}

impl SocialWirePool {
    pub fn start(
        auth: SocialAuthParams,
        relays: Vec<CardRelayEndpoint>,
        event_tx: mpsc::Sender<WireEvent>,
    ) -> Arc<Self> {
        let (shutdown_tx, _) = watch::channel(false);
        let pool = Arc::new(Self {
            auth: Arc::new(StdMutex::new(auth)),
            workers: Arc::new(StdMutex::new(HashMap::new())),
            conns: Arc::new(StdMutex::new(HashMap::new())),
            last_auth_error: Arc::new(StdMutex::new(None)),
            connect_notify: Arc::new(Notify::new()),
            closed: Arc::new(AtomicBool::new(false)),
            revoked_halt: Arc::new(AtomicBool::new(false)),
            shutdown_tx,
            event_tx,
        });
        pool.ensure_relays(&relays);
        pool
    }

    pub fn update_auth_params(&self, updater: impl FnOnce(&mut SocialAuthParams)) {
        if let Ok(mut guard) = self.auth.lock() {
            updater(&mut guard);
        }
    }

    pub fn is_revoked_halted(&self) -> bool {
        self.revoked_halt.load(Ordering::SeqCst)
    }

    /// Synchronize active relay workers with `new_relays`:
    /// - Starts newly added nodes;
    /// - Restarts nodes whose host/port/cert_sha256/sni changed;
    /// - Stops and disconnects nodes removed from `new_relays`.
    pub fn ensure_relays(self: &Arc<Self>, new_relays: &[CardRelayEndpoint]) {
        if self.closed.load(Ordering::SeqCst) || self.revoked_halt.load(Ordering::SeqCst) {
            return;
        }
        let mut desired: HashMap<String, CardRelayEndpoint> = HashMap::new();
        for r in new_relays {
            if !r.node_id.trim().is_empty() {
                desired.insert(r.node_id.clone(), r.clone());
            }
        }

        let mut removed_node_ids = Vec::new();
        let mut to_spawn = Vec::new();
        if let Ok(mut workers) = self.workers.lock() {
            let existing_ids: Vec<String> = workers.keys().cloned().collect();
            for nid in existing_ids {
                match desired.get(&nid) {
                    Some(wanted) => {
                        let unchanged = workers
                            .get(&nid)
                            .is_some_and(|w| relay_endpoint_same(&w.endpoint, wanted));
                        if !unchanged {
                            if let Some(old) = workers.remove(&nid) {
                                let _ = old.stop_tx.send(true);
                                old.abort_handle.abort();
                                removed_node_ids.push(nid);
                            }
                        }
                    }
                    None => {
                        if let Some(old) = workers.remove(&nid) {
                            let _ = old.stop_tx.send(true);
                            old.abort_handle.abort();
                            removed_node_ids.push(nid);
                        }
                    }
                }
            }
            for (nid, ep) in desired {
                if !workers.contains_key(&nid) {
                    to_spawn.push(ep);
                }
            }
        }

        if !removed_node_ids.is_empty() {
            if let Ok(mut conns) = self.conns.lock() {
                for nid in &removed_node_ids {
                    if let Some(slot) = conns.remove(nid) {
                        fail_all_pending(&slot.pending, "RELAY_UPDATED_OR_REMOVED");
                    }
                }
            }
        }

        if !to_spawn.is_empty() {
            self.spawn_relay_workers(to_spawn);
        }
    }

    fn spawn_relay_workers(self: &Arc<Self>, relays: Vec<CardRelayEndpoint>) {
        if self.closed.load(Ordering::SeqCst) || self.revoked_halt.load(Ordering::SeqCst) {
            return;
        }
        for relay in relays {
            let (node_stop_tx, mut node_stop_rx) = watch::channel(false);
            let pool = Arc::clone(self);
            let mut shutdown_rx = self.shutdown_tx.subscribe();
            let ep_for_loop = relay.clone();
            let handle = tokio::spawn(async move {
                pool.run_node_loop(ep_for_loop, &mut shutdown_rx, &mut node_stop_rx)
                    .await;
            })
            .abort_handle();
            if let Ok(mut workers) = self.workers.lock() {
                if let Some(prev) = workers.insert(
                    relay.node_id.clone(),
                    RelayWorkerEntry {
                        endpoint: relay,
                        stop_tx: node_stop_tx,
                        abort_handle: handle,
                    },
                ) {
                    let _ = prev.stop_tx.send(true);
                    prev.abort_handle.abort();
                }
            }
        }
    }

    pub fn remove_relays(&self, node_ids: &[String]) {
        if node_ids.is_empty() {
            return;
        }
        if let Ok(mut workers) = self.workers.lock() {
            for nid in node_ids {
                if let Some(old) = workers.remove(nid) {
                    let _ = old.stop_tx.send(true);
                    old.abort_handle.abort();
                }
            }
        }
        if let Ok(mut conns) = self.conns.lock() {
            for nid in node_ids {
                if let Some(slot) = conns.remove(nid) {
                    fail_all_pending(&slot.pending, "RELAY_REMOVED");
                }
            }
        }
    }

    pub fn connected_node_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .conns
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        ids.sort();
        ids
    }

    pub fn is_connected(&self) -> bool {
        self.conns.lock().map(|m| !m.is_empty()).unwrap_or(false)
    }

    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.shutdown_tx.send(true);
        self.connect_notify.notify_waiters();
        if let Ok(mut conns) = self.conns.lock() {
            for (_, slot) in conns.drain() {
                fail_all_pending(&slot.pending, "CLIENT_SHUTDOWN");
            }
        }
        if let Ok(mut workers) = self.workers.lock() {
            for (_, entry) in workers.drain() {
                let _ = entry.stop_tx.send(true);
                entry.abort_handle.abort();
            }
        }
    }

    pub async fn wait_any_connected(&self, max_wait: Duration) -> Result<String, String> {
        if let Some(id) = self.connected_node_ids().into_iter().next() {
            return Ok(id);
        }
        let deadline = tokio::time::Instant::now() + max_wait;
        loop {
            if self.closed.load(Ordering::SeqCst) {
                return Err("社交直连引擎已关闭".to_string());
            }
            if let Some(id) = self.connected_node_ids().into_iter().next() {
                return Ok(id);
            }
            if let Ok(guard) = self.last_auth_error.lock() {
                if let Some(ref err) = *guard {
                    return Err(err.clone());
                }
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err("连接云中继阵列超时，请检查网络或中继地址".to_string());
            }
            let notified = self.connect_notify.notified();
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    fn pick_best_slot(&self, preferred_node_id: Option<&str>) -> Option<Arc<NodeConnSlot>> {
        let guard = self.conns.lock().ok()?;
        if let Some(pref) = preferred_node_id {
            if let Some(slot) = guard.get(pref) {
                return Some(Arc::clone(slot));
            }
        }
        guard
            .values()
            .min_by_key(|s| {
                let rtt = s.last_rtt_ms.load(Ordering::Relaxed);
                if rtt == 0 {
                    u64::MAX / 2
                } else {
                    rtt
                }
            })
            .cloned()
    }

    fn all_slots(&self) -> Vec<Arc<NodeConnSlot>> {
        self.conns
            .lock()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn social_control(
        &self,
        action: &str,
        params: serde_json::Value,
        timeout_dur: Option<Duration>,
    ) -> Result<SocialControlRes, String> {
        let slots = self.all_slots();
        if slots.is_empty() {
            return Err("NOT_CONNECTED: 尚未连上任何云中继节点".to_string());
        }
        let mut last_err = "SOCIAL_CONTROL_FAILED".to_string();
        for slot in slots {
            let req_id = format!("sc_{}", random_hex(8));
            let frame = encode_json_frame(
                FRAME_SOCIAL_CONTROL,
                &SocialControlReq {
                    req_id: req_id.clone(),
                    action: action.to_string(),
                    params: params.clone(),
                },
            )?;
            let (tx, rx) = oneshot::channel();
            if let Ok(mut p) = slot.pending.lock() {
                p.insert(req_id.clone(), PendingReply::SocialControl(tx));
            }
            if slot.tx.send(frame).await.is_err() {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&req_id);
                }
                last_err = format!("node {} write channel closed", slot.node_id);
                continue;
            }
            match tokio::time::timeout(timeout_dur.unwrap_or(DEFAULT_RPC_TIMEOUT), rx).await {
                Ok(Ok(Ok(res))) => return Ok(res),
                Ok(Ok(Err(e))) => {
                    last_err = e;
                    continue;
                }
                Ok(Err(_)) => {
                    last_err = format!("node {} disconnected during {action}", slot.node_id);
                    continue;
                }
                Err(_) => {
                    if let Ok(mut p) = slot.pending.lock() {
                        p.remove(&req_id);
                    }
                    last_err = format!("TIMEOUT: {action} on {}", slot.node_id);
                    continue;
                }
            }
        }
        Err(last_err)
    }

    #[allow(dead_code)]
    pub async fn send_domain_control(
        &self,
        action: &str,
        params: serde_json::Value,
        timeout_dur: Option<Duration>,
    ) -> Result<DomainControlWireRes, String> {
        self.send_domain_control_signed(action, |_| Ok(params.clone()), timeout_dur)
            .await
    }

    pub async fn send_domain_control_signed(
        &self,
        action: &str,
        build_params: impl Fn(&str) -> Result<serde_json::Value, String>,
        timeout_dur: Option<Duration>,
    ) -> Result<DomainControlWireRes, String> {
        let slots = self.all_slots();
        if slots.is_empty() {
            return Err("NOT_CONNECTED: 尚未连上任何云中继节点".to_string());
        }
        let mut last_err = "DOMAIN_CONTROL_FAILED".to_string();
        for slot in slots {
            let params = match build_params(&slot.node_id) {
                Ok(p) => p,
                Err(e) => {
                    last_err = e;
                    continue;
                }
            };
            let req_id = format!("dc_{}", random_hex(8));
            let frame = encode_json_frame(
                FRAME_DOMAIN_CONTROL,
                &DomainControlWireReq {
                    req_id: req_id.clone(),
                    action: action.to_string(),
                    params,
                },
            )?;
            let (tx, rx) = oneshot::channel();
            if let Ok(mut p) = slot.pending.lock() {
                p.insert(req_id.clone(), PendingReply::DomainControl(tx));
            }
            if slot.tx.send(frame).await.is_err() {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&req_id);
                }
                last_err = format!("node {} write channel closed", slot.node_id);
                continue;
            }
            match tokio::time::timeout(timeout_dur.unwrap_or(DEFAULT_RPC_TIMEOUT), rx).await {
                Ok(Ok(Ok(res))) => return Ok(res),
                Ok(Ok(Err(e))) => {
                    last_err = e;
                    continue;
                }
                Ok(Err(_)) => {
                    last_err = format!("node {} disconnected during {action}", slot.node_id);
                    continue;
                }
                Err(_) => {
                    if let Ok(mut p) = slot.pending.lock() {
                        p.remove(&req_id);
                    }
                    last_err = format!("TIMEOUT: {action} on {}", slot.node_id);
                    continue;
                }
            }
        }
        Err(last_err)
    }

    pub async fn fanout_envelope(
        &self,
        env: &SocialEnvelopeV2,
        timeout_dur: Option<Duration>,
    ) -> Result<EnvelopeAck, String> {
        let slots = self.all_slots();
        if slots.is_empty() {
            return Err("NOT_CONNECTED: 尚未连上任何云中继节点".to_string());
        }
        let dur = timeout_dur.unwrap_or(DEFAULT_RPC_TIMEOUT);
        let mut rxs = Vec::with_capacity(slots.len());
        for slot in slots {
            let mut wire_env = WireRelayEnvelope::from(env);
            let req_id = format!("env_{}", random_hex(8));
            wire_env.req_id = req_id.clone();
            let frame = encode_json_frame(FRAME_RELAY_ENVELOPE, &wire_env)?;
            let (tx, rx) = oneshot::channel();
            if let Ok(mut p) = slot.pending.lock() {
                p.insert(req_id.clone(), PendingReply::EnvelopeAck(tx));
            }
            if slot.tx.send(frame).await.is_ok() {
                rxs.push((slot, req_id, rx));
            } else if let Ok(mut p) = slot.pending.lock() {
                p.remove(&req_id);
            }
        }
        if rxs.is_empty() {
            return Err("FANOUT_FAILED: 无可写云节点".to_string());
        }

        // Wait for first successful CLOUD_STORED or DUPLICATE across multi-cloud fanout;
        // remaining clouds continue processing asynchronously on the server.
        let mut first_ok: Option<EnvelopeAck> = None;
        let mut last_err = "FANOUT_REJECTED".to_string();
        for (slot, req_id, rx) in rxs {
            if first_ok.is_some() {
                // Already confirmed on at least one node; detach remaining acks without blocking UX
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(5), rx).await;
                    if let Ok(mut p) = slot.pending.lock() {
                        p.remove(&req_id);
                    }
                });
                continue;
            }
            match tokio::time::timeout(dur, rx).await {
                Ok(Ok(Ok(ack))) => {
                    if ack.status == "CLOUD_STORED" || ack.status == "DUPLICATE" {
                        first_ok = Some(ack);
                    } else {
                        let code = ack.error_code.unwrap_or_else(|| ack.status.clone());
                        let msg = ack.error_message.unwrap_or_else(|| code.clone());
                        last_err = format!("{code}: {msg}");
                    }
                }
                Ok(Ok(Err(e))) => last_err = e,
                Ok(Err(_)) => last_err = format!("node {} disconnected before ack", slot.node_id),
                Err(_) => {
                    if let Ok(mut p) = slot.pending.lock() {
                        p.remove(&req_id);
                    }
                    last_err = format!("TIMEOUT waiting ENVELOPE_ACK from {}", slot.node_id);
                }
            }
        }
        first_ok.ok_or(last_err)
    }

    pub async fn send_state_track(&self, st: &StateTrackUpdate) {
        let Ok(frame) = encode_json_frame(FRAME_STATE_TRACK_UPDATE, st) else {
            return;
        };
        for slot in self.all_slots() {
            let _ = slot.tx.try_send(frame.clone());
        }
    }

    pub async fn update_subscriptions(
        &self,
        add: Vec<String>,
        remove: Vec<String>,
    ) -> Result<Vec<SubscriptionsUpdateAck>, String> {
        let slots = self.all_slots();
        let mut acks = Vec::new();
        for slot in slots {
            let req_id = format!("sub_{}", random_hex(6));
            let frame = encode_json_frame(
                FRAME_SUBSCRIPTIONS_UPDATE,
                &SubscriptionsUpdateReq {
                    req_id: req_id.clone(),
                    add: add.clone(),
                    remove: remove.clone(),
                },
            )?;
            let (tx, rx) = oneshot::channel();
            if let Ok(mut p) = slot.pending.lock() {
                p.insert(req_id.clone(), PendingReply::SubAck(tx));
            }
            if slot.tx.send(frame).await.is_ok() {
                if let Ok(Ok(Ok(ack))) = tokio::time::timeout(Duration::from_secs(6), rx).await {
                    acks.push(ack);
                }
            }
            if let Ok(mut p) = slot.pending.lock() {
                p.remove(&req_id);
            }
        }
        Ok(acks)
    }

    pub async fn range_sync_request(
        &self,
        preferred_node_id: Option<&str>,
        mut req: RangeSyncReq,
    ) -> Result<RangeSyncRes, String> {
        let slot = self
            .pick_best_slot(preferred_node_id)
            .ok_or_else(|| "NOT_CONNECTED".to_string())?;
        if req.req_id.is_empty() {
            req.req_id = format!("rs_{}", random_hex(8));
        }
        let req_id = req.req_id.clone();
        let frame = encode_json_frame(FRAME_RANGE_SYNC_REQ, &req)?;
        let (tx, rx) = oneshot::channel();
        if let Ok(mut p) = slot.pending.lock() {
            p.insert(req_id.clone(), PendingReply::RangeSync(tx));
        }
        if slot.tx.send(frame).await.is_err() {
            if let Ok(mut p) = slot.pending.lock() {
                p.remove(&req_id);
            }
            return Err("RANGE_SYNC_SEND_FAILED".to_string());
        }
        match tokio::time::timeout(Duration::from_secs(15), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("RANGE_SYNC_DISCONNECTED".to_string()),
            Err(_) => {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&req_id);
                }
                Err("RANGE_SYNC_TIMEOUT".to_string())
            }
        }
    }

    pub async fn upload_bundle_cbin_v2(
        &self,
        preferred_node_id: Option<&str>,
        target_entity: &str,
        bundle_id: &str,
        cbin_bytes: &[u8],
        bundle_sha256: &str,
        ttl_sec: u64,
    ) -> Result<String, String> {
        let slot = self
            .pick_best_slot(preferred_node_id)
            .ok_or_else(|| "NOT_CONNECTED: 无可用云节点上传附件".to_string())?;

        // 1. 0x20 BUNDLE_UPLOAD_INIT
        let init_req_id = format!("bui_{}", random_hex(8));
        let init_frame = encode_json_frame(
            FRAME_BUNDLE_UPLOAD_INIT,
            &BundleUploadInit {
                req_id: init_req_id.clone(),
                bundle_id: bundle_id.to_string(),
                bundle_sha256: bundle_sha256.to_string(),
                total_bytes: cbin_bytes.len() as u64,
                target_entity: target_entity.to_string(),
                expected_receivers: Vec::new(),
                ttl_sec,
            },
        )?;
        let (tx, rx) = oneshot::channel();
        if let Ok(mut p) = slot.pending.lock() {
            p.insert(init_req_id.clone(), PendingReply::BundleComplete(tx));
        }
        slot.tx
            .send(init_frame)
            .await
            .map_err(|_| "BUNDLE_INIT_SEND_FAILED".to_string())?;
        let init_res = match tokio::time::timeout(DEFAULT_RPC_TIMEOUT, rx).await {
            Ok(Ok(Ok(r))) => r,
            Ok(Ok(Err(e))) => return Err(e),
            Ok(Err(_)) => return Err("BUNDLE_INIT_DISCONNECTED".to_string()),
            Err(_) => {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&init_req_id);
                }
                return Err("BUNDLE_INIT_TIMEOUT".to_string());
            }
        };
        match init_res.status.as_deref() {
            Some("ALREADY_EXISTS") => return Ok(slot.node_id.clone()),
            Some("READY_TO_STREAM") => {}
            _ => {
                let code = init_res.error_code.unwrap_or_else(|| "BUNDLE_INIT_ERROR".to_string());
                let msg = init_res.error_message.unwrap_or_else(|| code.clone());
                return Err(format!("{code}: {msg}"));
            }
        }

        // 2. 0x21 BUNDLE_CHUNK stream (64 KiB slices)
        let mut offset = 0usize;
        while offset < cbin_bytes.len() {
            let end = cbin_bytes.len().min(offset + BUNDLE_CHUNK_BYTES);
            let hdr = BundleChunkHeader {
                bundle_id: bundle_id.to_string(),
                offset: offset as u64,
            };
            let chunk_frame = encode_hybrid_frame(FRAME_BUNDLE_CHUNK, &hdr, &cbin_bytes[offset..end])?;
            slot.tx
                .send(chunk_frame)
                .await
                .map_err(|_| "BUNDLE_CHUNK_SEND_FAILED".to_string())?;
            offset = end;
        }

        // 3. 0x22 BUNDLE_COMPLETE { finish: true }
        let fin_req_id = format!("buf_{}", random_hex(8));
        let fin_frame = encode_json_frame(
            FRAME_BUNDLE_COMPLETE,
            &BundleComplete {
                req_id: fin_req_id.clone(),
                bundle_id: bundle_id.to_string(),
                finish: Some(true),
                ..Default::default()
            },
        )?;
        let (tx, rx) = oneshot::channel();
        if let Ok(mut p) = slot.pending.lock() {
            p.insert(fin_req_id.clone(), PendingReply::BundleComplete(tx));
        }
        slot.tx
            .send(fin_frame)
            .await
            .map_err(|_| "BUNDLE_COMPLETE_SEND_FAILED".to_string())?;
        let fin_res = match tokio::time::timeout(Duration::from_secs(20), rx).await {
            Ok(Ok(Ok(r))) => r,
            Ok(Ok(Err(e))) => return Err(e),
            Ok(Err(_)) => return Err("BUNDLE_COMPLETE_DISCONNECTED".to_string()),
            Err(_) => {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&fin_req_id);
                }
                return Err("BUNDLE_COMPLETE_TIMEOUT".to_string());
            }
        };
        if fin_res.status.as_deref() == Some("STORED") {
            Ok(slot.node_id.clone())
        } else {
            let code = fin_res
                .error_code
                .unwrap_or_else(|| "BUNDLE_FINALIZE_ERROR".to_string());
            let msg = fin_res.error_message.unwrap_or_else(|| code.clone());
            Err(format!("{code}: {msg}"))
        }
    }

    /// Stream encrypted CBIN\x02 bundle directly to `dest_path` chunk by chunk (64 KiB)
    /// without buffering the entire 34 MiB wire payload in memory.
    pub async fn download_bundle_cbin_v2_to_file(
        &self,
        preferred_node_id: Option<&str>,
        bundle_id: &str,
        receiver_peer: &str,
        dest_path: &Path,
    ) -> Result<u64, String> {
        let slot = self
            .pick_best_slot(preferred_node_id)
            .ok_or_else(|| "NOT_CONNECTED: 无可用云节点下载附件".to_string())?;
        let req_id = format!("bdl_{}", random_hex(8));
        let (tx, mut rx) = mpsc::channel(32);
        if let Ok(mut p) = slot.pending.lock() {
            p.insert(req_id.clone(), PendingReply::BundleDownload(tx));
        }
        let req_frame = encode_json_frame(
            FRAME_BUNDLE_DOWNLOAD_REQ,
            &BundleDownloadReq {
                req_id: req_id.clone(),
                bundle_id: bundle_id.to_string(),
                offset: 0,
            },
        )?;
        if slot.tx.send(req_frame).await.is_err() {
            if let Ok(mut p) = slot.pending.lock() {
                p.remove(&req_id);
            }
            return Err("BUNDLE_DOWNLOAD_SEND_FAILED".to_string());
        }

        let file = match tokio::fs::File::create(dest_path).await {
            Ok(f) => f,
            Err(e) => {
                if let Ok(mut p) = slot.pending.lock() {
                    p.remove(&req_id);
                }
                return Err(format!("BUNDLE_TMP_CREATE_FAILED: {e}"));
            }
        };
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        let mut written: u64 = 0;
        let mut expected_total: Option<u64> = None;

        let stream_res: Result<u64, String> = async {
            loop {
                match tokio::time::timeout(Duration::from_secs(20), rx.recv()).await {
                    Ok(Some(Ok((hdr, chunk)))) => {
                        if expected_total.is_none() {
                            if hdr.total_bytes as usize > MAX_DOWNLOAD_BYTES {
                                return Err("BUNDLE_TOO_LARGE".to_string());
                            }
                            expected_total = Some(hdr.total_bytes);
                        }
                        if hdr.offset != written {
                            return Err("BUNDLE_DOWNLOAD_OFFSET_MISMATCH".to_string());
                        }
                        let next_written = written.saturating_add(chunk.len() as u64);
                        if next_written as usize > MAX_DOWNLOAD_BYTES {
                            return Err("BUNDLE_TOO_LARGE".to_string());
                        }
                        if !chunk.is_empty() {
                            writer
                                .write_all(&chunk)
                                .await
                                .map_err(|e| format!("BUNDLE_TMP_WRITE_FAILED: {e}"))?;
                            written = next_written;
                        }
                        if hdr.eof {
                            break;
                        }
                    }
                    Ok(Some(Err(e))) => return Err(e),
                    Ok(None) => return Err("BUNDLE_DOWNLOAD_INTERRUPTED".to_string()),
                    Err(_) => return Err("BUNDLE_DOWNLOAD_TIMEOUT".to_string()),
                }
            }
            writer
                .flush()
                .await
                .map_err(|e| format!("BUNDLE_TMP_FLUSH_FAILED: {e}"))?;
            if let Some(exp) = expected_total {
                if exp > 0 && written != exp {
                    return Err("BUNDLE_DOWNLOAD_TRUNCATED".to_string());
                }
            }
            Ok(written)
        }
        .await;

        drop(writer);
        if let Ok(mut p) = slot.pending.lock() {
            p.remove(&req_id);
        }

        let total = match stream_res {
            Ok(n) => n,
            Err(e) => {
                let _ = tokio::fs::remove_file(dest_path).await;
                return Err(e);
            }
        };

        if let Ok(ack_frame) = encode_json_frame(
            FRAME_BUNDLE_RELEASE_ACK,
            &BundleReleaseAck {
                req_id: None,
                bundle_id: bundle_id.to_string(),
                receiver_peer: receiver_peer.to_string(),
            },
        ) {
            let _ = slot.tx.try_send(ack_frame);
        }
        Ok(total)
    }

    #[allow(dead_code)]
    pub async fn download_bundle_cbin_v2(
        &self,
        preferred_node_id: Option<&str>,
        bundle_id: &str,
        receiver_peer: &str,
    ) -> Result<Vec<u8>, String> {
        let tmp = std::env::temp_dir().join(format!(
            "catlink-dl-{}-{}.cbin.tmp",
            std::process::id(),
            random_hex(6)
        ));
        let res = self
            .download_bundle_cbin_v2_to_file(preferred_node_id, bundle_id, receiver_peer, &tmp)
            .await;
        match res {
            Ok(_) => {
                let bytes = tokio::fs::read(&tmp)
                    .await
                    .map_err(|e| format!("BUNDLE_TMP_READ_FAILED: {e}"));
                let _ = tokio::fs::remove_file(&tmp).await;
                bytes
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                Err(e)
            }
        }
    }

    fn emit_self_revoked(&self, node_id: &str, code: &str, message: &str) {
        self.revoked_halt.store(true, Ordering::SeqCst);
        if let Ok(mut e) = self.last_auth_error.lock() {
            *e = Some(format!("{code}: {message}"));
        }
        self.connect_notify.notify_waiters();
        let (uid, device_id) = self
            .auth
            .lock()
            .map(|a| (a.uid.clone(), a.device_id.clone()))
            .unwrap_or_default();
        let _ = self.event_tx.try_send(WireEvent::SelfDeviceRevoked {
            node_id: node_id.to_string(),
            uid,
            device_id,
            code: code.to_string(),
            message: message.to_string(),
        });
    }

    async fn run_node_loop(
        self: Arc<Self>,
        relay: CardRelayEndpoint,
        shutdown_rx: &mut watch::Receiver<bool>,
        node_stop_rx: &mut watch::Receiver<bool>,
    ) {
        let mut backoff_ms = 1_000u64;
        loop {
            if self.closed.load(Ordering::SeqCst)
                || self.revoked_halt.load(Ordering::SeqCst)
                || *shutdown_rx.borrow()
                || *node_stop_rx.borrow()
            {
                break;
            }
            let started = tokio::time::Instant::now();
            let res = self
                .run_single_session(&relay, shutdown_rx, node_stop_rx)
                .await;
            if self.closed.load(Ordering::SeqCst)
                || self.revoked_halt.load(Ordering::SeqCst)
                || *shutdown_rx.borrow()
                || *node_stop_rx.borrow()
            {
                break;
            }
            let elapsed = started.elapsed();
            if elapsed > Duration::from_secs(15) {
                backoff_ms = 1_000;
            }
            if let Err(err_msg) = res {
                if is_revocation_auth_error(&err_msg) {
                    let code = if err_msg.contains("ACCOUNT_REVOKED") {
                        "ACCOUNT_REVOKED"
                    } else {
                        "DEVICE_REVOKED"
                    };
                    self.emit_self_revoked(&relay.node_id, code, &err_msg);
                    let _ = self.event_tx.try_send(WireEvent::Disconnected {
                        node_id: relay.node_id.clone(),
                        reason: err_msg,
                    });
                    // Stop reconnecting permanently on DEVICE_REVOKED / ACCOUNT_REVOKED
                    break;
                }
                let is_fatal_auth = err_msg.contains("ADMISSION_EXHAUSTED")
                    || err_msg.contains("ADMISSION_EXPIRED")
                    || err_msg.contains("ADMISSION_REVOKED")
                    || err_msg.contains("ADMISSION_REQUIRED")
                    || err_msg.contains("DEVICE_ENROLL_REQUIRED")
                    || err_msg.contains("ENROLL_TOKEN_INVALID")
                    || err_msg.contains("CERT_PIN_MISMATCH")
                    || err_msg.contains("TENANT_KICKED")
                    || err_msg.contains("TENANT_PASS_PREDATES_KICK")
                    || err_msg.contains("PASS_EXPIRED")
                    || err_msg.contains("PASS_REVOKED")
                    || err_msg.contains("PASS_EXHAUSTED")
                    || err_msg.contains("PASS_BOUND_UID_MISMATCH")
                    || err_msg.contains("GRANT_EXPIRED")
                    || err_msg.contains("DELEGATION_REVOKED");
                if is_fatal_auth {
                    if let Ok(mut e) = self.last_auth_error.lock() {
                        *e = Some(err_msg.clone());
                    }
                    self.connect_notify.notify_waiters();
                }
                let _ = self.event_tx.try_send(WireEvent::Disconnected {
                    node_id: relay.node_id.clone(),
                    reason: err_msg,
                });
            }
            tokio::select! {
                biased;
                _ = wait_shutdown(shutdown_rx) => break,
                _ = wait_shutdown(node_stop_rx) => break,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
            }
            backoff_ms = (backoff_ms * 2).min(15_000);
        }
    }

    async fn run_single_session(
        &self,
        relay: &CardRelayEndpoint,
        shutdown_rx: &mut watch::Receiver<bool>,
        node_stop_rx: &mut watch::Receiver<bool>,
    ) -> Result<(), String> {
        let expected_pin = normalize_cert_pin_sha256(&relay.cert_sha256)?;
        let sni = resolve_sni_hostname(&relay.sni)?;
        let connector = build_pinned_tls_connector(expected_pin)?;
        let server_name = ServerName::try_from(sni.clone())
            .map_err(|e| format!("INVALID_SNI({sni}): {e}"))?;

        let tcp = tokio::select! {
            biased;
            _ = wait_shutdown(shutdown_rx) => return Ok(()),
            _ = wait_shutdown(node_stop_rx) => return Ok(()),
            r = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((relay.host.as_str(), relay.port))) => {
                r.map_err(|_| format!("TCP_TIMEOUT {}:{}", relay.host, relay.port))?
                    .map_err(|e| format!("TCP_CONNECT_FAILED {}:{}: {e}", relay.host, relay.port))?
            }
        };
        let _ = tcp.set_nodelay(true);

        let mut tls = tokio::select! {
            biased;
            _ = wait_shutdown(shutdown_rx) => return Ok(()),
            _ = wait_shutdown(node_stop_rx) => return Ok(()),
            r = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp)) => {
                r.map_err(|_| format!("TLS_TIMEOUT {}:{}", relay.host, relay.port))?
                    .map_err(|e| format!("TLS_HANDSHAKE_FAILED {}: {e}", relay.node_id))?
            }
        };

        // Post-handshake constant-time leaf certificate SHA-256 assertion
        {
            let (_, conn) = tls.get_ref();
            let leaf = conn
                .peer_certificates()
                .and_then(|c| c.first())
                .ok_or_else(|| "NO_SERVER_CERT".to_string())?;
            let actual: [u8; 32] = Sha256::digest(leaf.as_ref()).into();
            if !ct_eq(&actual, &expected_pin) {
                return Err("CERT_PIN_MISMATCH".to_string());
            }
        }

        // Send CRLY\x02 preamble
        tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            tls.write_all(WIRE_PREFACE_V2).await?;
            tls.flush().await
        })
        .await
        .map_err(|_| "PREAMBLE_TIMEOUT".to_string())?
        .map_err(|e| format!("PREAMBLE_WRITE_FAILED: {e}"))?;

        // Read 0x01 SERVER_HELLO
        let hello: ServerHelloV2 = match tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            read_frame_with_limit(&mut tls, 64 * 1024),
        )
        .await
        {
            Ok(Ok(Some((FRAME_SERVER_HELLO, payload)))) => serde_json::from_slice(&payload)
                .map_err(|e| format!("BAD_SERVER_HELLO: {e}"))?,
            Ok(Ok(Some((FRAME_ERROR_FRAME, payload)))) => {
                let err = serde_json::from_slice::<ErrorFrame>(&payload).ok();
                return Err(err
                    .map(|e| format!("{}: {}", e.code, e.message))
                    .unwrap_or_else(|| "SERVER_REJECTED_BEFORE_HELLO".to_string()));
            }
            _ => return Err("SERVER_HELLO_FAILED".to_string()),
        };

        if hello.protocol != PROTOCOL_VERSION_V2 {
            return Err(format!("UNEXPECTED_PROTOCOL: {}", hello.protocol));
        }

        // Build & sign 0x02 CLIENT_AUTH (auto-upgrade to tenant_ed25519_v3 / CAT-AUTH-V3 when targeting array)
        let auth_snapshot = self
            .auth
            .lock()
            .map_err(|_| "auth lock poisoned".to_string())?
            .clone();
        let ts = now_ms();
        let auth_req = build_client_auth_v2_or_v3(&auth_snapshot, &hello, &relay.cert_sha256, ts)?;
        let auth_frame = encode_json_frame(FRAME_CLIENT_AUTH, &auth_req)?;
        tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            tls.write_all(&auth_frame).await?;
            tls.flush().await
        })
        .await
        .map_err(|_| "AUTH_WRITE_TIMEOUT".to_string())?
        .map_err(|e| format!("AUTH_WRITE_FAILED: {e}"))?;

        // Read 0x03 AUTH_OK (or 0x7f ERROR_FRAME)
        let auth_ok: AuthOkV2 = match tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            read_frame_with_limit(&mut tls, 256 * 1024),
        )
        .await
        {
            Ok(Ok(Some((FRAME_AUTH_OK, payload)))) => {
                let parsed: AuthOkV2 = serde_json::from_slice(&payload)
                    .map_err(|e| format!("BAD_AUTH_OK: {e}"))?;
                if parsed.domain_context.is_some() {
                    let raw_str = std::str::from_utf8(&payload)
                        .map_err(|_| "BAD_AUTH_OK: invalid UTF-8".to_string())?;
                    parse_jcs_lite_json(raw_str)
                        .map_err(|e| format!("BAD_AUTH_OK_JCS: {e}"))?;
                }
                parsed
            }
            Ok(Ok(Some((FRAME_ERROR_FRAME, payload)))) => {
                let err = serde_json::from_slice::<ErrorFrame>(&payload).unwrap_or(ErrorFrame {
                    req_id: None,
                    code: "AUTH_FAILED".to_string(),
                    message: "server rejected auth".to_string(),
                });
                let _ = self.event_tx.try_send(WireEvent::AuthRejected {
                    node_id: relay.node_id.clone(),
                    code: err.code.clone(),
                    message: err.message.clone(),
                });
                if is_revocation_auth_error(&err.code) || is_revocation_auth_error(&err.message) {
                    self.emit_self_revoked(&relay.node_id, &err.code, &err.message);
                }
                return Err(format!("{}: {}", err.code, err.message));
            }
            _ => return Err("AUTH_OK_READ_FAILED".to_string()),
        };

        // Clear any previous fatal auth error and cache the issued AccountAdmissionCert
        if let Ok(mut e) = self.last_auth_error.lock() {
            *e = None;
        }
        self.update_auth_params(|a| {
            a.account_cert = Some(auth_ok.social_context.account_cert.clone());
            a.admission_card_b64 = None;
            a.device_enroll_token = None;
            a.recovery_enroll = false;
        });

        let (mut reader, mut writer) = tokio::io::split(tls);
        let (tx, mut out_rx) = mpsc::channel::<Vec<u8>>(128);
        let pending = Arc::new(StdMutex::new(HashMap::<String, PendingReply>::new()));
        let last_rtt_ms = Arc::new(AtomicU64::new(0));
        let slot = Arc::new(NodeConnSlot {
            node_id: relay.node_id.clone(),
            tx: tx.clone(),
            pending: Arc::clone(&pending),
            last_rtt_ms: Arc::clone(&last_rtt_ms),
        });

        if let Ok(mut map) = self.conns.lock() {
            map.insert(relay.node_id.clone(), Arc::clone(&slot));
        }
        self.connect_notify.notify_waiters();

        let _ = self
            .event_tx
            .send(WireEvent::Connected {
                node_id: relay.node_id.clone(),
                auth_ok,
                topology_ed25519_pk: hello.topology_ed25519_pk.clone(),
            })
            .await;

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if writer.write_all(&frame).await.is_err() || writer.flush().await.is_err() {
                    break;
                }
            }
            let _ = tokio::time::timeout(Duration::from_secs(1), writer.shutdown()).await;
        });

        let mut ping_ticker = tokio::time::interval(PING_INTERVAL);
        ping_ticker.tick().await;
        let mut ping_seq = 1u64;
        let last_pong_at = Arc::new(AtomicU64::new(now_ms().max(0) as u64));
        let exit_reason;

        loop {
            tokio::select! {
                biased;
                _ = wait_shutdown(shutdown_rx) => {
                    exit_reason = "SHUTDOWN".to_string();
                    break;
                }
                _ = wait_shutdown(node_stop_rx) => {
                    exit_reason = "SHUTDOWN".to_string();
                    break;
                }
                _ = ping_ticker.tick() => {
                    let now_u = now_ms().max(0) as u64;
                    let prev_pong = last_pong_at.load(Ordering::Relaxed);
                    if now_u.saturating_sub(prev_pong) > PONG_TIMEOUT_MS {
                        exit_reason = "PONG_TIMEOUT".to_string();
                        break;
                    }
                    if let Ok(pf) = encode_json_frame(FRAME_PING, &PingFrame { seq: ping_seq, client_ts_ms: now_ms() }) {
                        ping_seq = ping_seq.wrapping_add(1);
                        if tx.try_send(pf).is_err() {
                            exit_reason = "PING_QUEUE_FULL".to_string();
                            break;
                        }
                    }
                }
                frame_res = read_frame_with_limit(&mut reader, MAX_FRAME_PAYLOAD_BYTES) => {
                    match frame_res {
                        Ok(Some((ft, payload))) => {
                            if let Some(fatal) = self.handle_inbound_frame(
                                &relay.node_id,
                                &tx,
                                &pending,
                                &last_rtt_ms,
                                &last_pong_at,
                                ft,
                                payload,
                            ).await {
                                exit_reason = fatal;
                                break;
                            }
                        }
                        Ok(None) => {
                            exit_reason = "EOF".to_string();
                            break;
                        }
                        Err(e) => {
                            exit_reason = format!("READ_ERROR: {e}");
                            break;
                        }
                    }
                }
            }
        }

        if let Ok(mut map) = self.conns.lock() {
            map.remove(&relay.node_id);
        }
        fail_all_pending(&pending, &exit_reason);
        drop(tx);
        drop(slot);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_task).await;

        if exit_reason == "SHUTDOWN" {
            Ok(())
        } else {
            Err(exit_reason)
        }
    }

    async fn handle_inbound_frame(
        &self,
        node_id: &str,
        tx: &mpsc::Sender<Vec<u8>>,
        pending: &Arc<StdMutex<HashMap<String, PendingReply>>>,
        last_rtt_ms: &Arc<AtomicU64>,
        last_pong_at: &Arc<AtomicU64>,
        frame_type: u8,
        payload: Vec<u8>,
    ) -> Option<String> {
        match frame_type {
            FRAME_PING => {
                if let Ok(ping) = serde_json::from_slice::<PingFrame>(&payload) {
                    if let Ok(pong_frame) = encode_json_frame(
                        FRAME_PONG,
                        &PongFrame {
                            seq: ping.seq,
                            client_ts_ms: ping.client_ts_ms,
                            server_ts_ms: now_ms(),
                            node_state: String::new(),
                            free_bytes: 0,
                        },
                    ) {
                        let _ = tx.try_send(pong_frame);
                    }
                }
            }
            FRAME_PONG => {
                let now_u = now_ms().max(0) as u64;
                last_pong_at.store(now_u, Ordering::Relaxed);
                if let Ok(pong) = serde_json::from_slice::<PongFrame>(&payload) {
                    let rtt = now_ms().saturating_sub(pong.client_ts_ms).max(1) as u64;
                    last_rtt_ms.store(rtt, Ordering::Relaxed);
                }
            }
            FRAME_RELAY_ENVELOPE => {
                if let Ok(envelope) = serde_json::from_slice::<WireRelayEnvelope>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::InboundEnvelope {
                            node_id: node_id.to_string(),
                            envelope,
                        })
                        .await;
                }
            }
            FRAME_ENVELOPE_ACK => {
                if let Ok(ack) = serde_json::from_slice::<EnvelopeAck>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&ack.req_id));
                    if let Some(PendingReply::EnvelopeAck(tx)) = waiter {
                        let _ = tx.send(Ok(ack));
                    }
                }
            }
            FRAME_STATE_TRACK_UPDATE => {
                if let Ok(state) = serde_json::from_slice::<StateTrackUpdate>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::StateTrack {
                            node_id: node_id.to_string(),
                            state,
                        })
                        .await;
                }
            }
            FRAME_RANGE_SYNC_RES => {
                if let Ok(res) = serde_json::from_slice::<RangeSyncRes>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&res.req_id));
                    if let Some(PendingReply::RangeSync(tx)) = waiter {
                        let _ = tx.send(Ok(res));
                    }
                }
            }
            FRAME_BUNDLE_COMPLETE => {
                if let Ok(bc) = serde_json::from_slice::<BundleComplete>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&bc.req_id));
                    if let Some(PendingReply::BundleComplete(tx)) = waiter {
                        let _ = tx.send(Ok(bc));
                    }
                }
            }
            FRAME_BUNDLE_DOWNLOAD_RES => {
                if let Ok((hdr, chunk)) = decode_hybrid_payload::<BundleDownloadResHeader>(&payload)
                {
                    let dl_tx = pending.lock().ok().and_then(|m| match m.get(&hdr.req_id) {
                        Some(PendingReply::BundleDownload(tx)) => Some(tx.clone()),
                        _ => None,
                    });
                    if let Some(tx) = dl_tx {
                        let _ = tx.send(Ok((hdr, chunk.to_vec()))).await;
                    }
                }
            }
            FRAME_SOCIAL_RESULT => {
                if let Ok(res) = serde_json::from_slice::<SocialControlRes>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&res.req_id));
                    if let Some(PendingReply::SocialControl(tx)) = waiter {
                        let _ = tx.send(Ok(res));
                    }
                }
            }
            FRAME_SUBSCRIPTIONS_ACK => {
                if let Ok(ack) = serde_json::from_slice::<SubscriptionsUpdateAck>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&ack.req_id));
                    if let Some(PendingReply::SubAck(tx)) = waiter {
                        let _ = tx.send(Ok(ack));
                    }
                }
            }
            FRAME_PUBLIC_TOPOLOGY_UPDATE => {
                if let Ok(topology) = serde_json::from_slice::<PublicTopology>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::PublicTopology {
                            node_id: node_id.to_string(),
                            topology,
                        })
                        .await;
                }
            }
            FRAME_SOCIAL_EVENT => {
                if let Ok(event) = serde_json::from_slice::<SocialEventFrame>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::SocialEvent {
                            node_id: node_id.to_string(),
                            event,
                        })
                        .await;
                }
            }
            FRAME_DOMAIN_RESULT => {
                if let Ok(res) = serde_json::from_slice::<DomainControlWireRes>(&payload) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&res.req_id));
                    if let Some(PendingReply::DomainControl(tx)) = waiter {
                        let _ = tx.send(Ok(res));
                    }
                }
            }
            FRAME_DOMAIN_TOPOLOGY_UPDATE => {
                if payload.len() <= MAX_DOMAIN_TOPOLOGY_BYTES {
                    if let Ok(raw_json) = String::from_utf8(payload) {
                        let _ = self
                            .event_tx
                            .send(WireEvent::DomainTopologyUpdated {
                                node_id: node_id.to_string(),
                                raw_json,
                            })
                            .await;
                    }
                }
            }
            FRAME_DOMAIN_EVENT => {
                if let Ok(raw_str) = std::str::from_utf8(&payload) {
                    if let Ok(strict_val) = parse_jcs_lite_json(raw_str) {
                        if let Ok(ev) = serde_json::from_value::<DomainEventWireFrame>(strict_val) {
                            let _ = self
                                .event_tx
                                .send(WireEvent::DomainEvent {
                                    node_id: node_id.to_string(),
                                    event: ev.event,
                                    domain_id: ev.domain_id,
                                    payload: ev.payload,
                                    created_at_ms: ev.created_at_ms,
                                })
                                .await;
                        }
                    }
                }
            }
            FRAME_PEER_PRESENCE => {
                if let Ok(presence) = serde_json::from_slice::<PeerPresence>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::PeerPresence {
                            node_id: node_id.to_string(),
                            presence,
                        })
                        .await;
                }
            }
            FRAME_DRAIN_NOTICE => {
                if let Ok(notice) = serde_json::from_slice::<DrainNotice>(&payload) {
                    let _ = self
                        .event_tx
                        .send(WireEvent::DrainNotice {
                            node_id: node_id.to_string(),
                            notice,
                        })
                        .await;
                }
            }
            FRAME_ERROR_FRAME => {
                if let Ok(err) = serde_json::from_slice::<ErrorFrame>(&payload) {
                    if let Some(ref rid) = err.req_id {
                        let msg = format!("{}: {}", err.code, err.message);
                        let waiter = pending.lock().ok().and_then(|mut m| m.remove(rid));
                        match waiter {
                            Some(PendingReply::SocialControl(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::DomainControl(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::EnvelopeAck(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::RangeSync(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::SubAck(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::BundleComplete(tx)) => {
                                let _ = tx.send(Err(msg));
                            }
                            Some(PendingReply::BundleDownload(tx)) => {
                                let _ = tx.send(Err(msg)).await;
                            }
                            None => {}
                        }
                    } else if is_revocation_auth_error(&err.code)
                        || is_revocation_auth_error(&err.message)
                    {
                        self.emit_self_revoked(node_id, &err.code, &err.message);
                        return Some(format!("{}: {}", err.code, err.message));
                    }
                }
            }
            _ => {}
        }
        None
    }

    #[cfg(test)]
    pub(crate) fn start_mock_for_test(
        auth: SocialAuthParams,
        node_id: &str,
        event_tx: mpsc::Sender<WireEvent>,
    ) -> (Arc<Self>, mpsc::Receiver<Vec<u8>>) {
        let (shutdown_tx, _) = watch::channel(false);
        let (tx, rx) = mpsc::channel::<Vec<u8>>(128);
        let slot = Arc::new(NodeConnSlot {
            node_id: node_id.to_string(),
            tx,
            pending: Arc::new(StdMutex::new(HashMap::new())),
            last_rtt_ms: Arc::new(AtomicU64::new(5)),
        });
        let mut conns = HashMap::new();
        conns.insert(node_id.to_string(), slot);
        let pool = Arc::new(Self {
            auth: Arc::new(StdMutex::new(auth)),
            workers: Arc::new(StdMutex::new(HashMap::new())),
            conns: Arc::new(StdMutex::new(conns)),
            last_auth_error: Arc::new(StdMutex::new(None)),
            connect_notify: Arc::new(Notify::new()),
            closed: Arc::new(AtomicBool::new(false)),
            revoked_halt: Arc::new(AtomicBool::new(false)),
            shutdown_tx,
            event_tx,
        });
        (pool, rx)
    }

    #[cfg(test)]
    pub(crate) async fn inject_mock_inbound_frame(
        &self,
        node_id: &str,
        frame_type: u8,
        payload: Vec<u8>,
    ) -> Option<String> {
        let slot = self.conns.lock().ok()?.get(node_id).cloned()?;
        let last_pong = Arc::new(AtomicU64::new(now_ms().max(0) as u64));
        self.handle_inbound_frame(
            node_id,
            &slot.tx,
            &slot.pending,
            &slot.last_rtt_ms,
            &last_pong,
            frame_type,
            payload,
        )
        .await
    }
}

fn fail_all_pending(pending: &Arc<StdMutex<HashMap<String, PendingReply>>>, reason: &str) {
    if let Ok(mut guard) = pending.lock() {
        for (_, waiter) in guard.drain() {
            let err = reason.to_string();
            match waiter {
                PendingReply::SocialControl(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::DomainControl(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::EnvelopeAck(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::RangeSync(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::SubAck(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::BundleComplete(tx) => {
                    let _ = tx.send(Err(err));
                }
                PendingReply::BundleDownload(tx) => {
                    let _ = tx.try_send(Err(err));
                }
            }
        }
    }
}

async fn wait_shutdown(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn crly_v2_json_and_hybrid_frames_roundtrip() {
        let ctrl = SocialControlReq {
            req_id: "sc_01".to_string(),
            action: "list_rooms".to_string(),
            params: serde_json::json!({ "include_blocked": true }),
        };
        let f1 = encode_json_frame(FRAME_SOCIAL_CONTROL, &ctrl).unwrap();
        assert_eq!(f1[0], 0x50);

        let dl_hdr = BundleDownloadResHeader {
            req_id: "bdl_01".to_string(),
            bundle_id: "bnd_test".to_string(),
            offset: 0,
            total_bytes: 5,
            eof: true,
        };
        let f2 = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &dl_hdr, b"hello").unwrap();
        assert_eq!(f2[0], 0x24);

        let mut combined = Vec::new();
        combined.extend_from_slice(&f1);
        combined.extend_from_slice(&f2);
        let mut cursor = std::io::Cursor::new(combined);

        let (ft1, p1) = read_frame_with_limit(&mut cursor, 65536).await.unwrap().unwrap();
        assert_eq!(ft1, FRAME_SOCIAL_CONTROL);
        let parsed_ctrl: SocialControlReq = serde_json::from_slice(&p1).unwrap();
        assert_eq!(parsed_ctrl.action, "list_rooms");

        let (ft2, p2) = read_frame_with_limit(&mut cursor, 65536).await.unwrap().unwrap();
        assert_eq!(ft2, FRAME_BUNDLE_DOWNLOAD_RES);
        let (parsed_hdr, bin): (BundleDownloadResHeader, &[u8]) =
            decode_hybrid_payload(&p2).unwrap();
        assert_eq!(parsed_hdr.bundle_id, "bnd_test");
        assert!(parsed_hdr.eof);
        assert_eq!(bin, b"hello");

        assert!(read_frame_with_limit(&mut cursor, 65536).await.unwrap().is_none());
    }

    #[test]
    fn cert_pin_verifier_enforces_exact_sha256_and_sni() {
        let fake_der = b"catlink-relay-test-leaf-certificate-der";
        let expected: [u8; 32] = Sha256::digest(fake_der).into();
        let expected_hex = hex::encode(expected);
        assert_eq!(normalize_cert_pin_sha256(&expected_hex).unwrap(), expected);
        assert!(normalize_cert_pin_sha256("").is_err());
        assert!(normalize_cert_pin_sha256("zzzz").is_err());

        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let verifier = PinnedLeafCertVerifier::new(expected, provider.signature_verification_algorithms);
        assert!(verifier.verify_leaf_der(fake_der).is_ok());
        assert!(verifier.verify_leaf_der(b"mitm-other-cert").is_err());
        assert!(verifier.verify_leaf_der(&[]).is_err());

        assert_eq!(resolve_sni_hostname("").unwrap(), DEFAULT_RELAY_SNI);
        assert_eq!(
            resolve_sni_hostname("catrelay-v1.internal").unwrap(),
            "catrelay-v1.internal"
        );
        assert!(resolve_sni_hostname("198.51.100.10").is_err());
        assert!(resolve_sni_hostname("bad host!").is_err());
    }

    #[tokio::test]
    async fn wire_handles_server_ping_revocation_halt_ensure_relays_and_streaming_download() {
        use crate::social::crypto::{derive_account_identity, ed25519_pk_from_seed, random_bytes, sign_device_cert};

        let seed = random_bytes::<32>();
        let id = derive_account_identity(&seed);
        let dev_seed = random_bytes::<32>();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);
        let cert = sign_device_cert(&id, "d_wire_test", &dev_pk, "PC", "windows", now_ms()).unwrap();
        let auth = SocialAuthParams {
            uid: id.uid.clone(),
            device_id: "d_wire_test".to_string(),
            device_ed25519_seed: dev_seed,
            account_ed25519_seed: id.ed25519_seed,
            device_cert: cert,
            account_cert: None,
            admission_card_b64: None,
            device_enroll_token: None,
            recovery_enroll: false,
            subscribed_entities: vec![format!("u:{}", id.uid)],
            array_domain_id: None,
            array_access_pass_a1: None,
            array_tenant_grant_cert: None,
            array_operator_delegation_cert: None,
        };

        let (ev_tx, mut ev_rx) = mpsc::channel(32);
        let (pool, mut out_rx) = SocialWirePool::start_mock_for_test(auth.clone(), "node-a", ev_tx);

        // 1. Server FRAME_PING -> immediate FRAME_PONG reply
        let ping_payload = serde_json::to_vec(&PingFrame {
            seq: 42,
            client_ts_ms: 1_797_300_000_000,
        })
        .unwrap();
        assert!(pool
            .inject_mock_inbound_frame("node-a", FRAME_PING, ping_payload)
            .await
            .is_none());
        let raw_pong = out_rx.recv().await.expect("expected pong frame");
        let mut cursor = std::io::Cursor::new(raw_pong);
        let (ft, pl) = read_frame_with_limit(&mut cursor, 4096).await.unwrap().unwrap();
        assert_eq!(ft, FRAME_PONG);
        let pong: PongFrame = serde_json::from_slice(&pl).unwrap();
        assert_eq!(pong.seq, 42);
        assert_eq!(pong.client_ts_ms, 1_797_300_000_000);

        // 2. Streaming download_bundle_cbin_v2_to_file writes chunks directly to disk and sends release ack
        let dl_pool = Arc::clone(&pool);
        let tmp_dest = std::env::temp_dir().join(format!("catlink-wire-dl-{}.cbin", std::process::id()));
        let _ = std::fs::remove_file(&tmp_dest);
        let dest_for_task = tmp_dest.clone();
        let dl_task = tokio::spawn(async move {
            dl_pool
                .download_bundle_cbin_v2_to_file(Some("node-a"), "bnd_stream_test_1", "u_a:d_1", &dest_for_task)
                .await
        });
        let req_raw = out_rx.recv().await.expect("download req frame");
        let mut rc = std::io::Cursor::new(req_raw);
        let (rft, rpl) = read_frame_with_limit(&mut rc, 4096).await.unwrap().unwrap();
        assert_eq!(rft, FRAME_BUNDLE_DOWNLOAD_REQ);
        let dreq: BundleDownloadReq = serde_json::from_slice(&rpl).unwrap();
        assert_eq!(dreq.bundle_id, "bnd_stream_test_1");

        // Feed two chunks
        let chunk1 = b"hello-stream-";
        let chunk2 = b"world-v2!";
        let total = (chunk1.len() + chunk2.len()) as u64;
        let h1 = BundleDownloadResHeader {
            req_id: dreq.req_id.clone(),
            bundle_id: dreq.bundle_id.clone(),
            offset: 0,
            total_bytes: total,
            eof: false,
        };
        let f1 = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &h1, chunk1).unwrap();
        pool.inject_mock_inbound_frame("node-a", FRAME_BUNDLE_DOWNLOAD_RES, f1[5..].to_vec())
            .await;
        let h2 = BundleDownloadResHeader {
            req_id: dreq.req_id.clone(),
            bundle_id: dreq.bundle_id.clone(),
            offset: chunk1.len() as u64,
            total_bytes: total,
            eof: true,
        };
        let f2 = encode_hybrid_frame(FRAME_BUNDLE_DOWNLOAD_RES, &h2, chunk2).unwrap();
        pool.inject_mock_inbound_frame("node-a", FRAME_BUNDLE_DOWNLOAD_RES, f2[5..].to_vec())
            .await;

        let downloaded_len = dl_task.await.unwrap().expect("download ok");
        assert_eq!(downloaded_len, total);
        assert_eq!(std::fs::read(&tmp_dest).unwrap(), b"hello-stream-world-v2!");
        let _ = std::fs::remove_file(&tmp_dest);
        // Expect 0x25 BUNDLE_RELEASE_ACK
        let ack_raw = out_rx.recv().await.expect("release ack frame");
        assert_eq!(ack_raw[0], FRAME_BUNDLE_RELEASE_ACK);

        // 3. Fatal DEVICE_REVOKED frame sets revoked_halt and emits SelfDeviceRevoked
        let err_pl = serde_json::to_vec(&ErrorFrame {
            req_id: None,
            code: "DEVICE_REVOKED".to_string(),
            message: "this device was revoked by owner".to_string(),
        })
        .unwrap();
        let fatal = pool
            .inject_mock_inbound_frame("node-a", FRAME_ERROR_FRAME, err_pl)
            .await;
        assert!(fatal.is_some());
        assert!(pool.is_revoked_halted());
        let ev = ev_rx.recv().await.expect("SelfDeviceRevoked event");
        match ev {
            WireEvent::SelfDeviceRevoked { code, .. } => assert_eq!(code, "DEVICE_REVOKED"),
            other => panic!("unexpected event: {other:?}"),
        }
        pool.shutdown();

        // 4. ensure_relays updates modified endpoints and removes retired nodes
        let (ev_tx2, _ev_rx2) = mpsc::channel(8);
        let pool2 = SocialWirePool::start(auth, Vec::new(), ev_tx2);
        let ep1 = CardRelayEndpoint {
            node_id: "r1".to_string(),
            host: "127.0.0.1".to_string(),
            port: 1,
            cert_sha256: "11".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };
        let ep2 = CardRelayEndpoint {
            node_id: "r2".to_string(),
            host: "127.0.0.1".to_string(),
            port: 2,
            cert_sha256: "22".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };
        pool2.ensure_relays(&[ep1.clone(), ep2.clone()]);
        assert_eq!(pool2.workers.lock().unwrap().len(), 2);

        // Update r1 cert_sha256 and remove r2
        let ep1_rot = CardRelayEndpoint {
            cert_sha256: "33".repeat(32),
            port: 443,
            ..ep1
        };
        pool2.ensure_relays(&[ep1_rot.clone()]);
        {
            let w = pool2.workers.lock().unwrap();
            assert_eq!(w.len(), 1);
            assert!(w.contains_key("r1"));
            assert!(!w.contains_key("r2"));
            assert_eq!(w["r1"].endpoint.cert_sha256, "33".repeat(32));
            assert_eq!(w["r1"].endpoint.port, 443);
        }
        pool2.shutdown();
    }

    #[tokio::test]
    async fn wire_v3_auth_frame_fields_and_0x60_to_0x63_routing() {
        use crate::social::array_pass::{
            derive_domain_id, encode_array_access_pass_a1, sign_delegation_cert, verify_auth_v3,
            ArrayAccessPassInput,
        };
        use crate::social::crypto::{
            derive_account_identity, ed25519_pk_from_seed, random_bytes, sign_device_cert,
        };

        let seed = random_bytes::<32>();
        let id = derive_account_identity(&seed);
        let dev_seed = random_bytes::<32>();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);
        let dev_cert =
            sign_device_cert(&id, "d_v3_wire", &dev_pk, "PC", "windows", now_ms()).unwrap();

        let root_seed = [0x11u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let domain_id = derive_domain_id(&root_pk);
        let now_sec = 1_797_336_500u32;
        let ts = (now_sec as i64) * 1000;
        let relay = CardRelayEndpoint {
            node_id: "node-sh-1".to_string(),
            host: "198.51.100.10".to_string(),
            port: 443,
            cert_sha256: "aa".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };
        let encoded_a1 = encode_array_access_pass_a1(&ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: root_seed,
            operator_cert: None,
            pass_id_raw16: Some([0x77u8; 16]),
            issued_at_sec: now_sec - 30,
            exp_sec: now_sec + 3600,
            max_uses: 1,
            quota_mb: 256,
            allow_full_tenant: true,
            allow_remote_relay: false,
            bound_uid: Some(&id.uid),
            label: "WireTest",
            domain_name: "WireArray",
            bootstrap_nodes: &[relay.clone()],
        })
        .unwrap();
        let op_cert = sign_delegation_cert(
            &root_seed,
            Some("dlg_0011223344556677"),
            &hex::encode(dev_pk),
            "domain_operator",
            "OpPC",
            &["*".to_string()],
            &["issue_pass", "kick_tenant"],
            now_sec - 60,
            now_sec + 86_400,
        )
        .unwrap();

        let hello_v3 = ServerHelloV2 {
            protocol: PROTOCOL_VERSION_V2.to_string(),
            node_id: "node-sh-1".to_string(),
            node_state: "ACTIVE".to_string(),
            cert_sha256: "aa".repeat(32),
            topology_ed25519_pk: "bb".repeat(32),
            epoch: 2,
            server_time_ms: ts,
            challenge: "chg_v3_test_123456".to_string(),
            capabilities: vec!["logical_array_v3".to_string()],
            limits: None,
            node_ed25519_pk: Some("cc".repeat(32)),
            domain_id: Some(domain_id.clone()),
            domain_root_pk: Some(hex::encode(root_pk)),
            domain_epoch: Some(2),
        };

        // 1. With logical array credentials targeting same domain -> upgrades to tenant_ed25519_v3
        let auth_v3 = SocialAuthParams {
            uid: id.uid.clone(),
            device_id: "d_v3_wire".to_string(),
            device_ed25519_seed: dev_seed,
            account_ed25519_seed: id.ed25519_seed,
            device_cert: dev_cert.clone(),
            account_cert: None,
            admission_card_b64: None,
            device_enroll_token: Some("enr_tok_123".to_string()),
            recovery_enroll: false,
            subscribed_entities: vec![format!("u:{}", id.uid)],
            array_domain_id: Some(domain_id.clone()),
            array_access_pass_a1: Some(encoded_a1.uri.clone()),
            array_tenant_grant_cert: None,
            array_operator_delegation_cert: Some(serde_json::to_value(&op_cert).unwrap()),
        };
        let built_v3 =
            build_client_auth_v2_or_v3(&auth_v3, &hello_v3, &relay.cert_sha256, ts).unwrap();
        let v3_json = serde_json::to_value(&built_v3).unwrap();
        assert_eq!(v3_json["auth_mode"], "tenant_ed25519_v3");
        assert_eq!(v3_json["auth_sig_version"], 3);
        assert_eq!(v3_json["domain_id"], domain_id);
        assert_eq!(v3_json["access_pass_a1"], encoded_a1.uri);
        assert!(v3_json["operator_delegation_cert"].is_object());
        assert!(v3_json.get("access_pass_uri").is_none());
        assert!(v3_json.get("delegation_cert").is_none());

        let enroll_sha = hex::encode(Sha256::digest(b"enr_tok_123"));
        assert!(verify_auth_v3(
            &dev_pk,
            &AuthV3SignParams {
                challenge: &hello_v3.challenge,
                node_id: &hello_v3.node_id,
                cert_sha256: &hello_v3.cert_sha256,
                domain_id: &domain_id,
                uid: &id.uid,
                device_id: "d_v3_wire",
                auth_mode: "tenant_ed25519_v3",
                pass_or_grant_id: &encoded_a1.pass_id,
                enroll_token_sha256: &enroll_sha,
                timestamp_ms: ts,
            },
            &built_v3.device_sig_hex,
        ));

        // 2. Without array credentials (or non-matching server domain_id) -> stays user_ed25519_v2
        let auth_v2_only = SocialAuthParams {
            array_domain_id: None,
            array_access_pass_a1: None,
            array_tenant_grant_cert: None,
            array_operator_delegation_cert: None,
            ..auth_v3.clone()
        };
        let built_v2 =
            build_client_auth_v2_or_v3(&auth_v2_only, &hello_v3, &relay.cert_sha256, ts).unwrap();
        let v2_json = serde_json::to_value(&built_v2).unwrap();
        assert_eq!(v2_json["auth_mode"], "user_ed25519_v2");
        assert!(v2_json.get("auth_sig_version").is_none());
        assert!(v2_json.get("access_pass_a1").is_none());
        assert!(v2_json.get("operator_delegation_cert").is_none());

        let mut other_hello = hello_v3.clone();
        other_hello.domain_id = Some("dom_ffffffffffffffff".to_string());
        let built_mismatch =
            build_client_auth_v2_or_v3(&auth_v3, &other_hello, &relay.cert_sha256, ts).unwrap();
        assert_eq!(built_mismatch.auth_mode, "user_ed25519_v2");

        // 3. 0x60/0x61 RPC correlation + 0x62 raw DomainTopology + 0x63 payload/data & JCS rejection
        let (ev_tx, mut ev_rx) = mpsc::channel(16);
        let (pool, mut out_rx) = SocialWirePool::start_mock_for_test(auth_v3, "node-sh-1", ev_tx);

        let rpc_pool = Arc::clone(&pool);
        let rpc_task = tokio::spawn(async move {
            rpc_pool
                .send_domain_control(
                    "get_array_status",
                    serde_json::json!({}),
                    Some(Duration::from_secs(3)),
                )
                .await
        });
        let raw_req = out_rx.recv().await.expect("expected 0x60 frame");
        let mut cur = std::io::Cursor::new(raw_req);
        let (ft, pl) = read_frame_with_limit(&mut cur, 4096).await.unwrap().unwrap();
        assert_eq!(ft, FRAME_DOMAIN_CONTROL);
        let req_parsed: DomainControlWireReq = serde_json::from_slice(&pl).unwrap();
        assert_eq!(req_parsed.action, "get_array_status");

        let res_payload = serde_json::to_vec(&DomainControlWireRes {
            req_id: req_parsed.req_id,
            action: "get_array_status".to_string(),
            ok: true,
            data: Some(serde_json::json!({ "epoch": 2 })),
            error_code: None,
            error_message: None,
        })
        .unwrap();
        pool.inject_mock_inbound_frame("node-sh-1", FRAME_DOMAIN_RESULT, res_payload)
            .await;
        let rpc_res = rpc_task.await.unwrap().expect("0x61 reply correlated");
        assert!(rpc_res.ok);
        assert_eq!(rpc_res.data.unwrap()["epoch"], 2);

        // 0x62 raw DomainTopology JSON (no wrapper object)
        let raw_topo = format!(r#"{{"v":1,"domain_id":"{domain_id}","epoch":5}}"#);
        pool.inject_mock_inbound_frame(
            "node-sh-1",
            FRAME_DOMAIN_TOPOLOGY_UPDATE,
            raw_topo.as_bytes().to_vec(),
        )
        .await;
        match ev_rx.recv().await.expect("expected 0x62 event") {
            WireEvent::DomainTopologyUpdated { node_id, raw_json } => {
                assert_eq!(node_id, "node-sh-1");
                assert_eq!(raw_json, raw_topo);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        // 0x63 with canonical `"payload"` field
        let ev_payload_raw = serde_json::json!({
            "event": "delegation_revoked",
            "domain_id": domain_id,
            "payload": { "delegation_id": "dlg_0011223344556677" },
            "created_at_ms": ts
        })
        .to_string();
        pool.inject_mock_inbound_frame(
            "node-sh-1",
            FRAME_DOMAIN_EVENT,
            ev_payload_raw.into_bytes(),
        )
        .await;
        match ev_rx.recv().await.expect("expected 0x63 payload event") {
            WireEvent::DomainEvent {
                event,
                payload,
                created_at_ms,
                ..
            } => {
                assert_eq!(event, "delegation_revoked");
                assert_eq!(payload["delegation_id"], "dlg_0011223344556677");
                assert_eq!(created_at_ms, ts);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        // 0x63 with duplicate key MUST be dropped by parse_jcs_lite_json
        let dup_raw = format!(
            r#"{{"event":"tenant_kicked","domain_id":"{domain_id}","payload":{{"uid":"u_11111111111111111111","uid":"u_22222222222222222222"}},"created_at_ms":{ts}}}"#
        );
        pool.inject_mock_inbound_frame("node-sh-1", FRAME_DOMAIN_EVENT, dup_raw.into_bytes())
            .await;
        assert!(ev_rx.try_recv().is_err(), "duplicate-key 0x63 frame must be rejected");

        pool.shutdown();
    }
}
