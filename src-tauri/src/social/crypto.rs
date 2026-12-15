#![allow(dead_code)]

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine as _;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::net::{Ipv4Addr, Ipv6Addr};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

type HmacSha256 = Hmac<Sha256>;

pub const WIRE_PREFACE_V2: &[u8; 5] = b"CRLY\x02";
pub const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub const DEFAULT_RELAY_SNI: &str = "catrelay-v1.internal";
pub const CBIN_V2_MAGIC: &[u8; 5] = b"CBIN\x02";
pub const CBIN_V2_HEADER_BYTES: usize = 30;
pub const CBIN_V2_MIN_CHUNK_PLAIN_SIZE: u32 = 4096;
pub const CBIN_V2_MAX_CHUNK_PLAIN_SIZE: u32 = 4 * 1024 * 1024;
pub const CBIN_V2_DEFAULT_CHUNK_SIZE: u32 = 262_144;
pub const CBIN_V2_MAX_PLAIN_BYTES: u64 = 32 * 1024 * 1024;
pub const CBIN_V2_MAX_WIRE_BYTES: u64 = CBIN_V2_MAX_PLAIN_BYTES + 64 * 1024;
pub const BUCKET_DURATION_MS: i64 = 21_600_000; // 6 hours

pub const ENC_SCHEME_DM_E2EE_V2: &str = "dm_e2ee_v2";
pub const ENC_SCHEME_ACCOUNT_SYNC_V2: &str = "account_sync_v2";
pub const ENC_SCHEME_ROOM_SK_V2: &str = "room_sk_v2";

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct CardRelayEndpoint {
    pub node_id: String,
    pub host: String,
    pub port: u16,
    pub cert_sha256: String,
    pub sni: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedAdmissionTicket {
    pub v: u8,
    pub tid: String,
    pub issuer_node_id: String,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub adm_sig_hex: String,
    pub raw_adm_body_hex: String,
}

#[derive(Clone, Debug)]
pub struct AdmissionTicketInput {
    pub tid_raw8: [u8; 8],
    pub issuer_node_id: String,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub owner_ed25519_seed: [u8; 32],
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedFriendCardF1 {
    pub v: u8,
    pub flags: u8,
    pub reusable: bool,
    pub uid: String,
    pub safety_code: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub card_ver: u32,
    pub cid: String,
    pub card_exp_sec: u32,
    pub display_name: String,
    pub home_relays: Vec<CardRelayEndpoint>,
    pub admission: Option<DecodedAdmissionTicket>,
    pub card_sig_hex: String,
}

#[derive(Clone, Debug)]
pub struct EncodedFriendCardF1 {
    pub uri: String,
    pub raw_bytes: Vec<u8>,
    pub cid: String,
    pub card_sig_hex: String,
    pub adm_sig_hex: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedMigrationD1 {
    pub v: u8,
    pub flags: u8,
    pub uid: String,
    pub account_ed25519_pk: String,
    pub transfer_key_hex: String,
    pub nonce_hex: String,
    pub exp_sec: u32,
    pub device_enroll_token: String,
    pub confirm_6: String,
    pub account_master_seed_hex: String,
    pub home_relays: Vec<CardRelayEndpoint>,
}

#[derive(Clone, Debug)]
pub struct EncodedMigrationD1 {
    pub uri: String,
    pub raw_bytes: Vec<u8>,
    pub confirm_6: String,
    pub d1_key_hex: String,
    pub d1_aad_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DeviceCert {
    pub v: u8,
    pub uid: String,
    pub device_id: String,
    pub device_ed25519_pk: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub label: String,
    pub platform: String,
    pub issued_at_ms: i64,
    pub sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DeviceRevocationNotice {
    pub v: u8,
    pub uid: String,
    pub device_id: String,
    pub revoked_at_ms: i64,
    pub owner_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct KeyWrapV2 {
    pub v: u8,
    pub room_id: String,
    pub new_epoch: u64,
    pub sender_uid: String,
    pub recipient_uid: String,
    pub eph_x25519_pk: String,
    pub nonce_hex: String,
    pub wrapped_key_b64: String,
    pub wrap_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SocialEnvelopeV2 {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub req_id: String,
    pub msg_id: String,
    #[serde(default)]
    pub dedupe_key: String,
    pub from_peer: String,
    pub from_uid: String,
    #[serde(default)]
    pub from_machine: String,
    pub target_entity: String,
    pub origin_kind: String,
    pub enc_scheme: String,
    pub key_epoch: u64,
    pub key_id: String,
    pub msg_salt_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_device_cert: Option<DeviceCert>,
    pub sender_sig_hex: String,
    pub created_at_ms: i64,
    pub ttl_sec: u64,
    pub compression: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
}

#[derive(Clone, Debug)]
pub struct EncryptedSocialEnvelope {
    pub envelope: SocialEnvelopeV2,
    pub msg_key: [u8; 32],
    pub aad: Vec<u8>,
    pub sig_digest: [u8; 32],
}

#[derive(Clone, Debug)]
pub struct DerivedAccountIdentity {
    pub master_seed: [u8; 32],
    pub uid: String,
    pub safety_code: String,
    pub ed25519_seed: [u8; 32],
    pub ed25519_pk: [u8; 32],
    pub x25519_sk: [u8; 32],
    pub x25519_pk: [u8; 32],
    pub account_sync_key: [u8; 32],
    pub local_store_key: [u8; 32],
}

#[derive(Clone, Debug)]
pub struct ClusterAuthorityKeys {
    pub topology_ed_seed: [u8; 32],
    pub topology_ed_pk: [u8; 32],
    pub issuer_ed_seed: [u8; 32],
    pub issuer_ed_pk: [u8; 32],
}

#[derive(Clone, Debug)]
pub struct CbinV2Encoded {
    pub cbin_bytes: Vec<u8>,
    pub header_hex: String,
    pub plain_sha256: String,
    pub bundle_sha256: String,
    pub num_chunks: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CbinV2Header {
    pub chunk_plain_size: u32,
    pub plain_total: u64,
    pub base_nonce: [u8; 12],
}

#[derive(Clone, Debug)]
pub struct CbinV2DecryptedFile {
    pub plain_bytes: u64,
    pub plain_sha256: String,
    pub bundle_sha256: String,
}

// ---- Core Utilities ----

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

pub fn hmac_sha256_hex(key: &[u8], msg: &[u8]) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(msg);
    hex::encode(mac.finalize().into_bytes())
}

pub fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = [0u8; 32];
    hk.expand(info, &mut okm)
        .expect("HKDF-SHA256 32B expand cannot fail");
    okm
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    OsRng.fill_bytes(&mut buf);
    buf
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn clamp_x25519(mut raw: [u8; 32]) -> [u8; 32] {
    raw[0] &= 248;
    raw[31] &= 127;
    raw[31] |= 64;
    raw
}

pub fn hex_to_array<const N: usize>(s: &str, field: &str) -> Result<[u8; N], String> {
    let bytes = hex::decode(s.trim()).map_err(|_| format!("invalid hex for {field}"))?;
    if bytes.len() != N {
        return Err(format!("{field} must be {N} bytes, got {}", bytes.len()));
    }
    let mut arr = [0u8; N];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

pub fn assert_no_pipe(s: &str, field: &str) -> Result<(), String> {
    if s.contains('|') {
        return Err(format!("{field} must not contain '|'"));
    }
    Ok(())
}

pub fn canonicalize_json(val: &serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = serde_json::Map::new();
            for k in keys {
                out.insert(k.clone(), canonicalize_json(&map[k]));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

pub fn ed25519_pk_from_seed(seed: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(seed).verifying_key().to_bytes()
}

pub fn ed25519_sign(seed: &[u8; 32], msg: &[u8]) -> [u8; 64] {
    SigningKey::from_bytes(seed).sign(msg).to_bytes()
}

pub fn ed25519_verify(pub_bytes: &[u8; 32], msg: &[u8], sig_bytes: &[u8; 64]) -> bool {
    let Ok(vk) = VerifyingKey::from_bytes(pub_bytes) else {
        return false;
    };
    let sig = Signature::from_bytes(sig_bytes);
    vk.verify(msg, &sig).is_ok()
}

pub fn x25519_pk_from_sk(sk_raw: [u8; 32]) -> [u8; 32] {
    let clamped = clamp_x25519(sk_raw);
    X25519PublicKey::from(&X25519StaticSecret::from(clamped)).to_bytes()
}

pub fn x25519_shared_secret(priv_raw: [u8; 32], peer_pub: [u8; 32]) -> Result<[u8; 32], String> {
    let sk = X25519StaticSecret::from(clamp_x25519(priv_raw));
    let pk = X25519PublicKey::from(peer_pub);
    let ss = sk.diffie_hellman(&pk).to_bytes();
    if ss.iter().all(|&b| b == 0) {
        return Err("X25519_LOW_ORDER_POINT".to_string());
    }
    Ok(ss)
}

// ---- Identity, Recovery Code & Cluster Authority ----

pub fn derive_uid_from_ed25519_pk(ed_pk: &[u8; 32]) -> String {
    let digest = Sha256::digest(ed_pk);
    format!("u_{}", &hex::encode(digest)[..20])
}

pub fn derive_safety_code(ed_pk: &[u8; 32], x_pk: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(ed_pk);
    h.update(x_pk);
    let hex_str = hex::encode(h.finalize()).to_ascii_uppercase();
    format!("{}-{}-{}", &hex_str[0..4], &hex_str[4..8], &hex_str[8..12])
}

pub fn derive_account_identity(master_seed: &[u8; 32]) -> DerivedAccountIdentity {
    let salt = b"CATLINK-ID-SALT-V2";
    let ed25519_seed = hkdf_sha256_32(master_seed, salt, b"CATLINK-ED25519-ID-V2");
    let ed25519_pk = ed25519_pk_from_seed(&ed25519_seed);
    let x25519_sk = clamp_x25519(hkdf_sha256_32(master_seed, salt, b"CATLINK-X25519-ID-V2"));
    let x25519_pk = x25519_pk_from_sk(x25519_sk);
    let account_sync_key = hkdf_sha256_32(master_seed, salt, b"CATLINK-ACCOUNT-SYNC-V2");
    let local_store_key = hkdf_sha256_32(master_seed, salt, b"CATLINK-LOCAL-STORE-V2");
    let uid = derive_uid_from_ed25519_pk(&ed25519_pk);
    let safety_code = derive_safety_code(&ed25519_pk, &x25519_pk);
    DerivedAccountIdentity {
        master_seed: *master_seed,
        uid,
        safety_code,
        ed25519_seed,
        ed25519_pk,
        x25519_sk,
        x25519_pk,
        account_sync_key,
        local_store_key,
    }
}

pub fn derive_cluster_authority_keys(cluster_secret: &str) -> ClusterAuthorityKeys {
    let salt = b"CATLINK-CLUSTER-SALT-V2";
    let ikm = cluster_secret.as_bytes();
    let topology_ed_seed = hkdf_sha256_32(ikm, salt, b"CATLINK-TOPOLOGY-ED25519-V2");
    let topology_ed_pk = ed25519_pk_from_seed(&topology_ed_seed);
    let issuer_ed_seed = hkdf_sha256_32(ikm, salt, b"CATLINK-ISSUER-ED25519-V2");
    let issuer_ed_pk = ed25519_pk_from_seed(&issuer_ed_seed);
    ClusterAuthorityKeys {
        topology_ed_seed,
        topology_ed_pk,
        issuer_ed_seed,
        issuer_ed_pk,
    }
}

pub fn canonical_dm_id(uid_a: &str, uid_b: &str) -> Result<String, String> {
    let a = uid_a.trim();
    let b = uid_b.trim();
    assert_no_pipe(a, "uid_a")?;
    assert_no_pipe(b, "uid_b")?;
    if !a.starts_with("u_") || !b.starts_with("u_") || a == b {
        return Err(format!("invalid dm pair: {a}, {b}"));
    }
    if a < b {
        Ok(format!("dm:{a}:{b}"))
    } else {
        Ok(format!("dm:{b}:{a}"))
    }
}

pub fn encode_crockford_base32(bytes: &[u8]) -> String {
    let mut bits: u32 = 0;
    let mut value: u32 = 0;
    let mut out = String::new();
    for &b in bytes {
        value = (value << 8) | (b as u32);
        bits += 8;
        while bits >= 5 {
            let idx = ((value >> (bits - 5)) & 31) as usize;
            out.push(CROCKFORD_ALPHABET[idx] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        let idx = ((value << (5 - bits)) & 31) as usize;
        out.push(CROCKFORD_ALPHABET[idx] as char);
    }
    out
}

pub fn decode_crockford_base32(input: &str) -> Result<Vec<u8>, String> {
    let mut bits: u32 = 0;
    let mut value: u32 = 0;
    let mut out = Vec::new();
    let mut any = false;
    for raw_ch in input.chars() {
        if raw_ch.is_ascii_whitespace() || raw_ch == '-' || raw_ch == '_' {
            continue;
        }
        any = true;
        let ch = match raw_ch.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            c => c,
        };
        let pos = CROCKFORD_ALPHABET
            .iter()
            .position(|&b| b as char == ch)
            .ok_or_else(|| format!("invalid Crockford Base32 char '{raw_ch}'"))? as u32;
        value = (value << 5) | pos;
        bits += 5;
        if bits >= 8 {
            out.push(((value >> (bits - 8)) & 0xff) as u8);
            bits -= 8;
        }
    }
    if !any {
        return Err("empty Crockford Base32 input".to_string());
    }
    if bits > 0 && (value & ((1u32 << bits) - 1)) != 0 {
        return Err("non-zero trailing Crockford bits".to_string());
    }
    Ok(out)
}

pub fn encode_recovery_code(seed: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"CATLINK-REC-V2");
    h.update(seed);
    let chk = h.finalize();
    let mut raw35 = [0u8; 35];
    raw35[0..32].copy_from_slice(seed);
    raw35[32..35].copy_from_slice(&chk[0..3]);
    let b32 = encode_crockford_base32(&raw35);
    b32.as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).expect("ASCII Crockford"))
        .collect::<Vec<_>>()
        .join("-")
}

pub fn decode_recovery_code(code: &str) -> Result<[u8; 32], String> {
    let raw = decode_crockford_base32(code)?;
    if raw.len() != 35 {
        return Err(format!("expected 35 bytes (56 chars), got {} bytes", raw.len()));
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&raw[0..32]);
    let mut h = Sha256::new();
    h.update(b"CATLINK-REC-V2");
    h.update(&seed);
    let expected = h.finalize();
    if !ct_eq(&raw[32..35], &expected[0..3]) {
        return Err("RECOVERY_CODE_CHECKSUM_MISMATCH".to_string());
    }
    Ok(seed)
}

// ---- DeviceCert & DeviceRevocationNotice ----

pub fn sign_device_cert(
    account: &DerivedAccountIdentity,
    device_id: &str,
    device_ed25519_pk: &[u8; 32],
    label: &str,
    platform: &str,
    issued_at_ms: i64,
) -> Result<DeviceCert, String> {
    assert_no_pipe(device_id, "device_id")?;
    if device_id.trim().is_empty() {
        return Err("device_id must not be empty".to_string());
    }
    let body = serde_json::json!({
        "v": 2,
        "uid": account.uid,
        "device_id": device_id,
        "device_ed25519_pk": hex::encode(device_ed25519_pk),
        "account_ed25519_pk": hex::encode(account.ed25519_pk),
        "account_x25519_pk": hex::encode(account.x25519_pk),
        "label": label,
        "platform": platform,
        "issued_at_ms": issued_at_ms,
    });
    let canonical = serde_json::to_string(&canonicalize_json(&body))
        .map_err(|e| format!("canonicalize device_cert failed: {e}"))?;
    let msg = format!("CAT-DEVCERT-V2|{canonical}");
    let sig = ed25519_sign(&account.ed25519_seed, msg.as_bytes());
    Ok(DeviceCert {
        v: 2,
        uid: account.uid.clone(),
        device_id: device_id.to_string(),
        device_ed25519_pk: hex::encode(device_ed25519_pk),
        account_ed25519_pk: hex::encode(account.ed25519_pk),
        account_x25519_pk: hex::encode(account.x25519_pk),
        label: label.to_string(),
        platform: platform.to_string(),
        issued_at_ms,
        sig_hex: hex::encode(sig),
    })
}

pub fn verify_device_cert(cert: &DeviceCert) -> bool {
    if cert.v != 2 || cert.device_id.trim().is_empty() || cert.device_id.contains('|') {
        return false;
    }
    let Ok(acct_ed) = hex_to_array::<32>(&cert.account_ed25519_pk, "account_ed25519_pk") else {
        return false;
    };
    if cert.uid != derive_uid_from_ed25519_pk(&acct_ed) {
        return false;
    }
    if hex_to_array::<32>(&cert.device_ed25519_pk, "device_ed25519_pk").is_err()
        || hex_to_array::<32>(&cert.account_x25519_pk, "account_x25519_pk").is_err()
    {
        return false;
    }
    let Ok(sig) = hex_to_array::<64>(&cert.sig_hex, "sig_hex") else {
        return false;
    };
    let mut val = match serde_json::to_value(cert) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if let Some(obj) = val.as_object_mut() {
        obj.remove("sig_hex");
    }
    let canonical = serde_json::to_string(&canonicalize_json(&val)).unwrap_or_default();
    let msg = format!("CAT-DEVCERT-V2|{canonical}");
    ed25519_verify(&acct_ed, msg.as_bytes(), &sig)
}

pub fn sign_device_revocation_notice(
    account: &DerivedAccountIdentity,
    device_id: &str,
    revoked_at_ms: i64,
) -> Result<DeviceRevocationNotice, String> {
    assert_no_pipe(device_id, "device_id")?;
    let body = serde_json::json!({
        "v": 2,
        "uid": account.uid,
        "device_id": device_id,
        "revoked_at_ms": revoked_at_ms,
    });
    let canonical = serde_json::to_string(&canonicalize_json(&body))
        .map_err(|e| format!("canonicalize revocation failed: {e}"))?;
    let msg = format!("CAT-DEVREV-V2|{canonical}");
    let sig = ed25519_sign(&account.ed25519_seed, msg.as_bytes());
    Ok(DeviceRevocationNotice {
        v: 2,
        uid: account.uid.clone(),
        device_id: device_id.to_string(),
        revoked_at_ms,
        owner_sig_hex: hex::encode(sig),
    })
}

pub fn verify_device_revocation_notice(
    notice: &DeviceRevocationNotice,
    account_ed25519_pk_hex: &str,
) -> bool {
    if notice.v != 2 {
        return false;
    }
    let Ok(acct_ed) = hex_to_array::<32>(account_ed25519_pk_hex, "account_ed25519_pk") else {
        return false;
    };
    if notice.uid != derive_uid_from_ed25519_pk(&acct_ed) {
        return false;
    }
    let Ok(sig) = hex_to_array::<64>(&notice.owner_sig_hex, "owner_sig_hex") else {
        return false;
    };
    let mut val = match serde_json::to_value(notice) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if let Some(obj) = val.as_object_mut() {
        obj.remove("owner_sig_hex");
    }
    let canonical = serde_json::to_string(&canonicalize_json(&val)).unwrap_or_default();
    let msg = format!("CAT-DEVREV-V2|{canonical}");
    ed25519_verify(&acct_ed, msg.as_bytes(), &sig)
}

// ---- Handshake Auth v2 ----

pub fn compute_auth_v2_cluster_hmac(
    cluster_secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
) -> Result<String, String> {
    assert_no_pipe(challenge, "challenge")?;
    assert_no_pipe(peer_id, "peer_id")?;
    assert_no_pipe(machine_id, "machine_id")?;
    assert_no_pipe(role, "role")?;
    let payload =
        format!("CAT-AUTH-V2-CLUSTER|{challenge}|{peer_id}|{machine_id}|{role}|{timestamp_ms}");
    Ok(hmac_sha256_hex(cluster_secret.as_bytes(), payload.as_bytes()))
}

pub fn verify_auth_v2_cluster_hmac(
    cluster_secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
    provided_hex: &str,
) -> bool {
    let Ok(expected) =
        compute_auth_v2_cluster_hmac(cluster_secret, challenge, peer_id, machine_id, role, timestamp_ms)
    else {
        return false;
    };
    ct_eq(
        expected.as_bytes(),
        provided_hex.trim().to_ascii_lowercase().as_bytes(),
    )
}

pub fn sign_auth_v2_user(
    device_ed25519_seed: &[u8; 32],
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
) -> Result<String, String> {
    assert_no_pipe(challenge, "challenge")?;
    assert_no_pipe(uid, "uid")?;
    assert_no_pipe(device_id, "device_id")?;
    let payload = format!("CAT-AUTH-V2-USER|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    Ok(hex::encode(ed25519_sign(device_ed25519_seed, payload.as_bytes())))
}

pub fn verify_auth_v2_user_sig(
    device_ed25519_pk_hex: &str,
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
    sig_hex: &str,
) -> bool {
    if challenge.contains('|') || uid.contains('|') || device_id.contains('|') {
        return false;
    }
    let Ok(pk) = hex_to_array::<32>(device_ed25519_pk_hex, "device_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(sig_hex, "device_sig_hex") else {
        return false;
    };
    let payload = format!("CAT-AUTH-V2-USER|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    ed25519_verify(&pk, payload.as_bytes(), &sig)
}

pub fn sign_recovery_enroll(
    account_ed25519_seed: &[u8; 32],
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
) -> Result<String, String> {
    assert_no_pipe(challenge, "challenge")?;
    assert_no_pipe(uid, "uid")?;
    assert_no_pipe(device_id, "device_id")?;
    let payload = format!("CAT-RECOVERY-ENROLL-V2|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    Ok(hex::encode(ed25519_sign(account_ed25519_seed, payload.as_bytes())))
}

pub fn verify_recovery_enroll_sig(
    account_ed25519_pk_hex: &str,
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
    sig_hex: &str,
) -> bool {
    let Ok(pk) = hex_to_array::<32>(account_ed25519_pk_hex, "account_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(sig_hex, "recovery_sig_hex") else {
        return false;
    };
    let payload = format!("CAT-RECOVERY-ENROLL-V2|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    ed25519_verify(&pk, payload.as_bytes(), &sig)
}

// ---- DM / AccountSync / Room E2EE v2 ----

pub fn compute_key_id(epoch_key: &[u8; 32]) -> String {
    hex::encode(Sha256::digest(epoch_key))[..16].to_string()
}

pub fn derive_dm_root_key(
    self_x_sk: [u8; 32],
    peer_x_pk: [u8; 32],
    self_uid: &str,
    peer_uid: &str,
    self_x_pk: [u8; 32],
) -> Result<[u8; 32], String> {
    let dm_id = canonical_dm_id(self_uid, peer_uid)?;
    let ss = x25519_shared_secret(self_x_sk, peer_x_pk)?;
    let self_hex = hex::encode(self_x_pk);
    let peer_hex = hex::encode(peer_x_pk);
    let info = if self_uid < peer_uid {
        format!("{self_hex}|{peer_hex}")
    } else {
        format!("{peer_hex}|{self_hex}")
    };
    Ok(hkdf_sha256_32(
        &ss,
        format!("CAT-DM-ROOT-V2|{dm_id}").as_bytes(),
        info.as_bytes(),
    ))
}

pub fn derive_dm_message_key(
    dm_epoch_key: &[u8; 32],
    msg_salt: &[u8; 16],
    dm_id: &str,
    msg_id: &str,
    key_epoch: u64,
) -> [u8; 32] {
    let info = format!("CAT-DM-MSG-V2|{dm_id}|{msg_id}|{key_epoch}");
    hkdf_sha256_32(dm_epoch_key, msg_salt, info.as_bytes())
}

pub fn derive_account_sync_message_key(
    account_sync_key: &[u8; 32],
    msg_salt: &[u8; 16],
    uid: &str,
    msg_id: &str,
) -> [u8; 32] {
    let info = format!("CAT-ACCT-SYNC-V2|{uid}|{msg_id}");
    hkdf_sha256_32(account_sync_key, msg_salt, info.as_bytes())
}

pub fn derive_room_message_key(
    room_epoch_key: &[u8; 32],
    msg_salt: &[u8; 16],
    room_id: &str,
    msg_id: &str,
    key_epoch: u64,
) -> [u8; 32] {
    let info = format!("CAT-ROOM-MSG-V2|{room_id}|{msg_id}|{key_epoch}");
    hkdf_sha256_32(room_epoch_key, msg_salt, info.as_bytes())
}

#[allow(clippy::too_many_arguments)]
pub fn build_envelope_v2_aad(
    enc_scheme: &str,
    key_epoch: u64,
    key_id: &str,
    msg_id: &str,
    from_uid: &str,
    from_peer: &str,
    target_entity: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
) -> Result<Vec<u8>, String> {
    for (name, val) in [
        ("enc_scheme", enc_scheme),
        ("key_id", key_id),
        ("msg_id", msg_id),
        ("from_uid", from_uid),
        ("from_peer", from_peer),
        ("target_entity", target_entity),
        ("origin_kind", origin_kind),
        ("compression", compression),
        ("msg_salt_hex", msg_salt_hex),
    ] {
        assert_no_pipe(val, name)?;
    }
    Ok(format!(
        "CAT-ENV-V2|{enc_scheme}|{key_epoch}|{key_id}|{msg_id}|{from_uid}|{from_peer}|{target_entity}|{origin_kind}|{compression}|{created_at_ms}|{msg_salt_hex}"
    )
    .into_bytes())
}

pub fn build_envelope_v2_sign_digest(aad: &[u8], nonce12: &[u8; 12], ciphertext: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"CAT-SIG-V2|");
    h.update((aad.len() as u32).to_be_bytes());
    h.update(aad);
    h.update(nonce12);
    h.update(ciphertext);
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_social_envelope(
    enc_scheme: &str,
    epoch_key: &[u8; 32],
    key_epoch: u64,
    msg_id: &str,
    dedupe_key: &str,
    from_uid: &str,
    from_peer: &str,
    from_machine: &str,
    target_entity: &str,
    origin_kind: &str,
    created_at_ms: i64,
    ttl_sec: u64,
    compression: &str,
    plaintext_bytes: &[u8],
    device_ed25519_seed: &[u8; 32],
    sender_device_cert: Option<DeviceCert>,
    msg_salt: [u8; 16],
    nonce12: [u8; 12],
) -> Result<EncryptedSocialEnvelope, String> {
    if compression != "none" {
        return Err(format!("unsupported v2 social compression '{compression}'"));
    }
    let key_id = compute_key_id(epoch_key);
    let msg_salt_hex = hex::encode(msg_salt);
    let nonce_hex = hex::encode(nonce12);

    let msg_key = match enc_scheme {
        ENC_SCHEME_DM_E2EE_V2 => {
            derive_dm_message_key(epoch_key, &msg_salt, target_entity, msg_id, key_epoch)
        }
        ENC_SCHEME_ACCOUNT_SYNC_V2 => {
            derive_account_sync_message_key(epoch_key, &msg_salt, from_uid, msg_id)
        }
        ENC_SCHEME_ROOM_SK_V2 => {
            derive_room_message_key(epoch_key, &msg_salt, target_entity, msg_id, key_epoch)
        }
        other => return Err(format!("UNSUPPORTED_ENC_SCHEME: {other}")),
    };

    let aad = build_envelope_v2_aad(
        enc_scheme,
        key_epoch,
        &key_id,
        msg_id,
        from_uid,
        from_peer,
        target_entity,
        origin_kind,
        compression,
        created_at_ms,
        &msg_salt_hex,
    )?;

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: plaintext_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| "AEAD_ENCRYPT_FAILED".to_string())?;

    let mut hash_in = Vec::with_capacity(12 + ciphertext.len());
    hash_in.extend_from_slice(&nonce12);
    hash_in.extend_from_slice(&ciphertext);
    let cipher_sha256 = sha256_hex(&hash_in);

    let sig_digest = build_envelope_v2_sign_digest(&aad, &nonce12, &ciphertext);
    let sender_sig_hex = hex::encode(ed25519_sign(device_ed25519_seed, &sig_digest));

    Ok(EncryptedSocialEnvelope {
        envelope: SocialEnvelopeV2 {
            req_id: String::new(),
            msg_id: msg_id.to_string(),
            dedupe_key: dedupe_key.to_string(),
            from_peer: from_peer.to_string(),
            from_uid: from_uid.to_string(),
            from_machine: from_machine.to_string(),
            target_entity: target_entity.to_string(),
            origin_kind: origin_kind.to_string(),
            enc_scheme: enc_scheme.to_string(),
            key_epoch,
            key_id,
            msg_salt_hex,
            sender_device_cert,
            sender_sig_hex,
            created_at_ms,
            ttl_sec,
            compression: compression.to_string(),
            nonce_hex,
            ciphertext_b64: B64_STD.encode(&ciphertext),
            plain_sha256: cipher_sha256,
        },
        msg_key,
        aad,
        sig_digest,
    })
}

pub fn decrypt_social_envelope(
    env: &SocialEnvelopeV2,
    epoch_key: &[u8; 32],
    sender_device_ed25519_pk: &[u8; 32],
) -> Result<Vec<u8>, String> {
    let nonce12 = hex_to_array::<12>(&env.nonce_hex, "nonce_hex")?;
    let salt16 = hex_to_array::<16>(&env.msg_salt_hex, "msg_salt_hex")?;
    let ciphertext = B64_STD
        .decode(env.ciphertext_b64.trim())
        .map_err(|_| "INVALID_CIPHERTEXT_B64".to_string())?;

    let mut hash_in = Vec::with_capacity(12 + ciphertext.len());
    hash_in.extend_from_slice(&nonce12);
    hash_in.extend_from_slice(&ciphertext);
    let expected_cipher_hash = sha256_hex(&hash_in);
    if !ct_eq(
        expected_cipher_hash.as_bytes(),
        env.plain_sha256.trim().to_ascii_lowercase().as_bytes(),
    ) {
        return Err("CIPHER_HASH_MISMATCH".to_string());
    }

    let expected_key_id = compute_key_id(epoch_key);
    if !ct_eq(
        expected_key_id.as_bytes(),
        env.key_id.trim().to_ascii_lowercase().as_bytes(),
    ) {
        return Err(format!(
            "KEY_ID_MISMATCH: expected {expected_key_id}, got {}",
            env.key_id
        ));
    }

    let aad = build_envelope_v2_aad(
        &env.enc_scheme,
        env.key_epoch,
        &env.key_id,
        &env.msg_id,
        &env.from_uid,
        &env.from_peer,
        &env.target_entity,
        &env.origin_kind,
        &env.compression,
        env.created_at_ms,
        &env.msg_salt_hex,
    )?;

    let sig_digest = build_envelope_v2_sign_digest(&aad, &nonce12, &ciphertext);
    let sig64 = hex_to_array::<64>(&env.sender_sig_hex, "sender_sig_hex")?;
    if !ed25519_verify(sender_device_ed25519_pk, &sig_digest, &sig64) {
        return Err("SENDER_SIG_INVALID".to_string());
    }

    let msg_key = match env.enc_scheme.as_str() {
        ENC_SCHEME_DM_E2EE_V2 => derive_dm_message_key(
            epoch_key,
            &salt16,
            &env.target_entity,
            &env.msg_id,
            env.key_epoch,
        ),
        ENC_SCHEME_ACCOUNT_SYNC_V2 => {
            derive_account_sync_message_key(epoch_key, &salt16, &env.from_uid, &env.msg_id)
        }
        ENC_SCHEME_ROOM_SK_V2 => derive_room_message_key(
            epoch_key,
            &salt16,
            &env.target_entity,
            &env.msg_id,
            env.key_epoch,
        ),
        other => return Err(format!("UNSUPPORTED_ENC_SCHEME: {other}")),
    };

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "AEAD_DECRYPT_FAILED".to_string())
}

// ---- KeyWrap v2 ----

#[allow(clippy::too_many_arguments)]
pub fn wrap_epoch_key_v2(
    room_id: &str,
    new_epoch: u64,
    sender_uid: &str,
    recipient_uid: &str,
    recipient_x_pk: [u8; 32],
    epoch_key: &[u8; 32],
    sender_device_ed_seed: &[u8; 32],
    eph_x_sk_raw: [u8; 32],
    nonce12: [u8; 12],
) -> Result<KeyWrapV2, String> {
    assert_no_pipe(room_id, "room_id")?;
    assert_no_pipe(sender_uid, "sender_uid")?;
    assert_no_pipe(recipient_uid, "recipient_uid")?;

    let eph_sk = clamp_x25519(eph_x_sk_raw);
    let eph_pk = x25519_pk_from_sk(eph_sk);
    let eph_pk_hex = hex::encode(eph_pk);
    let ss = x25519_shared_secret(eph_sk, recipient_x_pk)?;

    let mut salt = [0u8; 64];
    salt[0..32].copy_from_slice(&eph_pk);
    salt[32..64].copy_from_slice(&recipient_x_pk);
    let info = format!("CAT-KEY-WRAP-V2|{room_id}|{new_epoch}|{sender_uid}|{recipient_uid}");
    let wrap_key = hkdf_sha256_32(&ss, &salt, info.as_bytes());

    let aad =
        format!("CAT-KEY-WRAP-AAD-V2|{room_id}|{new_epoch}|{sender_uid}|{recipient_uid}|{eph_pk_hex}");
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&wrap_key));
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: epoch_key,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "KEY_WRAP_AEAD_FAILED".to_string())?;

    let mut sig_h = Sha256::new();
    sig_h.update(b"CAT-KEY-WRAP-SIG-V2|");
    sig_h.update(aad.as_bytes());
    sig_h.update(&nonce12);
    sig_h.update(&ct);
    let sig_digest = sig_h.finalize();
    let wrap_sig = ed25519_sign(sender_device_ed_seed, &sig_digest);

    Ok(KeyWrapV2 {
        v: 2,
        room_id: room_id.to_string(),
        new_epoch,
        sender_uid: sender_uid.to_string(),
        recipient_uid: recipient_uid.to_string(),
        eph_x25519_pk: eph_pk_hex,
        nonce_hex: hex::encode(nonce12),
        wrapped_key_b64: B64_STD.encode(&ct),
        wrap_sig_hex: hex::encode(wrap_sig),
    })
}

pub fn unwrap_epoch_key_v2(
    wrapped: &KeyWrapV2,
    recipient_x_sk: [u8; 32],
    recipient_x_pk: [u8; 32],
    sender_device_ed_pk: &[u8; 32],
) -> Result<[u8; 32], String> {
    assert_no_pipe(&wrapped.room_id, "room_id")?;
    assert_no_pipe(&wrapped.sender_uid, "sender_uid")?;
    assert_no_pipe(&wrapped.recipient_uid, "recipient_uid")?;

    let eph_pk = hex_to_array::<32>(&wrapped.eph_x25519_pk, "eph_x25519_pk")?;
    let nonce_bytes = hex_to_array::<12>(&wrapped.nonce_hex, "nonce_hex")?;
    let sig_bytes = hex_to_array::<64>(&wrapped.wrap_sig_hex, "wrap_sig_hex")?;
    let ct = B64_STD
        .decode(&wrapped.wrapped_key_b64)
        .map_err(|_| "invalid wrapped_key_b64".to_string())?;

    let aad = format!(
        "CAT-KEY-WRAP-AAD-V2|{}|{}|{}|{}|{}",
        wrapped.room_id,
        wrapped.new_epoch,
        wrapped.sender_uid,
        wrapped.recipient_uid,
        wrapped.eph_x25519_pk.to_ascii_lowercase()
    );
    let mut sig_h = Sha256::new();
    sig_h.update(b"CAT-KEY-WRAP-SIG-V2|");
    sig_h.update(aad.as_bytes());
    sig_h.update(&nonce_bytes);
    sig_h.update(&ct);
    let sig_digest = sig_h.finalize();
    if !ed25519_verify(sender_device_ed_pk, &sig_digest, &sig_bytes) {
        return Err("KEY_WRAP_SIG_INVALID".to_string());
    }

    let ss = x25519_shared_secret(recipient_x_sk, eph_pk)?;
    let mut salt = [0u8; 64];
    salt[0..32].copy_from_slice(&eph_pk);
    salt[32..64].copy_from_slice(&recipient_x_pk);
    let info = format!(
        "CAT-KEY-WRAP-V2|{}|{}|{}|{}",
        wrapped.room_id, wrapped.new_epoch, wrapped.sender_uid, wrapped.recipient_uid
    );
    let wrap_key = hkdf_sha256_32(&ss, &salt, info.as_bytes());
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&wrap_key));
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "KEY_WRAP_AEAD_FAILED".to_string())?;
    if plain.len() != 32 {
        return Err("unwrapped key not 32 bytes".to_string());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&plain);
    Ok(out)
}

// ---- CBIN\x02 Streaming Attachment Encryption ----

pub fn decode_cbin_v2_header(header: &[u8]) -> Result<CbinV2Header, String> {
    if header.len() < CBIN_V2_HEADER_BYTES || &header[0..5] != CBIN_V2_MAGIC {
        return Err("CBIN_V2_MAGIC_INVALID".to_string());
    }
    if header[5] != 0x00 {
        return Err("CBIN_V2_FLAGS_INVALID".to_string());
    }
    let chunk_plain_size = u32::from_be_bytes(header[6..10].try_into().unwrap());
    let plain_total = u64::from_be_bytes(header[10..18].try_into().unwrap());
    if chunk_plain_size < CBIN_V2_MIN_CHUNK_PLAIN_SIZE
        || chunk_plain_size > CBIN_V2_MAX_CHUNK_PLAIN_SIZE
        || plain_total == 0
        || plain_total > CBIN_V2_MAX_PLAIN_BYTES
    {
        return Err("CBIN_V2_HEADER_INVALID".to_string());
    }
    let mut base_nonce = [0u8; 12];
    base_nonce.copy_from_slice(&header[18..30]);
    Ok(CbinV2Header {
        chunk_plain_size,
        plain_total,
        base_nonce,
    })
}

pub fn encrypt_cbin_v2(
    plain_bytes: &[u8],
    file_key: &[u8; 32],
    bundle_id: &str,
    chunk_plain_size: u32,
    base_nonce: [u8; 12],
) -> Result<CbinV2Encoded, String> {
    assert_no_pipe(bundle_id, "bundle_id")?;
    if plain_bytes.is_empty() || plain_bytes.len() as u64 > CBIN_V2_MAX_PLAIN_BYTES {
        return Err(format!(
            "CBIN_V2_SIZE_INVALID: plain len {}",
            plain_bytes.len()
        ));
    }
    if chunk_plain_size < CBIN_V2_MIN_CHUNK_PLAIN_SIZE
        || chunk_plain_size > CBIN_V2_MAX_CHUNK_PLAIN_SIZE
    {
        return Err("CBIN_V2_CHUNK_SIZE_INVALID".to_string());
    }
    let chunk_sz = chunk_plain_size as usize;
    let total_chunks = plain_bytes.len().div_ceil(chunk_sz);

    let mut header = [0u8; CBIN_V2_HEADER_BYTES];
    header[0..5].copy_from_slice(CBIN_V2_MAGIC);
    header[5] = 0x00;
    header[6..10].copy_from_slice(&chunk_plain_size.to_be_bytes());
    header[10..18].copy_from_slice(&(plain_bytes.len() as u64).to_be_bytes());
    header[18..30].copy_from_slice(&base_nonce);

    let mut out = Vec::with_capacity(CBIN_V2_HEADER_BYTES + plain_bytes.len() + total_chunks * 20);
    out.extend_from_slice(&header);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(file_key));
    for i in 0..total_chunks {
        let start = i * chunk_sz;
        let end = plain_bytes.len().min(start + chunk_sz);
        let slice = &plain_bytes[start..end];
        let is_last = if i + 1 == total_chunks { "1" } else { "0" };
        let mut nonce = base_nonce;
        let tail = u32::from_be_bytes(nonce[8..12].try_into().unwrap()) ^ (i as u32);
        nonce[8..12].copy_from_slice(&tail.to_be_bytes());
        let aad = format!("catlink-bin-v2|{bundle_id}|{i}|{is_last}");
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: slice,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "CBIN_V2_AEAD_ENCRYPT_FAILED".to_string())?;
        out.extend_from_slice(&(ct.len() as u32).to_be_bytes());
        out.extend_from_slice(&ct);
    }

    Ok(CbinV2Encoded {
        header_hex: hex::encode(header),
        plain_sha256: sha256_hex(plain_bytes),
        bundle_sha256: sha256_hex(&out),
        cbin_bytes: out,
        num_chunks: total_chunks,
    })
}

pub fn decrypt_cbin_v2(
    cbin: &[u8],
    file_key: &[u8; 32],
    bundle_id: &str,
    expected_base_nonce: Option<&[u8; 12]>,
    expected_bundle_sha256: Option<&str>,
) -> Result<Vec<u8>, String> {
    assert_no_pipe(bundle_id, "bundle_id")?;
    if cbin.len() as u64 > CBIN_V2_MAX_WIRE_BYTES {
        return Err("CBIN_V2_SIZE_INVALID".to_string());
    }
    if let Some(exp_sha) = expected_bundle_sha256 {
        let actual = sha256_hex(cbin);
        if !ct_eq(actual.as_bytes(), exp_sha.trim().to_ascii_lowercase().as_bytes()) {
            return Err("CBIN_V2_HASH_MISMATCH".to_string());
        }
    }
    let hdr = decode_cbin_v2_header(cbin)?;
    let chunk_plain_size = hdr.chunk_plain_size as usize;
    let plain_total = hdr.plain_total;
    let base_nonce = hdr.base_nonce;
    if let Some(exp) = expected_base_nonce {
        if !ct_eq(&base_nonce, exp) {
            return Err("CBIN_V2_NONCE_MISMATCH".to_string());
        }
    }

    let total_chunks = (plain_total as usize).div_ceil(chunk_plain_size);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(file_key));
    let mut pos = CBIN_V2_HEADER_BYTES;
    let mut out = Vec::with_capacity(plain_total as usize);
    for i in 0..total_chunks {
        if pos + 4 > cbin.len() {
            return Err("CBIN_V2_TRUNCATED".to_string());
        }
        let ct_len = u32::from_be_bytes(cbin[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        if ct_len < 16 || ct_len > chunk_plain_size + 16 {
            return Err("CBIN_V2_CHUNK_LEN_INVALID".to_string());
        }
        if pos + ct_len > cbin.len() {
            return Err("CBIN_V2_TRUNCATED".to_string());
        }
        let ct = &cbin[pos..pos + ct_len];
        pos += ct_len;
        let is_last = if i + 1 == total_chunks { "1" } else { "0" };
        let mut nonce = base_nonce;
        let tail = u32::from_be_bytes(nonce[8..12].try_into().unwrap()) ^ (i as u32);
        nonce[8..12].copy_from_slice(&tail.to_be_bytes());
        let aad = format!("catlink-bin-v2|{bundle_id}|{i}|{is_last}");
        let pt = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: ct,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "CBIN_V2_AEAD_FAILED".to_string())?;
        if i + 1 < total_chunks && pt.len() != chunk_plain_size {
            return Err("CBIN_V2_LENGTH_MISMATCH".to_string());
        }
        out.extend_from_slice(&pt);
    }
    if pos != cbin.len() || out.len() as u64 != plain_total {
        return Err("CBIN_V2_LENGTH_MISMATCH".to_string());
    }
    Ok(out)
}

/// Streaming CBIN\x02 file decryption: reads one chunk at a time from `cbin_path`
/// and writes plaintext directly to `out_plain_path`, keeping peak heap memory under ~1 MiB
/// even for 32 MiB attachments while enforcing header, base_nonce, bundle_sha256, AEAD & plain_sha256.
pub fn decrypt_cbin_v2_file(
    cbin_path: &std::path::Path,
    out_plain_path: &std::path::Path,
    file_key: &[u8; 32],
    bundle_id: &str,
    expected_base_nonce: &[u8; 12],
    expected_bundle_sha256: &str,
    expected_plain_sha256: &str,
) -> Result<CbinV2DecryptedFile, String> {
    use std::fs::File;
    use std::io::{BufReader, BufWriter, Read, Write};

    assert_no_pipe(bundle_id, "bundle_id")?;
    let _ = hex_to_array::<32>(expected_bundle_sha256, "bundle_sha256")?;
    let _ = hex_to_array::<32>(expected_plain_sha256, "plain_sha256")?;
    let exp_bundle_lower = expected_bundle_sha256.trim().to_ascii_lowercase();
    let exp_plain_lower = expected_plain_sha256.trim().to_ascii_lowercase();

    let meta = std::fs::metadata(cbin_path)
        .map_err(|e| format!("CBIN_V2_OPEN_FAILED: {e}"))?;
    if meta.len() < CBIN_V2_HEADER_BYTES as u64 || meta.len() > CBIN_V2_MAX_WIRE_BYTES {
        return Err("CBIN_V2_SIZE_INVALID".to_string());
    }

    let in_file = File::open(cbin_path).map_err(|e| format!("CBIN_V2_OPEN_FAILED: {e}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, in_file);

    let mut hdr_buf = [0u8; CBIN_V2_HEADER_BYTES];
    reader
        .read_exact(&mut hdr_buf)
        .map_err(|_| "CBIN_V2_TRUNCATED".to_string())?;
    let hdr = decode_cbin_v2_header(&hdr_buf)?;
    if !ct_eq(&hdr.base_nonce, expected_base_nonce) {
        return Err("CBIN_V2_NONCE_MISMATCH".to_string());
    }

    let out_file = File::create(out_plain_path)
        .map_err(|e| format!("CBIN_V2_OUT_CREATE_FAILED: {e}"))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, out_file);

    let decrypt_result: Result<CbinV2DecryptedFile, String> = (|| {
        let mut bundle_hasher = Sha256::new();
        bundle_hasher.update(&hdr_buf);
        let mut plain_hasher = Sha256::new();

        let chunk_plain_size = hdr.chunk_plain_size as usize;
        let plain_total = hdr.plain_total;
        let total_chunks = (plain_total as usize).div_ceil(chunk_plain_size);
        let cipher = ChaCha20Poly1305::new(Key::from_slice(file_key));
        let mut ct_buf = Vec::<u8>::new();
        let mut written_plain = 0u64;

        for i in 0..total_chunks {
            let mut len_bytes = [0u8; 4];
            reader
                .read_exact(&mut len_bytes)
                .map_err(|_| "CBIN_V2_TRUNCATED".to_string())?;
            bundle_hasher.update(&len_bytes);
            let ct_len = u32::from_be_bytes(len_bytes) as usize;
            if ct_len < 16 || ct_len > chunk_plain_size + 16 {
                return Err("CBIN_V2_CHUNK_LEN_INVALID".to_string());
            }
            ct_buf.resize(ct_len, 0);
            reader
                .read_exact(&mut ct_buf)
                .map_err(|_| "CBIN_V2_TRUNCATED".to_string())?;
            bundle_hasher.update(&ct_buf);

            let is_last = if i + 1 == total_chunks { "1" } else { "0" };
            let mut nonce = hdr.base_nonce;
            let tail = u32::from_be_bytes(nonce[8..12].try_into().unwrap()) ^ (i as u32);
            nonce[8..12].copy_from_slice(&tail.to_be_bytes());
            let aad = format!("catlink-bin-v2|{bundle_id}|{i}|{is_last}");
            let pt = cipher
                .decrypt(
                    Nonce::from_slice(&nonce),
                    Payload {
                        msg: &ct_buf,
                        aad: aad.as_bytes(),
                    },
                )
                .map_err(|_| "CBIN_V2_AEAD_FAILED".to_string())?;
            if i + 1 < total_chunks && pt.len() != chunk_plain_size {
                return Err("CBIN_V2_LENGTH_MISMATCH".to_string());
            }
            plain_hasher.update(&pt);
            writer
                .write_all(&pt)
                .map_err(|e| format!("CBIN_V2_OUT_WRITE_FAILED: {e}"))?;
            written_plain = written_plain.saturating_add(pt.len() as u64);
        }

        // Reject any trailing unauthenticated bytes after the final chunk
        let mut extra = [0u8; 1];
        if reader.read(&mut extra).unwrap_or(0) != 0 || written_plain != plain_total {
            return Err("CBIN_V2_LENGTH_MISMATCH".to_string());
        }

        writer
            .flush()
            .map_err(|e| format!("CBIN_V2_OUT_FLUSH_FAILED: {e}"))?;

        let actual_bundle_sha = hex::encode(bundle_hasher.finalize());
        if !ct_eq(actual_bundle_sha.as_bytes(), exp_bundle_lower.as_bytes()) {
            return Err("CBIN_V2_HASH_MISMATCH".to_string());
        }
        let actual_plain_sha = hex::encode(plain_hasher.finalize());
        if !ct_eq(actual_plain_sha.as_bytes(), exp_plain_lower.as_bytes()) {
            return Err("PLAIN_SHA256_MISMATCH".to_string());
        }

        Ok(CbinV2DecryptedFile {
            plain_bytes: written_plain,
            plain_sha256: actual_plain_sha,
            bundle_sha256: actual_bundle_sha,
        })
    })();

    drop(writer);
    if decrypt_result.is_err() {
        let _ = std::fs::remove_file(out_plain_path);
    }
    decrypt_result
}

// ---- Shared relays_bin Encoding ----

pub fn encode_relays_bin(relays: &[CardRelayEndpoint]) -> Result<Vec<u8>, String> {
    if relays.is_empty() || relays.len() > 8 {
        return Err(format!("CARD_RELAYS_INVALID: count {}", relays.len()));
    }
    let mut out = Vec::with_capacity(1 + relays.len() * 64);
    out.push(relays.len() as u8);
    for r in relays {
        let id_bytes = r.node_id.as_bytes();
        if id_bytes.is_empty() || id_bytes.len() > 64 {
            return Err("CARD_RELAY_ID_INVALID".to_string());
        }
        out.push(id_bytes.len() as u8);
        out.extend_from_slice(id_bytes);

        let host_trimmed = r.host.trim();
        if let Ok(v4) = host_trimmed.parse::<Ipv4Addr>() {
            out.push(4);
            out.extend_from_slice(&v4.octets());
        } else if let Ok(v6) = host_trimmed.parse::<Ipv6Addr>() {
            out.push(6);
            out.extend_from_slice(&v6.octets());
        } else {
            let h_bytes = host_trimmed.as_bytes();
            if h_bytes.is_empty() || h_bytes.len() > 253 {
                return Err("CARD_RELAY_HOST_INVALID".to_string());
            }
            out.push(1);
            out.push(h_bytes.len() as u8);
            out.extend_from_slice(h_bytes);
        }

        out.extend_from_slice(&r.port.to_be_bytes());
        let cert_bytes = hex_to_array::<32>(&r.cert_sha256, "relay.cert_sha256")?;
        out.extend_from_slice(&cert_bytes);

        let sni_clean = r.sni.trim();
        if sni_clean.is_empty() || sni_clean == DEFAULT_RELAY_SNI {
            out.push(0);
        } else {
            let sni_bytes = sni_clean.as_bytes();
            if sni_bytes.len() > 128 {
                return Err("CARD_RELAY_SNI_INVALID".to_string());
            }
            out.push(sni_bytes.len() as u8);
            out.extend_from_slice(sni_bytes);
        }
    }
    Ok(out)
}

pub fn decode_relays_bin(buf: &[u8], start: usize) -> Result<(Vec<CardRelayEndpoint>, usize), String> {
    let mut pos = start;
    if pos >= buf.len() {
        return Err("CARD_TRUNCATED".to_string());
    }
    let cnt = buf[pos] as usize;
    pos += 1;
    if cnt == 0 || cnt > 8 {
        return Err(format!("CARD_RELAYS_INVALID: {cnt}"));
    }
    let mut relays = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        if pos >= buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let id_len = buf[pos] as usize;
        pos += 1;
        if pos + id_len >= buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let node_id = std::str::from_utf8(&buf[pos..pos + id_len])
            .map_err(|_| "CARD_UTF8_INVALID".to_string())?
            .to_string();
        pos += id_len;
        let addr_type = buf[pos];
        pos += 1;
        let host = match addr_type {
            4 => {
                if pos + 4 > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h = format!(
                    "{}.{}.{}.{}",
                    buf[pos],
                    buf[pos + 1],
                    buf[pos + 2],
                    buf[pos + 3]
                );
                pos += 4;
                h
            }
            6 => {
                if pos + 16 > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let mut segs = Vec::with_capacity(8);
                for j in 0..8 {
                    let v = u16::from_be_bytes([buf[pos + j * 2], buf[pos + j * 2 + 1]]);
                    segs.push(format!("{v:x}"));
                }
                pos += 16;
                segs.join(":")
            }
            1 => {
                if pos >= buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h_len = buf[pos] as usize;
                pos += 1;
                if pos + h_len > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h = std::str::from_utf8(&buf[pos..pos + h_len])
                    .map_err(|_| "CARD_UTF8_INVALID".to_string())?
                    .to_string();
                pos += h_len;
                h
            }
            other => return Err(format!("CARD_ADDR_TYPE_INVALID: {other}")),
        };
        if pos + 2 + 32 + 1 > buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let port = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        pos += 2;
        let cert_sha256 = hex::encode(&buf[pos..pos + 32]);
        pos += 32;
        let sni_len = buf[pos] as usize;
        pos += 1;
        if pos + sni_len > buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let sni = if sni_len == 0 {
            DEFAULT_RELAY_SNI.to_string()
        } else {
            std::str::from_utf8(&buf[pos..pos + sni_len])
                .map_err(|_| "CARD_UTF8_INVALID".to_string())?
                .to_string()
        };
        pos += sni_len;
        relays.push(CardRelayEndpoint {
            node_id,
            host,
            port,
            cert_sha256,
            sni,
        });
    }
    Ok((relays, pos))
}

// ---- Friend Card catlink://f1# ----

#[allow(clippy::too_many_arguments)]
pub fn encode_friend_card_f1(
    account: &DerivedAccountIdentity,
    display_name: &str,
    card_ver: u32,
    cid_raw8: [u8; 8],
    card_exp_sec: u32,
    reusable: bool,
    home_relays: &[CardRelayEndpoint],
    admission: Option<&AdmissionTicketInput>,
) -> Result<EncodedFriendCardF1, String> {
    let name_bytes = display_name.as_bytes();
    if name_bytes.len() > 64 {
        return Err("CARD_NAME_TOO_LONG: display_name > 64 UTF-8 bytes".to_string());
    }
    let relays_bin = encode_relays_bin(home_relays)?;
    let flags = (if admission.is_some() { 0x01 } else { 0x00 })
        | (if reusable { 0x02 } else { 0x00 });

    let mut body = Vec::with_capacity(83 + name_bytes.len() + relays_bin.len() + 96);
    body.push(1u8);
    body.push(flags);
    body.extend_from_slice(&account.ed25519_pk);
    body.extend_from_slice(&account.x25519_pk);
    body.extend_from_slice(&card_ver.to_be_bytes());
    body.extend_from_slice(&cid_raw8);
    body.extend_from_slice(&card_exp_sec.to_be_bytes());
    body.push(name_bytes.len() as u8);
    body.extend_from_slice(name_bytes);
    body.extend_from_slice(&relays_bin);

    let mut adm_sig_hex = None;
    if let Some(adm) = admission {
        let issuer_bytes = adm.issuer_node_id.as_bytes();
        if issuer_bytes.is_empty() || issuer_bytes.len() > 64 {
            return Err("ADM_ISSUER_INVALID".to_string());
        }
        let mut adm_body = Vec::with_capacity(1 + 8 + 1 + issuer_bytes.len() + 4 + 2);
        adm_body.push(1u8);
        adm_body.extend_from_slice(&adm.tid_raw8);
        adm_body.push(issuer_bytes.len() as u8);
        adm_body.extend_from_slice(issuer_bytes);
        adm_body.extend_from_slice(&adm.exp_sec.to_be_bytes());
        adm_body.extend_from_slice(&adm.max_uses.to_be_bytes());

        let mut adm_msg = Vec::with_capacity(11 + adm_body.len());
        adm_msg.extend_from_slice(b"CAT-ADM-V2|");
        adm_msg.extend_from_slice(&adm_body);
        let adm_sig = ed25519_sign(&adm.owner_ed25519_seed, &adm_msg);
        adm_sig_hex = Some(hex::encode(adm_sig));

        body.extend_from_slice(&adm_body);
        body.extend_from_slice(&adm_sig);
    }

    let mut card_msg = Vec::with_capacity(12 + body.len());
    card_msg.extend_from_slice(b"CAT-CARD-V1|");
    card_msg.extend_from_slice(&body);
    let card_sig = ed25519_sign(&account.ed25519_seed, &card_msg);

    let mut raw_bytes = Vec::with_capacity(body.len() + 64);
    raw_bytes.extend_from_slice(&body);
    raw_bytes.extend_from_slice(&card_sig);

    let uri = format!("catlink://f1#{}", B64_URL.encode(&raw_bytes));
    Ok(EncodedFriendCardF1 {
        uri,
        raw_bytes,
        cid: format!("cp_{}", hex::encode(cid_raw8)),
        card_sig_hex: hex::encode(card_sig),
        adm_sig_hex,
    })
}

pub fn decode_friend_card_f1_bytes(
    buf: &[u8],
    owner_ed25519_pk: Option<&[u8; 32]>,
) -> Result<DecodedFriendCardF1, String> {
    if buf.len() < 83 + 64 {
        return Err("CARD_TRUNCATED".to_string());
    }
    let body = &buf[..buf.len() - 64];
    let mut card_sig = [0u8; 64];
    card_sig.copy_from_slice(&buf[buf.len() - 64..]);
    if body[0] != 1 {
        return Err(format!("CARD_VERSION_UNSUPPORTED: {}", body[0]));
    }
    let flags = body[1];
    let has_adm = (flags & 0x01) != 0;
    let reusable = (flags & 0x02) != 0;
    let mut ed_pk = [0u8; 32];
    ed_pk.copy_from_slice(&body[2..34]);
    let mut x_pk = [0u8; 32];
    x_pk.copy_from_slice(&body[34..66]);

    let mut verify_msg = Vec::with_capacity(12 + body.len());
    verify_msg.extend_from_slice(b"CAT-CARD-V1|");
    verify_msg.extend_from_slice(body);
    if !ed25519_verify(&ed_pk, &verify_msg, &card_sig) {
        return Err("CARD_SIG_INVALID".to_string());
    }

    let card_ver = u32::from_be_bytes(body[66..70].try_into().unwrap());
    let cid = format!("cp_{}", hex::encode(&body[70..78]));
    let card_exp_sec = u32::from_be_bytes(body[78..82].try_into().unwrap());
    let name_len = body[82] as usize;
    let mut pos = 83;
    if pos + name_len > body.len() {
        return Err("CARD_TRUNCATED".to_string());
    }
    let display_name = std::str::from_utf8(&body[pos..pos + name_len])
        .map_err(|_| "CARD_UTF8_INVALID".to_string())?
        .to_string();
    pos += name_len;

    let (home_relays, next_pos) = decode_relays_bin(body, pos)?;
    pos = next_pos;

    let mut admission = None;
    if has_adm {
        let adm_start = pos;
        if pos + 1 + 8 + 1 > body.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let adm_ver = body[pos];
        pos += 1;
        if adm_ver != 1 {
            return Err(format!("ADM_VERSION_UNSUPPORTED: {adm_ver}"));
        }
        let tid = format!("adm_{}", hex::encode(&body[pos..pos + 8]));
        pos += 8;
        let issuer_len = body[pos] as usize;
        pos += 1;
        if pos + issuer_len + 4 + 2 + 64 > body.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let issuer_node_id = std::str::from_utf8(&body[pos..pos + issuer_len])
            .map_err(|_| "ADM_UTF8_INVALID".to_string())?
            .to_string();
        pos += issuer_len;
        let exp_sec = u32::from_be_bytes(body[pos..pos + 4].try_into().unwrap());
        pos += 4;
        let max_uses = u16::from_be_bytes(body[pos..pos + 2].try_into().unwrap());
        pos += 2;
        let adm_body = &body[adm_start..pos];
        let mut adm_sig = [0u8; 64];
        adm_sig.copy_from_slice(&body[pos..pos + 64]);
        pos += 64;

        if let Some(owner_pk) = owner_ed25519_pk {
            let mut adm_msg = Vec::with_capacity(11 + adm_body.len());
            adm_msg.extend_from_slice(b"CAT-ADM-V2|");
            adm_msg.extend_from_slice(adm_body);
            if !ed25519_verify(owner_pk, &adm_msg, &adm_sig) {
                return Err("ADM_SIG_INVALID".to_string());
            }
        }
        admission = Some(DecodedAdmissionTicket {
            v: adm_ver,
            tid,
            issuer_node_id,
            exp_sec,
            max_uses,
            adm_sig_hex: hex::encode(adm_sig),
            raw_adm_body_hex: hex::encode(adm_body),
        });
    }
    if pos != body.len() {
        return Err("CARD_TRAILING_BYTES".to_string());
    }

    Ok(DecodedFriendCardF1 {
        v: 1,
        flags,
        reusable,
        uid: derive_uid_from_ed25519_pk(&ed_pk),
        safety_code: derive_safety_code(&ed_pk, &x_pk),
        account_ed25519_pk: hex::encode(ed_pk),
        account_x25519_pk: hex::encode(x_pk),
        card_ver,
        cid,
        card_exp_sec,
        display_name,
        home_relays,
        admission,
        card_sig_hex: hex::encode(card_sig),
    })
}

pub fn decode_friend_card_f1_uri_raw(uri: &str) -> Result<Vec<u8>, String> {
    let trimmed = uri.trim();
    let payload = trimmed
        .strip_prefix("catlink://f1#")
        .or_else(|| trimmed.strip_prefix("catlink://F1#"))
        .or_else(|| trimmed.strip_prefix("catlink://friend#"))
        .ok_or_else(|| "CARD_URI_INVALID".to_string())?;
    B64_URL
        .decode(payload.trim())
        .map_err(|_| "CARD_BASE64_INVALID".to_string())
}

pub fn decode_friend_card_f1_uri(
    uri: &str,
    owner_ed25519_pk: Option<&[u8; 32]>,
) -> Result<DecodedFriendCardF1, String> {
    let bytes = decode_friend_card_f1_uri_raw(uri)?;
    decode_friend_card_f1_bytes(&bytes, owner_ed25519_pk)
}

// ---- Device Migration catlink://d1# ----

pub fn compute_migration_confirm6(transfer_key: &[u8; 16], enroll_token: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"CATLINK-D1-CONFIRM-V1|");
    h.update(transfer_key);
    h.update(enroll_token.as_bytes());
    let d = h.finalize();
    let num = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 1_000_000;
    format!("{num:06}")
}

pub fn encode_device_migration_d1(
    account: &DerivedAccountIdentity,
    home_relays: &[CardRelayEndpoint],
    device_enroll_token: &str,
    exp_sec: u32,
    transfer_key: [u8; 16],
    nonce12: [u8; 12],
) -> Result<EncodedMigrationD1, String> {
    let tok_bytes = device_enroll_token.as_bytes();
    if tok_bytes.is_empty() || tok_bytes.len() > 128 {
        return Err("D1_TOKEN_INVALID".to_string());
    }
    let relays_bin = encode_relays_bin(home_relays)?;

    let mut prefix = Vec::with_capacity(67 + tok_bytes.len());
    prefix.push(1u8);
    prefix.push(0x00);
    prefix.extend_from_slice(&account.ed25519_pk);
    prefix.extend_from_slice(&transfer_key);
    prefix.extend_from_slice(&nonce12);
    prefix.extend_from_slice(&exp_sec.to_be_bytes());
    prefix.push(tok_bytes.len() as u8);
    prefix.extend_from_slice(tok_bytes);

    let mut key_h = Sha256::new();
    key_h.update(b"CATLINK-D1-KEY-V1|");
    key_h.update(&transfer_key);
    let d1_key = key_h.finalize();

    let mut aad = Vec::with_capacity(21 + prefix.len());
    aad.extend_from_slice(b"CATLINK-D1-MIGRATE-V1");
    aad.extend_from_slice(&prefix);

    let mut plain = Vec::with_capacity(32 + relays_bin.len());
    plain.extend_from_slice(&account.master_seed);
    plain.extend_from_slice(&relays_bin);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&d1_key));
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &plain,
                aad: &aad,
            },
        )
        .map_err(|_| "D1_AEAD_ENCRYPT_FAILED".to_string())?;
    if ct.len() > u16::MAX as usize {
        return Err("D1_CIPHERTEXT_TOO_LARGE".to_string());
    }

    let mut raw_bytes = Vec::with_capacity(prefix.len() + 2 + ct.len());
    raw_bytes.extend_from_slice(&prefix);
    raw_bytes.extend_from_slice(&(ct.len() as u16).to_be_bytes());
    raw_bytes.extend_from_slice(&ct);

    let uri = format!("catlink://d1#{}", B64_URL.encode(&raw_bytes));
    let confirm_6 = compute_migration_confirm6(&transfer_key, device_enroll_token);
    Ok(EncodedMigrationD1 {
        uri,
        raw_bytes,
        confirm_6,
        d1_key_hex: hex::encode(d1_key),
        d1_aad_hex: hex::encode(aad),
    })
}

pub fn decode_device_migration_d1_bytes(buf: &[u8]) -> Result<DecodedMigrationD1, String> {
    if buf.len() < 67 + 2 + 48 {
        return Err("D1_TRUNCATED".to_string());
    }
    if buf[0] != 1 {
        return Err("D1_VERSION_UNSUPPORTED".to_string());
    }
    let flags = buf[1];
    let mut ed_pk = [0u8; 32];
    ed_pk.copy_from_slice(&buf[2..34]);
    let mut transfer_key = [0u8; 16];
    transfer_key.copy_from_slice(&buf[34..50]);
    let mut nonce12 = [0u8; 12];
    nonce12.copy_from_slice(&buf[50..62]);
    let exp_sec = u32::from_be_bytes(buf[62..66].try_into().unwrap());
    let tok_len = buf[66] as usize;
    let prefix_end = 67 + tok_len;
    if prefix_end + 2 > buf.len() {
        return Err("D1_TRUNCATED".to_string());
    }
    let prefix = &buf[0..prefix_end];
    let enroll_token = std::str::from_utf8(&buf[67..prefix_end])
        .map_err(|_| "D1_UTF8_INVALID".to_string())?
        .to_string();
    let ct_len = u16::from_be_bytes([buf[prefix_end], buf[prefix_end + 1]]) as usize;
    let ct_start = prefix_end + 2;
    if ct_start + ct_len != buf.len() {
        return Err("D1_LENGTH_MISMATCH".to_string());
    }
    let ct = &buf[ct_start..ct_start + ct_len];

    let mut key_h = Sha256::new();
    key_h.update(b"CATLINK-D1-KEY-V1|");
    key_h.update(&transfer_key);
    let d1_key = key_h.finalize();

    let mut aad = Vec::with_capacity(21 + prefix.len());
    aad.extend_from_slice(b"CATLINK-D1-MIGRATE-V1");
    aad.extend_from_slice(prefix);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&d1_key));
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload { msg: ct, aad: &aad },
        )
        .map_err(|_| "D1_AEAD_FAILED".to_string())?;
    if plain.len() < 33 {
        return Err("D1_PLAIN_TRUNCATED".to_string());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&plain[0..32]);
    let (home_relays, next_pos) = decode_relays_bin(&plain, 32)?;
    if next_pos != plain.len() {
        return Err("D1_PLAIN_TRAILING".to_string());
    }
    let derived = derive_account_identity(&seed);
    if derived.ed25519_pk != ed_pk {
        return Err("D1_IDENTITY_MISMATCH".to_string());
    }
    Ok(DecodedMigrationD1 {
        v: 1,
        flags,
        uid: derived.uid,
        account_ed25519_pk: hex::encode(ed_pk),
        transfer_key_hex: hex::encode(transfer_key),
        nonce_hex: hex::encode(nonce12),
        exp_sec,
        device_enroll_token: enroll_token.clone(),
        confirm_6: compute_migration_confirm6(&transfer_key, &enroll_token),
        account_master_seed_hex: hex::encode(seed),
        home_relays,
    })
}

pub fn decode_device_migration_d1_uri(uri: &str) -> Result<DecodedMigrationD1, String> {
    let trimmed = uri.trim();
    let payload = trimmed
        .strip_prefix("catlink://d1#")
        .or_else(|| trimmed.strip_prefix("catlink://D1#"))
        .ok_or_else(|| "D1_URI_INVALID".to_string())?;
    let buf = B64_URL
        .decode(payload.trim())
        .map_err(|_| "D1_BASE64_INVALID".to_string())?;
    decode_device_migration_d1_bytes(&buf)
}

// ---- Public Topology Verification & RangeSync Digests ----

pub fn verify_public_topology_sig(
    topology_ed25519_pk_hex: &str,
    epoch: u64,
    updated_at_ms: i64,
    nodes_value: &serde_json::Value,
    topology_sig_hex: &str,
) -> bool {
    let Ok(pk) = hex_to_array::<32>(topology_ed25519_pk_hex, "topology_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(topology_sig_hex, "topology_sig_hex") else {
        return false;
    };
    let body = serde_json::json!({
        "epoch": epoch,
        "updated_at_ms": updated_at_ms,
        "nodes": nodes_value,
    });
    let canonical = serde_json::to_string(&canonicalize_json(&body)).unwrap_or_default();
    let msg = format!("CAT-PUB-TOPO-V2|{canonical}");
    ed25519_verify(&pk, msg.as_bytes(), &sig)
}

pub fn compute_item_digest(msg_id: &str, plain_sha256: &str) -> [u8; 32] {
    sha256_bytes(format!("{msg_id}|{plain_sha256}").as_bytes())
}

pub fn xor_in_place(acc: &mut [u8; 32], item: &[u8; 32]) {
    for (a, b) in acc.iter_mut().zip(item.iter()) {
        *a ^= *b;
    }
}

pub fn bucket_for(created_at_ms: i64) -> i64 {
    if created_at_ms <= 0 {
        0
    } else {
        created_at_ms / BUCKET_DURATION_MS
    }
}

// ---- Platform At-Rest Seed Protection (Windows DPAPI) ----

#[cfg(target_os = "windows")]
mod dpapi {
    use super::B64_STD;
    use base64::Engine as _;
    use std::ffi::c_void;

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x01;
    const ENTROPY: &[u8] = b"CATLINK-SOCIAL-SEED-DPAPI-V2";

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    pub fn protect(plain: &[u8]) -> Result<String, String> {
        let mut in_buf = plain.to_vec();
        let mut ent_buf = ENTROPY.to_vec();
        let data_in = DataBlob {
            cb_data: in_buf.len() as u32,
            pb_data: in_buf.as_mut_ptr(),
        };
        let entropy = DataBlob {
            cb_data: ent_buf.len() as u32,
            pb_data: ent_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &data_in,
                std::ptr::null(),
                &entropy,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 || data_out.pb_data.is_null() {
            return Err("Windows DPAPI CryptProtectData failed".to_string());
        }
        let protected =
            unsafe { std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec() };
        unsafe {
            let _ = LocalFree(data_out.pb_data as *mut c_void);
        }
        Ok(format!("dpapi:{}", B64_STD.encode(protected)))
    }

    pub fn unprotect(encoded: &str) -> Result<Vec<u8>, String> {
        let Some(b64) = encoded.strip_prefix("dpapi:") else {
            return Err("missing dpapi prefix".to_string());
        };
        let mut in_buf = B64_STD
            .decode(b64.trim())
            .map_err(|_| "invalid dpapi base64".to_string())?;
        let mut ent_buf = ENTROPY.to_vec();
        let data_in = DataBlob {
            cb_data: in_buf.len() as u32,
            pb_data: in_buf.as_mut_ptr(),
        };
        let entropy = DataBlob {
            cb_data: ent_buf.len() as u32,
            pb_data: ent_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &data_in,
                std::ptr::null_mut(),
                &entropy,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 || data_out.pb_data.is_null() {
            return Err("Windows DPAPI CryptUnprotectData failed".to_string());
        }
        let plain =
            unsafe { std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize).to_vec() };
        unsafe {
            let _ = LocalFree(data_out.pb_data as *mut c_void);
        }
        Ok(plain)
    }
}

pub fn protect_secret_bytes(plain: &[u8]) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        dpapi::protect(plain)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(format!("raw:{}", hex::encode(plain)))
    }
}

pub fn unprotect_secret_bytes(stored: &str) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "windows")]
    {
        if stored.starts_with("dpapi:") {
            return dpapi::unprotect(stored);
        }
        Err("unsupported secret storage envelope: Windows requires dpapi:".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(raw_hex) = stored.strip_prefix("raw:") {
            return hex::decode(raw_hex.trim()).map_err(|_| "invalid raw secret hex".to_string());
        }
        Err("unsupported secret storage envelope".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn load_golden() -> serde_json::Value {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("catlink-v2-golden-vectors.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        serde_json::from_str(&text).expect("valid golden json")
    }

    #[test]
    fn verify_all_10_golden_vectors_bidirectional_byte_exact() {
        let v = load_golden();

        // 0. Wire preface & alphabet
        assert_eq!(hex::encode(WIRE_PREFACE_V2), v["wire_preface_v2_hex"].as_str().unwrap());
        assert_eq!(
            std::str::from_utf8(CROCKFORD_ALPHABET).unwrap(),
            v["crockford_alphabet"].as_str().unwrap()
        );

        // 1 & 2. Account Owner & Account Friend: 56-char Crockford recovery code + HKDF identity derivation
        for key in ["account_owner", "account_friend"] {
            let acct = &v[key];
            let seed = hex_to_array::<32>(acct["master_seed_hex"].as_str().unwrap(), "seed").unwrap();
            let rec = encode_recovery_code(&seed);
            assert_eq!(rec, acct["expected_recovery_code"].as_str().unwrap());
            assert_eq!(decode_recovery_code(&rec).unwrap(), seed);
            // Crockford tolerance: lowercase + I/L->1 + O->0 + spaces
            let fuzzy = rec.to_ascii_lowercase().replace('-', " ").replace('0', "o").replace('1', "l");
            assert_eq!(decode_recovery_code(&fuzzy).unwrap(), seed);

            let id = derive_account_identity(&seed);
            assert_eq!(id.uid, acct["expected_uid"].as_str().unwrap());
            assert_eq!(id.safety_code, acct["expected_safety_code"].as_str().unwrap());
            assert_eq!(hex::encode(id.ed25519_seed), acct["expected_ed25519_seed_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.ed25519_pk), acct["expected_ed25519_pk_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.x25519_sk), acct["expected_x25519_sk_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.x25519_pk), acct["expected_x25519_pk_hex"].as_str().unwrap());
            assert_eq!(
                hex::encode(id.account_sync_key),
                acct["expected_account_sync_key_hex"].as_str().unwrap()
            );
            assert_eq!(
                hex::encode(id.local_store_key),
                acct["expected_local_store_key_hex"].as_str().unwrap()
            );
        }

        let owner_seed = hex_to_array::<32>(v["account_owner"]["master_seed_hex"].as_str().unwrap(), "s").unwrap();
        let friend_seed = hex_to_array::<32>(v["account_friend"]["master_seed_hex"].as_str().unwrap(), "s").unwrap();
        let owner_id = derive_account_identity(&owner_seed);
        let friend_id = derive_account_identity(&friend_seed);
        let dev_seed = hex_to_array::<32>(v["device_ed25519_seed_hex"].as_str().unwrap(), "dev_seed").unwrap();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);

        // 3. Cluster authority keys
        let cl = &v["cluster_authority"];
        let ckeys = derive_cluster_authority_keys(cl["cluster_secret"].as_str().unwrap());
        assert_eq!(hex::encode(ckeys.topology_ed_pk), cl["expected_topology_ed25519_pk_hex"].as_str().unwrap());
        assert_eq!(hex::encode(ckeys.issuer_ed_pk), cl["expected_issuer_ed25519_pk_hex"].as_str().unwrap());

        // 4. DeviceCert & DeviceRevocationNotice (sign + verify)
        let expected_cert: DeviceCert = serde_json::from_value(v["device_cert"].clone()).unwrap();
        assert_eq!(hex::encode(dev_pk), expected_cert.device_ed25519_pk);
        let signed_cert = sign_device_cert(
            &owner_id,
            &expected_cert.device_id,
            &dev_pk,
            &expected_cert.label,
            &expected_cert.platform,
            expected_cert.issued_at_ms,
        )
        .unwrap();
        assert_eq!(signed_cert, expected_cert);
        assert!(verify_device_cert(&signed_cert));

        let expected_rev: DeviceRevocationNotice =
            serde_json::from_value(v["device_revocation"].clone()).unwrap();
        let signed_rev = sign_device_revocation_notice(
            &owner_id,
            &expected_rev.device_id,
            expected_rev.revoked_at_ms,
        )
        .unwrap();
        assert_eq!(signed_rev, expected_rev);
        assert!(verify_device_revocation_notice(
            &signed_rev,
            &hex::encode(owner_id.ed25519_pk)
        ));

        // 5. Auth v2: CAT-AUTH-V2-CLUSTER & CAT-AUTH-V2-USER (sign + verify)
        let hs = &v["auth_v2"];
        let hmac_hex = compute_auth_v2_cluster_hmac(
            cl["cluster_secret"].as_str().unwrap(),
            hs["challenge"].as_str().unwrap(),
            hs["peer_id"].as_str().unwrap(),
            hs["machine_id"].as_str().unwrap(),
            hs["role"].as_str().unwrap(),
            hs["timestamp_ms"].as_i64().unwrap(),
        )
        .unwrap();
        assert_eq!(hmac_hex, hs["expected_cluster_hmac_hex"].as_str().unwrap());
        assert!(verify_auth_v2_cluster_hmac(
            cl["cluster_secret"].as_str().unwrap(),
            hs["challenge"].as_str().unwrap(),
            hs["peer_id"].as_str().unwrap(),
            hs["machine_id"].as_str().unwrap(),
            hs["role"].as_str().unwrap(),
            hs["timestamp_ms"].as_i64().unwrap(),
            &hmac_hex
        ));

        let user_sig_hex = sign_auth_v2_user(
            &dev_seed,
            hs["challenge"].as_str().unwrap(),
            &expected_cert.uid,
            &expected_cert.device_id,
            hs["timestamp_ms"].as_i64().unwrap(),
        )
        .unwrap();
        assert_eq!(user_sig_hex, hs["expected_device_sig_hex"].as_str().unwrap());
        assert!(verify_auth_v2_user_sig(
            &expected_cert.device_ed25519_pk,
            hs["challenge"].as_str().unwrap(),
            &expected_cert.uid,
            &expected_cert.device_id,
            hs["timestamp_ms"].as_i64().unwrap(),
            &user_sig_hex
        ));

        // 6. dm_e2ee_v2 (encrypt + decrypt byte-exact)
        let dm = &v["dm_e2ee_v2"];
        let dm_id = canonical_dm_id(&owner_id.uid, &friend_id.uid).unwrap();
        assert_eq!(dm_id, dm["expected_dm_id"].as_str().unwrap());
        let root_a = derive_dm_root_key(
            owner_id.x25519_sk,
            friend_id.x25519_pk,
            &owner_id.uid,
            &friend_id.uid,
            owner_id.x25519_pk,
        )
        .unwrap();
        let root_b = derive_dm_root_key(
            friend_id.x25519_sk,
            owner_id.x25519_pk,
            &friend_id.uid,
            &owner_id.uid,
            friend_id.x25519_pk,
        )
        .unwrap();
        assert_eq!(root_a, root_b);
        assert_eq!(hex::encode(root_a), dm["expected_dm_root_key_hex"].as_str().unwrap());
        assert_eq!(compute_key_id(&root_a), dm["expected_key_id"].as_str().unwrap());

        let expected_dm_env: SocialEnvelopeV2 =
            serde_json::from_value(dm["expected_envelope"].clone()).unwrap();
        let dm_salt = hex_to_array::<16>(&expected_dm_env.msg_salt_hex, "salt").unwrap();
        let dm_nonce = hex_to_array::<12>(&expected_dm_env.nonce_hex, "nonce").unwrap();
        let enc_dm = encrypt_social_envelope(
            &expected_dm_env.enc_scheme,
            &root_a,
            expected_dm_env.key_epoch,
            &expected_dm_env.msg_id,
            &expected_dm_env.dedupe_key,
            &expected_dm_env.from_uid,
            &expected_dm_env.from_peer,
            &expected_dm_env.from_machine,
            &expected_dm_env.target_entity,
            &expected_dm_env.origin_kind,
            expected_dm_env.created_at_ms,
            expected_dm_env.ttl_sec,
            &expected_dm_env.compression,
            dm["plaintext_json"].as_str().unwrap().as_bytes(),
            &dev_seed,
            None,
            dm_salt,
            dm_nonce,
        )
        .unwrap();
        assert_eq!(hex::encode(enc_dm.msg_key), dm["expected_msg_key_hex"].as_str().unwrap());
        assert_eq!(std::str::from_utf8(&enc_dm.aad).unwrap(), dm["expected_aad_utf8"].as_str().unwrap());
        assert_eq!(hex::encode(enc_dm.sig_digest), dm["expected_sig_digest_hex"].as_str().unwrap());
        assert_eq!(enc_dm.envelope, expected_dm_env);
        let dec_dm = decrypt_social_envelope(&enc_dm.envelope, &root_b, &dev_pk).unwrap();
        assert_eq!(std::str::from_utf8(&dec_dm).unwrap(), dm["plaintext_json"].as_str().unwrap());

        // 7. account_sync_v2 (encrypt + decrypt byte-exact)
        let sync = &v["account_sync_v2"];
        assert_eq!(
            compute_key_id(&owner_id.account_sync_key),
            sync["expected_key_id"].as_str().unwrap()
        );
        let expected_sync_env: SocialEnvelopeV2 =
            serde_json::from_value(sync["expected_envelope"].clone()).unwrap();
        let sync_salt = hex_to_array::<16>(&expected_sync_env.msg_salt_hex, "salt").unwrap();
        let sync_nonce = hex_to_array::<12>(&expected_sync_env.nonce_hex, "nonce").unwrap();
        let enc_sync = encrypt_social_envelope(
            &expected_sync_env.enc_scheme,
            &owner_id.account_sync_key,
            expected_sync_env.key_epoch,
            &expected_sync_env.msg_id,
            &expected_sync_env.dedupe_key,
            &expected_sync_env.from_uid,
            &expected_sync_env.from_peer,
            &expected_sync_env.from_machine,
            &expected_sync_env.target_entity,
            &expected_sync_env.origin_kind,
            expected_sync_env.created_at_ms,
            expected_sync_env.ttl_sec,
            &expected_sync_env.compression,
            sync["plaintext_json"].as_str().unwrap().as_bytes(),
            &dev_seed,
            None,
            sync_salt,
            sync_nonce,
        )
        .unwrap();
        assert_eq!(hex::encode(enc_sync.msg_key), sync["expected_msg_key_hex"].as_str().unwrap());
        assert_eq!(
            std::str::from_utf8(&enc_sync.aad).unwrap(),
            sync["expected_aad_utf8"].as_str().unwrap()
        );
        assert_eq!(enc_sync.envelope, expected_sync_env);
        let dec_sync =
            decrypt_social_envelope(&enc_sync.envelope, &owner_id.account_sync_key, &dev_pk).unwrap();
        assert_eq!(
            std::str::from_utf8(&dec_sync).unwrap(),
            sync["plaintext_json"].as_str().unwrap()
        );

        // 8. key_wrap_v2 (wrap + unwrap byte-exact)
        let kw = &v["key_wrap_v2"];
        let expected_kw: KeyWrapV2 = serde_json::from_value(kw["expected_wrapped"].clone()).unwrap();
        let epoch_key = hex_to_array::<32>(kw["epoch_key_hex"].as_str().unwrap(), "epoch_key").unwrap();
        let eph_sk = hex_to_array::<32>(kw["eph_x25519_sk_hex"].as_str().unwrap(), "eph_sk").unwrap();
        let kw_nonce = hex_to_array::<12>(kw["nonce_hex"].as_str().unwrap(), "kw_nonce").unwrap();
        let wrapped = wrap_epoch_key_v2(
            &expected_kw.room_id,
            expected_kw.new_epoch,
            &expected_kw.sender_uid,
            &expected_kw.recipient_uid,
            friend_id.x25519_pk,
            &epoch_key,
            &dev_seed,
            eph_sk,
            kw_nonce,
        )
        .unwrap();
        assert_eq!(wrapped, expected_kw);
        let unwrapped =
            unwrap_epoch_key_v2(&wrapped, friend_id.x25519_sk, friend_id.x25519_pk, &dev_pk).unwrap();
        assert_eq!(unwrapped, epoch_key);

        // 9. CBIN\x02 (encrypt + decrypt byte-exact)
        let cbin = &v["cbin_v2"];
        let fkey = hex_to_array::<32>(cbin["file_key_hex"].as_str().unwrap(), "fkey").unwrap();
        let bnonce = hex_to_array::<12>(cbin["base_nonce_hex"].as_str().unwrap(), "bnonce").unwrap();
        let chunk_sz = cbin["chunk_plain_size"].as_u64().unwrap() as u32;
        let pattern = cbin["plain_pattern_utf8"].as_str().unwrap();
        let repeat = cbin["plain_pattern_repeat"].as_u64().unwrap() as usize;
        let plain = pattern.repeat(repeat);
        assert_eq!(plain.len() as u64, cbin["plain_total_bytes"].as_u64().unwrap());
        let enc_cbin = encrypt_cbin_v2(
            plain.as_bytes(),
            &fkey,
            cbin["bundle_id"].as_str().unwrap(),
            chunk_sz,
            bnonce,
        )
        .unwrap();
        assert_eq!(enc_cbin.num_chunks as u64, cbin["expected_num_chunks"].as_u64().unwrap());
        assert_eq!(enc_cbin.cbin_bytes.len() as u64, cbin["expected_total_bytes"].as_u64().unwrap());
        assert_eq!(enc_cbin.header_hex, cbin["expected_header_hex"].as_str().unwrap());
        assert_eq!(enc_cbin.plain_sha256, cbin["expected_plain_sha256"].as_str().unwrap());
        assert_eq!(enc_cbin.bundle_sha256, cbin["expected_bundle_sha256"].as_str().unwrap());
        assert_eq!(B64_STD.encode(&enc_cbin.cbin_bytes), cbin["expected_cbin_b64"].as_str().unwrap());
        let dec_plain = decrypt_cbin_v2(
            &enc_cbin.cbin_bytes,
            &fkey,
            cbin["bundle_id"].as_str().unwrap(),
            Some(&bnonce),
            Some(&enc_cbin.bundle_sha256),
        )
        .unwrap();
        assert_eq!(dec_plain, plain.as_bytes());

        // 10a. relays_bin_shared (encode + decode byte-exact)
        let rbin = &v["relays_bin_shared"];
        let home_relays: Vec<CardRelayEndpoint> =
            serde_json::from_value(rbin["home_relays"].clone()).unwrap();
        let encoded_relays = encode_relays_bin(&home_relays).unwrap();
        assert_eq!(hex::encode(&encoded_relays), rbin["expected_relays_bin_hex"].as_str().unwrap());
        let (decoded_relays, next_pos) = decode_relays_bin(&encoded_relays, 0).unwrap();
        assert_eq!(next_pos, encoded_relays.len());
        assert_eq!(decoded_relays, home_relays);

        // 10b. friend_card_f1 (encode + decode byte-exact)
        let f1 = &v["friend_card_f1"];
        let expected_f1: DecodedFriendCardF1 =
            serde_json::from_value(f1["expected_decoded"].clone()).unwrap();
        let cid8 = hex_to_array::<8>(expected_f1.cid.strip_prefix("cp_").unwrap(), "cid").unwrap();
        let adm_exp = expected_f1.admission.as_ref().unwrap();
        let tid8 = hex_to_array::<8>(adm_exp.tid.strip_prefix("adm_").unwrap(), "tid").unwrap();
        let enc_f1 = encode_friend_card_f1(
            &owner_id,
            &expected_f1.display_name,
            expected_f1.card_ver,
            cid8,
            expected_f1.card_exp_sec,
            expected_f1.reusable,
            &expected_f1.home_relays,
            Some(&AdmissionTicketInput {
                tid_raw8: tid8,
                issuer_node_id: adm_exp.issuer_node_id.clone(),
                exp_sec: adm_exp.exp_sec,
                max_uses: adm_exp.max_uses,
                owner_ed25519_seed: owner_id.ed25519_seed,
            }),
        )
        .unwrap();
        assert_eq!(enc_f1.raw_bytes.len() as u64, f1["raw_bytes_len"].as_u64().unwrap());
        assert_eq!(enc_f1.uri.len() as u64, f1["uri_len"].as_u64().unwrap());
        assert_eq!(hex::encode(&enc_f1.raw_bytes), f1["expected_raw_hex"].as_str().unwrap());
        assert_eq!(enc_f1.uri, f1["expected_uri"].as_str().unwrap());
        let dec_f1 = decode_friend_card_f1_uri(&enc_f1.uri, Some(&owner_id.ed25519_pk)).unwrap();
        assert_eq!(dec_f1, expected_f1);

        // 10c. device_migration_d1 (encode + decode + confirm_6 byte-exact)
        let d1 = &v["device_migration_d1"];
        let expected_d1: DecodedMigrationD1 =
            serde_json::from_value(d1["expected_decoded"].clone()).unwrap();
        let tk16 = hex_to_array::<16>(d1["transfer_key_hex"].as_str().unwrap(), "tk").unwrap();
        let d1_nonce = hex_to_array::<12>(d1["nonce_hex"].as_str().unwrap(), "d1_nonce").unwrap();
        let enc_d1 = encode_device_migration_d1(
            &owner_id,
            &expected_d1.home_relays,
            d1["device_enroll_token"].as_str().unwrap(),
            d1["exp_sec"].as_u64().unwrap() as u32,
            tk16,
            d1_nonce,
        )
        .unwrap();
        assert_eq!(enc_d1.d1_key_hex, d1["expected_d1_key_hex"].as_str().unwrap());
        assert_eq!(enc_d1.d1_aad_hex, d1["expected_d1_aad_hex"].as_str().unwrap());
        assert_eq!(enc_d1.confirm_6, d1["expected_confirm_6"].as_str().unwrap());
        assert_eq!(enc_d1.raw_bytes.len() as u64, d1["raw_bytes_len"].as_u64().unwrap());
        assert_eq!(enc_d1.uri.len() as u64, d1["uri_len"].as_u64().unwrap());
        assert_eq!(hex::encode(&enc_d1.raw_bytes), d1["expected_raw_hex"].as_str().unwrap());
        assert_eq!(enc_d1.uri, d1["expected_uri"].as_str().unwrap());
        let dec_d1 = decode_device_migration_d1_uri(&enc_d1.uri).unwrap();
        assert_eq!(dec_d1, expected_d1);
    }

    #[test]
    fn negative_crypto_guards_reject_tampering_and_low_order_points() {
        let v = load_golden();
        // Tampered recovery code checksum
        let mut bad_rec = v["account_owner"]["expected_recovery_code"]
            .as_str()
            .unwrap()
            .to_string();
        bad_rec.pop();
        bad_rec.push('0');
        assert!(decode_recovery_code(&bad_rec).is_err());

        // Low-order all-zero X25519 peer public key must fail
        let sk = [7u8; 32];
        assert_eq!(
            x25519_shared_secret(sk, [0u8; 32]).unwrap_err(),
            "X25519_LOW_ORDER_POINT"
        );

        // Tampered DeviceCert label must fail verification
        let mut bad_cert: DeviceCert = serde_json::from_value(v["device_cert"].clone()).unwrap();
        bad_cert.label = "EvilDevice".to_string();
        assert!(!verify_device_cert(&bad_cert));

        // Wrong bundle_id on CBIN\x02 must fail AEAD
        let cbin = &v["cbin_v2"];
        let cbin_bytes = B64_STD.decode(cbin["expected_cbin_b64"].as_str().unwrap()).unwrap();
        let fkey = hex_to_array::<32>(cbin["file_key_hex"].as_str().unwrap(), "fkey").unwrap();
        assert!(decrypt_cbin_v2(&cbin_bytes, &fkey, "bnd_wrong", None, None).is_err());

        // Tampered friend card signature fails
        let f1_uri = v["friend_card_f1"]["expected_uri"].as_str().unwrap();
        let mut raw_f1 = decode_friend_card_f1_uri_raw(f1_uri).unwrap();
        raw_f1[10] ^= 0xff;
        assert!(decode_friend_card_f1_bytes(&raw_f1, None).is_err());

        // Tampered migration URI fails AEAD
        let d1_uri = v["device_migration_d1"]["expected_uri"].as_str().unwrap();
        let mut raw_d1 = B64_URL.decode(d1_uri.strip_prefix("catlink://d1#").unwrap()).unwrap();
        let last = raw_d1.len() - 1;
        raw_d1[last] ^= 0x01;
        assert!(decode_device_migration_d1_bytes(&raw_d1).is_err());
    }

    #[test]
    fn dpapi_or_platform_secret_roundtrip() {
        let seed = random_bytes::<32>();
        let wrapped = protect_secret_bytes(&seed).expect("protect secret");
        #[cfg(target_os = "windows")]
        {
            assert!(wrapped.starts_with("dpapi:"));
            assert!(!wrapped.contains(&hex::encode(seed)), "must not expose raw hex on windows");
            // Windows production must strictly reject plaintext raw: spoofing
            let spoofed = format!("raw:{}", hex::encode(seed));
            assert!(unprotect_secret_bytes(&spoofed).is_err());
        }
        let plain = unprotect_secret_bytes(&wrapped).expect("unprotect secret");
        assert_eq!(plain.as_slice(), &seed);
    }

    #[test]
    fn cbin_v2_rejects_micro_chunk_size_below_4096_and_supports_streaming_file_decrypt() {
        let mut fake_hdr = [0u8; CBIN_V2_HEADER_BYTES];
        fake_hdr[0..5].copy_from_slice(CBIN_V2_MAGIC);
        fake_hdr[5] = 0x00;
        // chunk_plain_size = 1 byte (micro-chunk DoS!)
        fake_hdr[6..10].copy_from_slice(&1u32.to_be_bytes());
        fake_hdr[10..18].copy_from_slice(&1024u64.to_be_bytes());
        fake_hdr[18..30].copy_from_slice(&[0x11u8; 12]);
        assert_eq!(
            decode_cbin_v2_header(&fake_hdr).unwrap_err(),
            "CBIN_V2_HEADER_INVALID"
        );

        // chunk_plain_size = 4095 (just below 4096 floor) must also be rejected
        fake_hdr[6..10].copy_from_slice(&4095u32.to_be_bytes());
        assert_eq!(
            decode_cbin_v2_header(&fake_hdr).unwrap_err(),
            "CBIN_V2_HEADER_INVALID"
        );

        let key = random_bytes::<32>();
        let nonce = random_bytes::<12>();
        assert!(encrypt_cbin_v2(b"hello", &key, "bnd_micro", 512, nonce).is_err());

        // Valid streaming file decryption roundtrip across multiple chunks
        let plain = vec![0x5au8; 10_000];
        let enc = encrypt_cbin_v2(&plain, &key, "bnd_stream_ok", 4096, nonce).unwrap();
        let dir = std::env::temp_dir().join(format!("catlink-cbin-stream-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let cbin_path = dir.join("in.cbin");
        let out_path = dir.join("out.bin");
        std::fs::write(&cbin_path, &enc.cbin_bytes).unwrap();
        let dec = decrypt_cbin_v2_file(
            &cbin_path,
            &out_path,
            &key,
            "bnd_stream_ok",
            &nonce,
            &enc.bundle_sha256,
            &enc.plain_sha256,
        )
        .expect("streaming decrypt ok");
        assert_eq!(dec.plain_bytes, plain.len() as u64);
        assert_eq!(std::fs::read(&out_path).unwrap(), plain);

        // Tampered plain_sha256 must fail and clean up output file
        let bad_out = dir.join("bad_out.bin");
        assert_eq!(
            decrypt_cbin_v2_file(
                &cbin_path,
                &bad_out,
                &key,
                "bnd_stream_ok",
                &nonce,
                &enc.bundle_sha256,
                &"0".repeat(64),
            )
            .unwrap_err(),
            "PLAIN_SHA256_MISMATCH"
        );
        assert!(!bad_out.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
