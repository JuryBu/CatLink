#![allow(dead_code)]

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine as _;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr};

use super::crypto::{
    ct_eq, ed25519_pk_from_seed, ed25519_sign, ed25519_verify, hkdf_sha256_32, random_bytes,
    sha256_bytes, sha256_hex, x25519_pk_from_sk, x25519_shared_secret, CardRelayEndpoint,
    DEFAULT_RELAY_SNI,
};

pub const DOMAIN_MAX_JSON_DEPTH: usize = 8;
pub const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
pub const MIN_SAFE_INT: i64 = -9_007_199_254_740_991;
pub const MAX_DOMAIN_TOPOLOGY_BYTES: usize = 64 * 1024;
pub const MAX_CLOCK_SKEW_SEC: u64 = 300;
pub const MAX_DOMAIN_CTL_SKEW_MS: i64 = 60_000;
pub const REVOKED_DEVICE_GRACE_MS: i64 = 60_000;

pub const PERM_ISSUE_PASS: u16 = 0x0001;
pub const PERM_REVOKE_PASS: u16 = 0x0002;
pub const PERM_SET_QUOTA: u16 = 0x0004;
pub const PERM_KICK_TENANT: u16 = 0x0008;
pub const PERM_MANAGE_NODES: u16 = 0x0010;
pub const PERM_MANAGE_FEDERATION: u16 = 0x0020;
pub const PERM_MANAGE_DELEGATIONS: u16 = 0x0040;
pub const PERM_VALID_MASK: u16 = 0x007F;
pub const PERM_UNKNOWN_MASK: u16 = 0xFF80;
pub const DEFAULT_OPERATOR_PERM_MASK: u16 = 0x000F;

pub const A1_FLAG_HAS_BOUND_UID: u8 = 0x01;
pub const A1_FLAG_ALLOW_FULL_TENANT: u8 = 0x02;
pub const A1_FLAG_ALLOW_REMOTE_RELAY: u8 = 0x04;
pub const A1_FLAG_HAS_LABEL: u8 = 0x08;
pub const A1_FLAG_SIGNED_BY_OPERATOR: u8 = 0x10;
pub const A1_FLAG_HAS_DOMAIN_NAME: u8 = 0x20;
pub const A1_FLAG_RESERVED_MASK: u8 = 0xC0;

pub const A1_OPEN_MAX_TTL_SEC: u32 = 86_400;
pub const A1_BOUND_MAX_TTL_SEC: u32 = 365 * 86_400;
pub const A1_MIN_QUOTA_MB: u32 = 32;
pub const A1_MAX_QUOTA_MB: u32 = 8192;
pub const DEFAULT_TENANT_QUOTA_MB: u32 = 256;

pub const DELEGATION_KIND_OPERATOR: u8 = 1;
pub const DELEGATION_KIND_CROSS_DOMAIN: u8 = 2;
pub const OPERATOR_CORE_BYTES: usize = 52;
pub const OPERATOR_COMPACT_BYTES: usize = 116;

pub const ENC_SCHEME_V3_TENANT_AEAD: &str = "v3_tenant_aead";
pub const ENC_SCHEME_V3_WEBHOOK_SEALED: &str = "v3_webhook_sealed";

const PERM_TABLE_SORTED: [(&str, u16); 7] = [
    ("issue_pass", PERM_ISSUE_PASS),
    ("kick_tenant", PERM_KICK_TENANT),
    ("manage_delegations", PERM_MANAGE_DELEGATIONS),
    ("manage_federation", PERM_MANAGE_FEDERATION),
    ("manage_nodes", PERM_MANAGE_NODES),
    ("revoke_pass", PERM_REVOKE_PASS),
    ("set_quota", PERM_SET_QUOTA),
];

// ---- Structured Protocol Error & HTTP Status Mapping ----

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArrayError {
    pub code: &'static str,
    pub message: String,
}

impl ArrayError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn http_status(&self) -> u16 {
        map_error_code_to_http_status(self.code)
    }
}

impl fmt::Display for ArrayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ArrayError {}

impl From<ArrayError> for String {
    fn from(err: ArrayError) -> Self {
        err.to_string()
    }
}

pub fn map_error_code_to_http_status(code: &str) -> u16 {
    match code {
        "UNSUPPORTED_A1_FLAGS"
        | "A1_INVALID"
        | "DOMAIN_FIELD_INVALID"
        | "TENANT_BUNDLE_MUST_BE_CBIN_V2"
        | "INVALID_PERMISSION_MASK"
        | "PAIRING_QR_INVALID" => 400,
        "LOOPBACK_ONLY"
        | "ADMIN_SIGNATURE_REQUIRED"
        | "DELEGATION_REVOKED"
        | "DELEGATION_PERMISSION_DENIED"
        | "TENANT_KICKED"
        | "TENANT_PASS_PREDATES_KICK"
        | "PASS_BOUND_UID_MISMATCH"
        | "NAMESPACE_FORBIDDEN"
        | "SIGNATURE_INVALID"
        | "AEAD_AUTH_FAILED" => 403,
        "NOT_FOUND" => 404,
        "METHOD_NOT_ALLOWED" => 405,
        "EPOCH_CONFLICT" | "DOMAIN_ALREADY_INITIALIZED" | "PASS_EXHAUSTED" => 409,
        "PASS_EXPIRED" | "PASS_REVOKED" | "GRANT_EXPIRED" => 410,
        "DOMAIN_NOT_INITIALIZED"
        | "DOMAIN_INIT_INCOMPLETE_NODES"
        | "DOMAIN_CAS_AUTHORITY_UNAVAILABLE" => 503,
        _ => 500,
    }
}

// ---- Core Guards & Strict Encodings ----

pub fn assert_no_pipe(val: &str, field: &str) -> Result<(), ArrayError> {
    if val.contains('|') || val.contains('\0') {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("{field} must not contain '|' or NUL"),
        ));
    }
    Ok(())
}

pub fn is_valid_lower_hex(s: &str, expected_hex_len: usize) -> bool {
    s.len() == expected_hex_len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn hex_to_fixed_lower<const N: usize>(s: &str, field: &str) -> Result<[u8; N], ArrayError> {
    if !is_valid_lower_hex(s, N * 2) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("{field} must be {}-char lowercase hex", N * 2),
        ));
    }
    let bytes = hex::decode(s).map_err(|_| {
        ArrayError::new("DOMAIN_FIELD_INVALID", format!("invalid hex for {field}"))
    })?;
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn is_valid_uid(uid: &str) -> bool {
    uid.len() == 22
        && uid.starts_with("u_")
        && is_valid_lower_hex(&uid[2..], 20)
}

pub fn decode_strict_base64url(s: &str, field: &str) -> Result<Vec<u8>, ArrayError> {
    if s.is_empty()
        || s.len() % 4 == 1
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("invalid strict unpadded base64url for {field}"),
        ));
    }
    let decoded = B64_URL.decode(s).map_err(|_| {
        ArrayError::new(
            "A1_INVALID",
            format!("invalid base64url encoding for {field}"),
        )
    })?;
    if B64_URL.encode(&decoded) != s {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("non-canonical base64url trailing bits for {field}"),
        ));
    }
    Ok(decoded)
}

// ---- JCS-Lite Canonical JSON (Depth <= 8, No Floats, ASCII Keys, No Duplicate Keys) ----

struct StrictJsonSeed {
    depth: usize,
}

impl<'de> DeserializeSeed<'de> for StrictJsonSeed {
    type Value = Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        if self.depth > DOMAIN_MAX_JSON_DEPTH {
            return Err(de::Error::custom(format!(
                "JSON nesting exceeds max depth {DOMAIN_MAX_JSON_DEPTH}"
            )));
        }
        deserializer.deserialize_any(StrictJsonVisitor { depth: self.depth })
    }
}

struct StrictJsonVisitor {
    depth: usize,
}

impl<'de> Visitor<'de> for StrictJsonVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JCS-Lite JSON value")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        if !(MIN_SAFE_INT..=MAX_SAFE_INT).contains(&v) {
            return Err(E::custom(format!("JSON integer out of safe range: {v}")));
        }
        Ok(Value::Number(v.into()))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        if v > MAX_SAFE_INT as u64 {
            return Err(E::custom(format!("JSON integer out of safe range: {v}")));
        }
        Ok(Value::Number(v.into()))
    }

    fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        Err(E::custom(format!(
            "floating-point JSON numbers are forbidden in JCS-Lite: {v}"
        )))
    }

    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(Value::String(v.to_string()))
    }

    fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
        Ok(Value::String(v))
    }

    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(Value::Null)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut items = Vec::new();
        while let Some(elem) = seq.next_element_seed(StrictJsonSeed {
            depth: self.depth + 1,
        })? {
            items.push(elem);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if key.is_empty() || !key.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
                return Err(de::Error::custom(format!(
                    "non-ASCII or empty object key in JCS-Lite: {key}"
                )));
            }
            if out.contains_key(&key) {
                return Err(de::Error::custom(format!(
                    "duplicate JSON object key in JCS-Lite: {key}"
                )));
            }
            let val = map.next_value_seed(StrictJsonSeed {
                depth: self.depth + 1,
            })?;
            out.insert(key, val);
        }
        Ok(Value::Object(out))
    }
}

/// Parses raw JSON text while enforcing JCS-Lite constraints:
/// depth <= 8, no floats, safe integers only, printable ASCII object keys, and zero duplicate keys.
pub fn parse_jcs_lite_json(raw: &str) -> Result<Value, ArrayError> {
    let mut de = serde_json::Deserializer::from_str(raw);
    let val = StrictJsonSeed { depth: 0 }
        .deserialize(&mut de)
        .map_err(|e| ArrayError::new("DOMAIN_FIELD_INVALID", format!("invalid JCS-Lite JSON: {e}")))?;
    de.end().map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("trailing tokens in JCS-Lite JSON: {e}"),
        )
    })?;
    Ok(val)
}

fn write_canonical_json(value: &Value, depth: usize, out: &mut String) -> Result<(), ArrayError> {
    if depth > DOMAIN_MAX_JSON_DEPTH {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("JSON nesting exceeds max depth {DOMAIN_MAX_JSON_DEPTH}"),
        ));
    }
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => {
            if n.is_f64() {
                return Err(ArrayError::new(
                    "DOMAIN_FIELD_INVALID",
                    format!("floating-point number forbidden in JCS-Lite: {n}"),
                ));
            }
            if let Some(i) = n.as_i64() {
                if !(MIN_SAFE_INT..=MAX_SAFE_INT).contains(&i) {
                    return Err(ArrayError::new(
                        "DOMAIN_FIELD_INVALID",
                        format!("integer out of safe range in JCS-Lite: {i}"),
                    ));
                }
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                if u > MAX_SAFE_INT as u64 {
                    return Err(ArrayError::new(
                        "DOMAIN_FIELD_INVALID",
                        format!("integer out of safe range in JCS-Lite: {u}"),
                    ));
                }
                out.push_str(&u.to_string());
            } else {
                return Err(ArrayError::new(
                    "DOMAIN_FIELD_INVALID",
                    format!("unsupported JSON number in JCS-Lite: {n}"),
                ));
            }
        }
        Value::String(s) => {
            let escaped = serde_json::to_string(s).map_err(|e| {
                ArrayError::new("DOMAIN_FIELD_INVALID", format!("string escape failed: {e}"))
            })?;
            out.push_str(&escaped);
        }
        Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, depth + 1, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = Vec::with_capacity(map.len());
            for k in map.keys() {
                if k.is_empty() || !k.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
                    return Err(ArrayError::new(
                        "DOMAIN_FIELD_INVALID",
                        format!("non-ASCII or empty JSON key forbidden in JCS-Lite: {k}"),
                    ));
                }
                keys.push(k);
            }
            keys.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                let escaped_k = serde_json::to_string(k).map_err(|e| {
                    ArrayError::new("DOMAIN_FIELD_INVALID", format!("key escape failed: {e}"))
                })?;
                out.push_str(&escaped_k);
                out.push(':');
                write_canonical_json(&map[*k], depth + 1, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// JCS-Lite canonical UTF-8 JSON serializer operating directly on `serde_json::Value`.
pub fn canonical_json_string(value: &Value) -> Result<String, ArrayError> {
    let mut out = String::new();
    write_canonical_json(value, 0, &mut out)?;
    Ok(out)
}

/// JCS-Lite canonical UTF-8 JSON byte serializer operating directly on `serde_json::Value`.
pub fn canonical_json_bytes(value: &Value) -> Result<Vec<u8>, ArrayError> {
    Ok(canonical_json_string(value)?.into_bytes())
}

fn omit_top_level_key(val: &Value, omit_key: &str) -> Result<Value, ArrayError> {
    let Some(map) = val.as_object() else {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "expected JSON object",
        ));
    };
    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        if k != omit_key {
            out.insert(k.clone(), v.clone());
        }
    }
    Ok(Value::Object(out))
}

// ---- Domain Identity, Safety Code & Permission Bitmask ----

pub fn derive_domain_id(domain_root_pk: &[u8; 32]) -> String {
    let digest_hex = sha256_hex(domain_root_pk);
    format!("dom_{}", &digest_hex[..16])
}

pub fn derive_domain_safety_code(domain_root_pk: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"CAT-DOMAIN-SAFETY-V3|");
    h.update(domain_root_pk);
    let digest = h.finalize();
    let hex12 = hex::encode(&digest[0..6]).to_ascii_uppercase();
    format!("{}-{}-{}", &hex12[0..4], &hex12[4..8], &hex12[8..12])
}

pub fn permissions_to_mask(permissions: &[&str], kind: &str) -> Result<u16, ArrayError> {
    if kind != "domain_operator" && kind != "cross_domain_delegate" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("invalid delegation kind: {kind}"),
        ));
    }
    if permissions.is_empty() {
        return Err(ArrayError::new(
            "INVALID_PERMISSION_MASK",
            "permissions must be non-empty",
        ));
    }
    let mut mask: u16 = 0;
    for &perm in permissions {
        let bit = match perm {
            "issue_pass" => PERM_ISSUE_PASS,
            "revoke_pass" => PERM_REVOKE_PASS,
            "set_quota" => PERM_SET_QUOTA,
            "kick_tenant" => PERM_KICK_TENANT,
            "manage_nodes" => PERM_MANAGE_NODES,
            "manage_federation" => PERM_MANAGE_FEDERATION,
            "manage_delegations" => PERM_MANAGE_DELEGATIONS,
            other => {
                return Err(ArrayError::new(
                    "INVALID_PERMISSION_MASK",
                    format!("unknown permission: {other}"),
                ));
            }
        };
        mask |= bit;
    }
    if kind == "domain_operator" && (mask & PERM_MANAGE_DELEGATIONS) != 0 {
        return Err(ArrayError::new(
            "INVALID_PERMISSION_MASK",
            "domain_operator must never hold manage_delegations",
        ));
    }
    Ok(mask)
}

pub fn mask_to_permissions(mask: u16, kind: &str) -> Result<Vec<String>, ArrayError> {
    if kind != "domain_operator" && kind != "cross_domain_delegate" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("invalid delegation kind: {kind}"),
        ));
    }
    if mask == 0 || (mask & PERM_UNKNOWN_MASK) != 0 {
        return Err(ArrayError::new(
            "INVALID_PERMISSION_MASK",
            format!("invalid perm_mask: 0x{mask:04x}"),
        ));
    }
    if kind == "domain_operator" && (mask & PERM_MANAGE_DELEGATIONS) != 0 {
        return Err(ArrayError::new(
            "INVALID_PERMISSION_MASK",
            "domain_operator must never hold manage_delegations",
        ));
    }
    let mut out = Vec::new();
    for (name, bit) in PERM_TABLE_SORTED {
        if (mask & bit) != 0 {
            out.push(name.to_string());
        }
    }
    Ok(out)
}

// ---- Strict v3 Relays Binary Codec (IPv4=4, IPv6=6 RFC 5952, Host=1) ----

pub fn encode_relays_bin_v3(relays: &[CardRelayEndpoint]) -> Result<Vec<u8>, ArrayError> {
    if relays.is_empty() || relays.len() > 8 {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("bootstrap_nodes must contain 1..=8 relays, got {}", relays.len()),
        ));
    }
    let mut out = Vec::with_capacity(1 + relays.len() * 64);
    out.push(relays.len() as u8);
    for r in relays {
        assert_no_pipe(&r.node_id, "relay.node_id")?;
        let id_bytes = r.node_id.as_bytes();
        if id_bytes.is_empty() || id_bytes.len() > 64 {
            return Err(ArrayError::new(
                "A1_INVALID",
                "relay node_id length must be 1..=64",
            ));
        }
        if r.port == 0 {
            return Err(ArrayError::new("A1_INVALID", "relay port must be 1..=65535"));
        }
        let cert_raw = hex_to_fixed_lower::<32>(&r.cert_sha256.trim().to_ascii_lowercase(), "relay.cert_sha256")
            .map_err(|e| ArrayError::new("A1_INVALID", e.message))?;

        out.push(id_bytes.len() as u8);
        out.extend_from_slice(id_bytes);

        let host_trimmed = r.host.trim();
        assert_no_pipe(host_trimmed, "relay.host")?;
        if host_trimmed.is_empty() {
            return Err(ArrayError::new("A1_INVALID", "relay host must not be empty"));
        }
        if let Ok(v4) = host_trimmed.parse::<Ipv4Addr>() {
            out.push(4);
            out.extend_from_slice(&v4.octets());
        } else if let Ok(v6) = host_trimmed.parse::<Ipv6Addr>() {
            out.push(6);
            out.extend_from_slice(&v6.octets());
        } else {
            let h_bytes = host_trimmed.as_bytes();
            if h_bytes.is_empty() || h_bytes.len() > 128 {
                return Err(ArrayError::new(
                    "A1_INVALID",
                    "relay hostname length must be 1..=128",
                ));
            }
            out.push(1);
            out.push(h_bytes.len() as u8);
            out.extend_from_slice(h_bytes);
        }

        out.extend_from_slice(&r.port.to_be_bytes());
        out.extend_from_slice(&cert_raw);

        let sni_clean = r.sni.trim();
        assert_no_pipe(sni_clean, "relay.sni")?;
        if sni_clean.is_empty() || sni_clean == DEFAULT_RELAY_SNI {
            out.push(0);
        } else {
            let sni_bytes = sni_clean.as_bytes();
            if sni_bytes.len() > 128 {
                return Err(ArrayError::new(
                    "A1_INVALID",
                    "relay sni length must not exceed 128",
                ));
            }
            out.push(sni_bytes.len() as u8);
            out.extend_from_slice(sni_bytes);
        }
    }
    Ok(out)
}

pub fn decode_relays_bin_v3(
    buf: &[u8],
    start: usize,
) -> Result<(Vec<CardRelayEndpoint>, usize), ArrayError> {
    let mut pos = start;
    let need = |p: usize, n: usize| -> Result<(), ArrayError> {
        if p.checked_add(n).is_none_or(|end| end > buf.len()) {
            return Err(ArrayError::new("A1_INVALID", "truncated relays_bin payload"));
        }
        Ok(())
    };

    need(pos, 1)?;
    let count = buf[pos] as usize;
    pos += 1;
    if count == 0 || count > 8 {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("invalid relay count {count} (expected 1..=8)"),
        ));
    }

    let mut relays = Vec::with_capacity(count);
    for _ in 0..count {
        need(pos, 1)?;
        let id_len = buf[pos] as usize;
        pos += 1;
        if id_len == 0 || id_len > 64 {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid relay id_len {id_len}"),
            ));
        }
        need(pos, id_len)?;
        let node_id = std::str::from_utf8(&buf[pos..pos + id_len])
            .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in relay node_id"))?
            .to_string();
        assert_no_pipe(&node_id, "relay.node_id")?;
        pos += id_len;

        need(pos, 1)?;
        let addr_type = buf[pos];
        pos += 1;
        let host = match addr_type {
            4 => {
                need(pos, 4)?;
                let v4 = Ipv4Addr::new(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
                pos += 4;
                v4.to_string()
            }
            6 => {
                need(pos, 16)?;
                let mut octets = [0u8; 16];
                octets.copy_from_slice(&buf[pos..pos + 16]);
                pos += 16;
                Ipv6Addr::from(octets).to_string()
            }
            1 => {
                need(pos, 1)?;
                let host_len = buf[pos] as usize;
                pos += 1;
                if host_len == 0 || host_len > 128 {
                    return Err(ArrayError::new(
                        "A1_INVALID",
                        format!("invalid relay host_len {host_len}"),
                    ));
                }
                need(pos, host_len)?;
                let h = std::str::from_utf8(&buf[pos..pos + host_len])
                    .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in relay host"))?
                    .to_string();
                assert_no_pipe(&h, "relay.host")?;
                pos += host_len;
                h
            }
            other => {
                return Err(ArrayError::new(
                    "A1_INVALID",
                    format!("unsupported relay addr_type {other}"),
                ));
            }
        };

        need(pos, 2)?;
        let port = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        pos += 2;
        if port == 0 {
            return Err(ArrayError::new("A1_INVALID", "relay port 0 is invalid"));
        }

        need(pos, 32)?;
        let cert_sha256 = hex::encode(&buf[pos..pos + 32]);
        pos += 32;

        need(pos, 1)?;
        let sni_len = buf[pos] as usize;
        pos += 1;
        if sni_len > 128 {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid relay sni_len {sni_len}"),
            ));
        }
        need(pos, sni_len)?;
        let sni = if sni_len == 0 {
            DEFAULT_RELAY_SNI.to_string()
        } else {
            let s = std::str::from_utf8(&buf[pos..pos + sni_len])
                .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in relay sni"))?
                .to_string();
            assert_no_pipe(&s, "relay.sni")?;
            s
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

// ---- AdminDelegationCert (JSON + 116B Compact Operator Block) ----

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AdminDelegationCert {
    pub v: u8,
    pub delegation_id: String,
    pub domain_id: String,
    pub delegator_root_pk: String,
    pub delegatee_pk: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    pub scope_nodes: Vec<String>,
    pub perm_mask: u16,
    pub permissions: Vec<String>,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub root_sig_hex: String,
}

#[derive(Clone, Debug, Default)]
pub struct DelegationVerifyOptions<'a> {
    pub now_sec: Option<u64>,
    pub required_perm: Option<&'a str>,
    pub target_node_id: Option<&'a str>,
    pub revoked_delegations: Option<&'a [String]>,
}

fn normalize_scope_nodes(scope_nodes: &[String]) -> Result<Vec<String>, ArrayError> {
    if scope_nodes.is_empty() {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "scope_nodes must be non-empty",
        ));
    }
    let mut uniq = BTreeSet::new();
    for raw in scope_nodes {
        let s = raw.trim();
        if s.is_empty() {
            continue;
        }
        assert_no_pipe(s, "scope_nodes")?;
        if s == "*" {
            return Ok(vec!["*".to_string()]);
        }
        uniq.insert(s.to_string());
    }
    if uniq.is_empty() {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "scope_nodes must contain at least one valid entry",
        ));
    }
    Ok(uniq.into_iter().collect())
}

fn parse_delegation_id_raw8(delegation_id: &str) -> Result<[u8; 8], ArrayError> {
    let Some(hex_part) = delegation_id.strip_prefix("dlg_") else {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("invalid delegation_id prefix: {delegation_id}"),
        ));
    };
    hex_to_fixed_lower::<8>(hex_part, "delegation_id")
}

fn build_operator_core_52(
    kind_code: u8,
    delegation_id_raw8: &[u8; 8],
    delegatee_pk: &[u8; 32],
    perm_mask: u16,
    issued_at_sec: u32,
    exp_sec: u32,
) -> [u8; OPERATOR_CORE_BYTES] {
    let mut buf = [0u8; OPERATOR_CORE_BYTES];
    buf[0] = 1;
    buf[1] = kind_code;
    buf[2..10].copy_from_slice(delegation_id_raw8);
    buf[10..42].copy_from_slice(delegatee_pk);
    buf[42..44].copy_from_slice(&perm_mask.to_be_bytes());
    buf[44..48].copy_from_slice(&issued_at_sec.to_be_bytes());
    buf[48..52].copy_from_slice(&exp_sec.to_be_bytes());
    buf
}

fn compute_scope_nodes_hash(norm_scope: &[String]) -> Result<[u8; 32], ArrayError> {
    let arr = Value::Array(
        norm_scope
            .iter()
            .map(|s| Value::String(s.clone()))
            .collect(),
    );
    let canonical = canonical_json_bytes(&arr)?;
    Ok(sha256_bytes(&canonical))
}

fn build_delegation_sign_msg(
    domain_root_pk: &[u8; 32],
    core52: &[u8; OPERATOR_CORE_BYTES],
    norm_scope: &[String],
) -> Result<Vec<u8>, ArrayError> {
    let scope_hash = compute_scope_nodes_hash(norm_scope)?;
    let mut msg = Vec::with_capacity(18 + 32 + OPERATOR_CORE_BYTES + 32);
    msg.extend_from_slice(b"CAT-DELEGATION-V3|");
    msg.extend_from_slice(domain_root_pk);
    msg.extend_from_slice(core52);
    msg.extend_from_slice(&scope_hash);
    Ok(msg)
}

#[allow(clippy::too_many_arguments)]
pub fn sign_delegation_cert(
    domain_root_seed: &[u8; 32],
    delegation_id: Option<&str>,
    delegatee_pk_hex: &str,
    kind: &str,
    label: &str,
    scope_nodes: &[String],
    permissions: &[&str],
    issued_at_sec: u32,
    exp_sec: u32,
) -> Result<AdminDelegationCert, ArrayError> {
    let root_pk = ed25519_pk_from_seed(domain_root_seed);
    let root_pk_hex = hex::encode(root_pk);
    let domain_id = derive_domain_id(&root_pk);
    let kind_code = match kind {
        "domain_operator" => DELEGATION_KIND_OPERATOR,
        "cross_domain_delegate" => DELEGATION_KIND_CROSS_DOMAIN,
        other => {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                format!("invalid delegation kind: {other}"),
            ));
        }
    };
    let id_raw8 = match delegation_id {
        Some(id) => parse_delegation_id_raw8(id)?,
        None => random_bytes::<8>(),
    };
    let id_str = format!("dlg_{}", hex::encode(id_raw8));
    let delegatee_pk = hex_to_fixed_lower::<32>(
        &delegatee_pk_hex.trim().to_ascii_lowercase(),
        "delegatee_pk",
    )?;
    let perm_mask = permissions_to_mask(permissions, kind)?;
    let norm_perms = mask_to_permissions(perm_mask, kind)?;
    let norm_scope = normalize_scope_nodes(scope_nodes)?;
    if issued_at_sec == 0 || exp_sec <= issued_at_sec {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "invalid delegation issued_at_sec/exp_sec",
        ));
    }

    let core52 = build_operator_core_52(
        kind_code,
        &id_raw8,
        &delegatee_pk,
        perm_mask,
        issued_at_sec,
        exp_sec,
    );
    let sign_msg = build_delegation_sign_msg(&root_pk, &core52, &norm_scope)?;
    let sig = ed25519_sign(domain_root_seed, &sign_msg);

    let trimmed_label: String = label.trim().chars().take(64).collect();
    Ok(AdminDelegationCert {
        v: 1,
        delegation_id: id_str,
        domain_id,
        delegator_root_pk: root_pk_hex,
        delegatee_pk: hex::encode(delegatee_pk),
        kind: kind.to_string(),
        label: trimmed_label,
        scope_nodes: norm_scope,
        perm_mask,
        permissions: norm_perms,
        issued_at_sec,
        exp_sec,
        root_sig_hex: hex::encode(sig),
    })
}

pub fn encode_operator_compact_116(
    cert: &AdminDelegationCert,
) -> Result<[u8; OPERATOR_COMPACT_BYTES], ArrayError> {
    if cert.v != 1 || cert.kind != "domain_operator" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "compact operator block requires v=1 domain_operator cert",
        ));
    }
    let norm_scope = normalize_scope_nodes(&cert.scope_nodes)?;
    if norm_scope.len() != 1 || norm_scope[0] != "*" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "compact operator block requires scope_nodes=['*']",
        ));
    }
    let _ = mask_to_permissions(cert.perm_mask, "domain_operator")?;
    let id_raw8 = parse_delegation_id_raw8(&cert.delegation_id)?;
    let delegatee_pk = hex_to_fixed_lower::<32>(&cert.delegatee_pk, "delegatee_pk")?;
    let sig64 = hex_to_fixed_lower::<64>(&cert.root_sig_hex, "root_sig_hex")?;

    let core52 = build_operator_core_52(
        DELEGATION_KIND_OPERATOR,
        &id_raw8,
        &delegatee_pk,
        cert.perm_mask,
        cert.issued_at_sec,
        cert.exp_sec,
    );
    let mut out = [0u8; OPERATOR_COMPACT_BYTES];
    out[0..OPERATOR_CORE_BYTES].copy_from_slice(&core52);
    out[OPERATOR_CORE_BYTES..OPERATOR_COMPACT_BYTES].copy_from_slice(&sig64);
    Ok(out)
}

pub fn decode_operator_compact_116(
    buf: &[u8],
    domain_root_pk: &[u8; 32],
) -> Result<AdminDelegationCert, ArrayError> {
    if buf.len() != OPERATOR_COMPACT_BYTES {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!(
                "compact operator block must be {} bytes, got {}",
                OPERATOR_COMPACT_BYTES,
                buf.len()
            ),
        ));
    }
    let v = buf[0];
    let kind_code = buf[1];
    if v != 1 || kind_code != DELEGATION_KIND_OPERATOR {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("invalid compact operator header v={v} kind={kind_code}"),
        ));
    }
    let id_hex = hex::encode(&buf[2..10]);
    let delegatee_pk_hex = hex::encode(&buf[10..42]);
    let perm_mask = u16::from_be_bytes([buf[42], buf[43]]);
    let issued_at_sec = u32::from_be_bytes([buf[44], buf[45], buf[46], buf[47]]);
    let exp_sec = u32::from_be_bytes([buf[48], buf[49], buf[50], buf[51]]);
    let sig_hex = hex::encode(&buf[52..116]);

    let perms = mask_to_permissions(perm_mask, "domain_operator")?;
    if issued_at_sec == 0 || exp_sec <= issued_at_sec {
        return Err(ArrayError::new(
            "A1_INVALID",
            "invalid compact operator validity window",
        ));
    }

    Ok(AdminDelegationCert {
        v: 1,
        delegation_id: format!("dlg_{id_hex}"),
        domain_id: derive_domain_id(domain_root_pk),
        delegator_root_pk: hex::encode(domain_root_pk),
        delegatee_pk: delegatee_pk_hex,
        kind: "domain_operator".to_string(),
        label: String::new(),
        scope_nodes: vec!["*".to_string()],
        perm_mask,
        permissions: perms,
        issued_at_sec,
        exp_sec,
        root_sig_hex: sig_hex,
    })
}

pub fn verify_delegation_cert(
    cert: &AdminDelegationCert,
    expected_domain_root_pk: &[u8; 32],
    opts: &DelegationVerifyOptions<'_>,
) -> Result<(), ArrayError> {
    if cert.v != 1 {
        return Err(ArrayError::new("DOMAIN_FIELD_INVALID", "unsupported delegation cert version"));
    }
    let expected_root_hex = hex::encode(expected_domain_root_pk);
    if cert.delegator_root_pk != expected_root_hex {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "delegator_root_pk does not match expected domain_root_pk",
        ));
    }
    if cert.domain_id != derive_domain_id(expected_domain_root_pk) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "delegation cert domain_id mismatch",
        ));
    }
    let kind_code = match cert.kind.as_str() {
        "domain_operator" => DELEGATION_KIND_OPERATOR,
        "cross_domain_delegate" => DELEGATION_KIND_CROSS_DOMAIN,
        other => {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                format!("unsupported delegation kind: {other}"),
            ));
        }
    };
    if cert.issued_at_sec == 0 || cert.exp_sec <= cert.issued_at_sec {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "invalid delegation validity window",
        ));
    }
    if let Some(revoked) = opts.revoked_delegations {
        if revoked.iter().any(|r| r == &cert.delegation_id) {
            return Err(ArrayError::new(
                "DELEGATION_REVOKED",
                format!("delegation {} has been revoked", cert.delegation_id),
            ));
        }
    }
    if let Some(now_sec) = opts.now_sec {
        if now_sec > cert.exp_sec as u64 {
            return Err(ArrayError::new(
                "DELEGATION_REVOKED",
                "delegation certificate has expired",
            ));
        }
        if (cert.issued_at_sec as u64) > now_sec.saturating_add(MAX_CLOCK_SKEW_SEC) {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "delegation certificate issued_at_sec is in the future",
            ));
        }
    }

    let expected_perms = mask_to_permissions(cert.perm_mask, &cert.kind)?;
    if cert.permissions != expected_perms {
        return Err(ArrayError::new(
            "INVALID_PERMISSION_MASK",
            "permissions array does not match canonical sorted perm_mask expansion",
        ));
    }
    if let Some(req_perm) = opts.required_perm {
        if !expected_perms.iter().any(|p| p == req_perm) {
            return Err(ArrayError::new(
                "DELEGATION_PERMISSION_DENIED",
                format!("delegation lacks required permission '{req_perm}'"),
            ));
        }
    }

    let norm_scope = normalize_scope_nodes(&cert.scope_nodes)?;
    if let Some(target_node) = opts.target_node_id {
        if !norm_scope.iter().any(|n| n == "*" || n == target_node) {
            return Err(ArrayError::new(
                "DELEGATION_PERMISSION_DENIED",
                format!("delegation scope_nodes excludes node '{target_node}'"),
            ));
        }
    }

    let id_raw8 = parse_delegation_id_raw8(&cert.delegation_id)?;
    let delegatee_pk = hex_to_fixed_lower::<32>(&cert.delegatee_pk, "delegatee_pk")?;
    let sig64 = hex_to_fixed_lower::<64>(&cert.root_sig_hex, "root_sig_hex")?;

    let core52 = build_operator_core_52(
        kind_code,
        &id_raw8,
        &delegatee_pk,
        cert.perm_mask,
        cert.issued_at_sec,
        cert.exp_sec,
    );
    let sign_msg = build_delegation_sign_msg(expected_domain_root_pk, &core52, &norm_scope)?;
    if !ed25519_verify(expected_domain_root_pk, &sign_msg, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "delegation certificate root_sig_hex verification failed",
        ));
    }
    Ok(())
}

// ---- Compact Binary Array Access Pass `catlink://a1#` ----

#[derive(Clone, Debug)]
pub struct ArrayAccessPassInput<'a> {
    pub domain_root_pk: Option<[u8; 32]>,
    pub signer_seed: [u8; 32],
    pub operator_cert: Option<&'a AdminDelegationCert>,
    pub pass_id_raw16: Option<[u8; 16]>,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub quota_mb: u32,
    pub allow_full_tenant: bool,
    pub allow_remote_relay: bool,
    pub bound_uid: Option<&'a str>,
    pub label: &'a str,
    pub domain_name: &'a str,
    pub bootstrap_nodes: &'a [CardRelayEndpoint],
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EncodedArrayAccessPassA1 {
    pub uri: String,
    pub b64: String,
    pub pass_id: String,
    pub domain_id: String,
    pub domain_safety_code: String,
    pub pass_sig_hex: String,
    pub byte_length: usize,
    pub char_length: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedArrayAccessPassA1 {
    pub v: u8,
    pub flags: u8,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub domain_safety_code: String,
    pub pass_id: String,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub quota_mb: u32,
    pub scope: String,
    pub allow_full_tenant: bool,
    pub allow_remote_relay: bool,
    pub bound_uid: Option<String>,
    pub label: String,
    pub domain_name: String,
    pub signed_by_operator: bool,
    pub operator_cert: Option<AdminDelegationCert>,
    pub bootstrap_nodes: Vec<CardRelayEndpoint>,
    pub pass_sig_hex: String,
}

#[derive(Clone, Debug, Default)]
pub struct ArrayPassRedeemContext<'a> {
    pub now_sec: Option<u64>,
    pub session_uid: Option<&'a str>,
    pub expected_domain_root_pk: Option<&'a [u8; 32]>,
    pub revoked_passes: Option<&'a [String]>,
    pub revoked_tenants: Option<&'a [String]>,
    pub revoked_delegations: Option<&'a [String]>,
    pub local_blocked_uids: Option<&'a [String]>,
    pub kicked_at_ms: Option<i64>,
}

pub fn encode_array_access_pass_a1(
    input: &ArrayAccessPassInput<'_>,
) -> Result<EncodedArrayAccessPassA1, ArrayError> {
    let signer_pk = ed25519_pk_from_seed(&input.signer_seed);
    let (root_pk, op_compact_116) = if let Some(op_cert) = input.operator_cert {
        let root_pk = hex_to_fixed_lower::<32>(&op_cert.delegator_root_pk, "delegator_root_pk")?;
        if let Some(exp_root) = input.domain_root_pk {
            if exp_root != root_pk {
                return Err(ArrayError::new(
                    "DOMAIN_FIELD_INVALID",
                    "operator_cert delegator_root_pk mismatch",
                ));
            }
        }
        if hex::encode(signer_pk) != op_cert.delegatee_pk {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "signer_seed does not match operator_cert.delegatee_pk",
            ));
        }
        verify_delegation_cert(
            op_cert,
            &root_pk,
            &DelegationVerifyOptions {
                required_perm: Some("issue_pass"),
                ..Default::default()
            },
        )?;
        if input.issued_at_sec < op_cert.issued_at_sec || input.issued_at_sec > op_cert.exp_sec {
            return Err(ArrayError::new(
                "A1_INVALID",
                "pass issued_at_sec falls outside operator_cert validity window",
            ));
        }
        let compact = encode_operator_compact_116(op_cert)?;
        (root_pk, Some(compact))
    } else {
        if let Some(exp_root) = input.domain_root_pk {
            if exp_root != signer_pk {
                return Err(ArrayError::new(
                    "DOMAIN_FIELD_INVALID",
                    "signer_seed does not match domain_root_pk",
                ));
            }
        }
        (signer_pk, None)
    };

    if input.issued_at_sec == 0 || input.exp_sec <= input.issued_at_sec {
        return Err(ArrayError::new(
            "A1_INVALID",
            "exp_sec must be strictly greater than issued_at_sec",
        ));
    }
    let ttl = input.exp_sec - input.issued_at_sec;
    let bound_uid = input.bound_uid.map(str::trim).filter(|s| !s.is_empty());
    if let Some(uid) = bound_uid {
        if !is_valid_uid(uid) {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid bound_uid: {uid}"),
            ));
        }
        if ttl > A1_BOUND_MAX_TTL_SEC {
            return Err(ArrayError::new(
                "A1_INVALID",
                "bound pass TTL exceeds 365 days",
            ));
        }
    } else if ttl > A1_OPEN_MAX_TTL_SEC {
        return Err(ArrayError::new(
            "A1_INVALID",
            "unbound open pass TTL exceeds 24 hours",
        ));
    }

    if input.max_uses == 0 {
        return Err(ArrayError::new(
            "A1_INVALID",
            "max_uses must be in 1..=65535",
        ));
    }
    if input.quota_mb != 0 && !(A1_MIN_QUOTA_MB..=A1_MAX_QUOTA_MB).contains(&input.quota_mb) {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("quota_mb must be 0 or 32..=8192, got {}", input.quota_mb),
        ));
    }

    let label_bytes = input.label.trim().as_bytes();
    if label_bytes.len() > 64 {
        return Err(ArrayError::new(
            "A1_INVALID",
            "label exceeds 64 UTF-8 bytes",
        ));
    }
    let domain_name_bytes = input.domain_name.trim().as_bytes();
    if domain_name_bytes.len() > 64 {
        return Err(ArrayError::new(
            "A1_INVALID",
            "domain_name exceeds 64 UTF-8 bytes",
        ));
    }

    let relays_bin = encode_relays_bin_v3(input.bootstrap_nodes)?;
    let pass_id_raw = input.pass_id_raw16.unwrap_or_else(random_bytes::<16>);

    let mut flags: u8 = 0;
    if bound_uid.is_some() {
        flags |= A1_FLAG_HAS_BOUND_UID;
    }
    if input.allow_full_tenant {
        flags |= A1_FLAG_ALLOW_FULL_TENANT;
    }
    if input.allow_remote_relay {
        flags |= A1_FLAG_ALLOW_REMOTE_RELAY;
    }
    if !label_bytes.is_empty() {
        flags |= A1_FLAG_HAS_LABEL;
    }
    if op_compact_116.is_some() {
        flags |= A1_FLAG_SIGNED_BY_OPERATOR;
    }
    if !domain_name_bytes.is_empty() {
        flags |= A1_FLAG_HAS_DOMAIN_NAME;
    }

    let mut body = Vec::with_capacity(
        64 + 24
            + label_bytes.len()
            + domain_name_bytes.len()
            + if op_compact_116.is_some() {
                OPERATOR_COMPACT_BYTES
            } else {
                0
            }
            + relays_bin.len(),
    );
    body.push(1);
    body.push(flags);
    body.extend_from_slice(&root_pk);
    body.extend_from_slice(&pass_id_raw);
    body.extend_from_slice(&input.issued_at_sec.to_be_bytes());
    body.extend_from_slice(&input.exp_sec.to_be_bytes());
    body.extend_from_slice(&input.max_uses.to_be_bytes());
    body.extend_from_slice(&input.quota_mb.to_be_bytes());

    if let Some(uid) = bound_uid {
        let uid_b = uid.as_bytes();
        body.push(uid_b.len() as u8);
        body.extend_from_slice(uid_b);
    }
    if !label_bytes.is_empty() {
        body.push(label_bytes.len() as u8);
        body.extend_from_slice(label_bytes);
    }
    if !domain_name_bytes.is_empty() {
        body.push(domain_name_bytes.len() as u8);
        body.extend_from_slice(domain_name_bytes);
    }
    if let Some(compact) = op_compact_116 {
        body.extend_from_slice(&compact);
    }
    body.extend_from_slice(&relays_bin);

    let mut sig_msg = Vec::with_capacity(18 + body.len());
    sig_msg.extend_from_slice(b"CAT-ARRAY-PASS-V3|");
    sig_msg.extend_from_slice(&body);
    let pass_sig = ed25519_sign(&input.signer_seed, &sig_msg);

    let mut raw = Vec::with_capacity(body.len() + 64);
    raw.extend_from_slice(&body);
    raw.extend_from_slice(&pass_sig);
    let b64 = B64_URL.encode(&raw);
    let uri = format!("catlink://a1#{b64}");

    Ok(EncodedArrayAccessPassA1 {
        char_length: uri.len(),
        byte_length: raw.len(),
        uri,
        b64,
        pass_id: format!("ap_{}", hex::encode(pass_id_raw)),
        domain_id: derive_domain_id(&root_pk),
        domain_safety_code: derive_domain_safety_code(&root_pk),
        pass_sig_hex: hex::encode(pass_sig),
    })
}

pub fn decode_array_access_pass_a1_bytes(
    buf: &[u8],
) -> Result<DecodedArrayAccessPassA1, ArrayError> {
    if buf.len() < 2 + 32 + 16 + 14 + 1 + 64 {
        return Err(ArrayError::new("A1_INVALID", "array access pass truncated"));
    }
    let body_end = buf.len() - 64;
    let body = &buf[..body_end];
    let mut pass_sig = [0u8; 64];
    pass_sig.copy_from_slice(&buf[body_end..]);

    let mut pos = 0usize;
    let need = |p: usize, n: usize| -> Result<(), ArrayError> {
        if p.checked_add(n).is_none_or(|end| end > body.len()) {
            return Err(ArrayError::new("A1_INVALID", "array access pass truncated"));
        }
        Ok(())
    };

    let v = body[pos];
    pos += 1;
    if v != 1 {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("unsupported a1# version {v}"),
        ));
    }
    let flags = body[pos];
    pos += 1;
    if (flags & A1_FLAG_RESERVED_MASK) != 0 {
        return Err(ArrayError::new(
            "UNSUPPORTED_A1_FLAGS",
            format!("unsupported reserved a1# flags: 0x{flags:02x}"),
        ));
    }

    need(pos, 32 + 16 + 14)?;
    let mut root_pk = [0u8; 32];
    root_pk.copy_from_slice(&body[pos..pos + 32]);
    pos += 32;
    let mut pass_id_raw = [0u8; 16];
    pass_id_raw.copy_from_slice(&body[pos..pos + 16]);
    pos += 16;
    let issued_at_sec = u32::from_be_bytes(body[pos..pos + 4].try_into().unwrap());
    pos += 4;
    let exp_sec = u32::from_be_bytes(body[pos..pos + 4].try_into().unwrap());
    pos += 4;
    let max_uses = u16::from_be_bytes(body[pos..pos + 2].try_into().unwrap());
    pos += 2;
    let quota_mb = u32::from_be_bytes(body[pos..pos + 4].try_into().unwrap());
    pos += 4;

    if issued_at_sec == 0 || exp_sec <= issued_at_sec {
        return Err(ArrayError::new(
            "A1_INVALID",
            "invalid a1# issued_at_sec/exp_sec",
        ));
    }
    if max_uses == 0 {
        return Err(ArrayError::new("A1_INVALID", "a1# max_uses must be >= 1"));
    }
    if quota_mb != 0 && !(A1_MIN_QUOTA_MB..=A1_MAX_QUOTA_MB).contains(&quota_mb) {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!("a1# quota_mb out of range: {quota_mb}"),
        ));
    }

    let bound_uid = if (flags & A1_FLAG_HAS_BOUND_UID) != 0 {
        need(pos, 1)?;
        let uid_len = body[pos] as usize;
        pos += 1;
        if uid_len != 22 {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("a1# bound_uid length must be 22, got {uid_len}"),
            ));
        }
        need(pos, uid_len)?;
        let uid = std::str::from_utf8(&body[pos..pos + uid_len])
            .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in a1# bound_uid"))?
            .to_string();
        pos += uid_len;
        if !is_valid_uid(&uid) {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid a1# bound_uid: {uid}"),
            ));
        }
        Some(uid)
    } else {
        None
    };

    let ttl = exp_sec - issued_at_sec;
    if bound_uid.is_some() {
        if ttl > A1_BOUND_MAX_TTL_SEC {
            return Err(ArrayError::new(
                "A1_INVALID",
                "bound a1# TTL exceeds 365 days",
            ));
        }
    } else if ttl > A1_OPEN_MAX_TTL_SEC {
        return Err(ArrayError::new(
            "A1_INVALID",
            "unbound open a1# TTL exceeds 24 hours",
        ));
    }

    let label = if (flags & A1_FLAG_HAS_LABEL) != 0 {
        need(pos, 1)?;
        let label_len = body[pos] as usize;
        pos += 1;
        if label_len == 0 || label_len > 64 {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid a1# label_len {label_len}"),
            ));
        }
        need(pos, label_len)?;
        let s = std::str::from_utf8(&body[pos..pos + label_len])
            .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in a1# label"))?
            .to_string();
        pos += label_len;
        s
    } else {
        String::new()
    };

    let domain_name = if (flags & A1_FLAG_HAS_DOMAIN_NAME) != 0 {
        need(pos, 1)?;
        let name_len = body[pos] as usize;
        pos += 1;
        if name_len == 0 || name_len > 64 {
            return Err(ArrayError::new(
                "A1_INVALID",
                format!("invalid a1# domain_name len {name_len}"),
            ));
        }
        need(pos, name_len)?;
        let s = std::str::from_utf8(&body[pos..pos + name_len])
            .map_err(|_| ArrayError::new("A1_INVALID", "invalid UTF-8 in a1# domain_name"))?
            .to_string();
        pos += name_len;
        s
    } else {
        String::new()
    };

    let operator_cert = if (flags & A1_FLAG_SIGNED_BY_OPERATOR) != 0 {
        need(pos, OPERATOR_COMPACT_BYTES)?;
        let cert = decode_operator_compact_116(&body[pos..pos + OPERATOR_COMPACT_BYTES], &root_pk)?;
        pos += OPERATOR_COMPACT_BYTES;
        Some(cert)
    } else {
        None
    };

    let (bootstrap_nodes, next_pos) = decode_relays_bin_v3(body, pos)?;
    if next_pos != body.len() {
        return Err(ArrayError::new(
            "A1_INVALID",
            format!(
                "trailing bytes in a1# payload ({} bytes)",
                body.len() - next_pos
            ),
        ));
    }

    let mut sig_msg = Vec::with_capacity(18 + body.len());
    sig_msg.extend_from_slice(b"CAT-ARRAY-PASS-V3|");
    sig_msg.extend_from_slice(body);

    if let Some(ref op_cert) = operator_cert {
        verify_delegation_cert(
            op_cert,
            &root_pk,
            &DelegationVerifyOptions {
                required_perm: Some("issue_pass"),
                ..Default::default()
            },
        )?;
        if issued_at_sec < op_cert.issued_at_sec || issued_at_sec > op_cert.exp_sec {
            return Err(ArrayError::new(
                "A1_INVALID",
                "a1# issued_at_sec outside operator certificate validity window",
            ));
        }
        let op_pk = hex_to_fixed_lower::<32>(&op_cert.delegatee_pk, "operator.delegatee_pk")?;
        if !ed25519_verify(&op_pk, &sig_msg, &pass_sig) {
            return Err(ArrayError::new(
                "A1_INVALID",
                "a1# operator pass_sig verification failed",
            ));
        }
    } else if !ed25519_verify(&root_pk, &sig_msg, &pass_sig) {
        return Err(ArrayError::new(
            "A1_INVALID",
            "a1# root pass_sig verification failed",
        ));
    }

    let allow_full_tenant = (flags & A1_FLAG_ALLOW_FULL_TENANT) != 0;
    Ok(DecodedArrayAccessPassA1 {
        v: 1,
        flags,
        domain_id: derive_domain_id(&root_pk),
        domain_root_pk: hex::encode(root_pk),
        domain_safety_code: derive_domain_safety_code(&root_pk),
        pass_id: format!("ap_{}", hex::encode(pass_id_raw)),
        issued_at_sec,
        exp_sec,
        max_uses,
        quota_mb,
        scope: if allow_full_tenant {
            "full_tenant".to_string()
        } else {
            "chat_only".to_string()
        },
        allow_full_tenant,
        allow_remote_relay: (flags & A1_FLAG_ALLOW_REMOTE_RELAY) != 0,
        bound_uid,
        label,
        domain_name,
        signed_by_operator: operator_cert.is_some(),
        operator_cert,
        bootstrap_nodes,
        pass_sig_hex: hex::encode(pass_sig),
    })
}

pub fn decode_array_access_pass_a1(uri_or_b64: &str) -> Result<DecodedArrayAccessPassA1, ArrayError> {
    let trimmed = uri_or_b64.trim();
    if trimmed.is_empty() {
        return Err(ArrayError::new("A1_INVALID", "empty a1# pass URI"));
    }
    let b64 = if let Some(rest) = trimmed
        .strip_prefix("catlink://a1#")
        .or_else(|| trimmed.strip_prefix("catlink://A1#"))
    {
        rest
    } else if trimmed.contains("://") {
        return Err(ArrayError::new(
            "A1_INVALID",
            "URI scheme must be catlink://a1#",
        ));
    } else {
        trimmed
    };
    let raw = decode_strict_base64url(b64, "catlink://a1#")?;
    decode_array_access_pass_a1_bytes(&raw)
}

pub fn verify_array_access_pass_context(
    pass: &DecodedArrayAccessPassA1,
    ctx: &ArrayPassRedeemContext<'_>,
) -> Result<(), ArrayError> {
    if let Some(exp_root) = ctx.expected_domain_root_pk {
        if pass.domain_root_pk != hex::encode(exp_root) {
            return Err(ArrayError::new(
                "A1_INVALID",
                "a1# domain_root_pk does not match target domain topology",
            ));
        }
    }
    if let Some(now_sec) = ctx.now_sec {
        if (pass.issued_at_sec as u64) > now_sec.saturating_add(MAX_CLOCK_SKEW_SEC) {
            return Err(ArrayError::new(
                "A1_INVALID",
                "a1# issued_at_sec is too far in the future",
            ));
        }
        if now_sec > pass.exp_sec as u64 {
            return Err(ArrayError::new(
                "PASS_EXPIRED",
                "array access pass has expired",
            ));
        }
        if let Some(ref op_cert) = pass.operator_cert {
            if now_sec > op_cert.exp_sec as u64 {
                return Err(ArrayError::new(
                    "DELEGATION_REVOKED",
                    "embedded operator delegation certificate has expired",
                ));
            }
        }
    }
    if let (Some(op_cert), Some(revoked_dlgs)) = (&pass.operator_cert, ctx.revoked_delegations) {
        if revoked_dlgs.iter().any(|d| d == &op_cert.delegation_id) {
            return Err(ArrayError::new(
                "DELEGATION_REVOKED",
                format!("operator delegation {} was revoked", op_cert.delegation_id),
            ));
        }
    }
    if let Some(revoked_passes) = ctx.revoked_passes {
        if revoked_passes.iter().any(|p| p == &pass.pass_id) {
            return Err(ArrayError::new(
                "PASS_REVOKED",
                format!("array access pass {} was revoked", pass.pass_id),
            ));
        }
    }
    if let Some(session_uid) = ctx.session_uid {
        if let Some(ref bound) = pass.bound_uid {
            if bound != session_uid {
                return Err(ArrayError::new(
                    "PASS_BOUND_UID_MISMATCH",
                    "pass is bound to a different uid",
                ));
            }
        }
        if let Some(revoked_tenants) = ctx.revoked_tenants {
            if revoked_tenants.iter().any(|u| u == session_uid) {
                return Err(ArrayError::new(
                    "TENANT_KICKED",
                    "uid is listed in revoked_tenants",
                ));
            }
        }
        if let Some(blocked) = ctx.local_blocked_uids {
            if blocked.iter().any(|u| u == session_uid) {
                return Err(ArrayError::new(
                    "TENANT_KICKED",
                    "uid is listed in local_blocked_uids",
                ));
            }
        }
    }
    if let Some(kicked_at_ms) = ctx.kicked_at_ms {
        if kicked_at_ms > 0 && (pass.issued_at_sec as i64) * 1000 <= kicked_at_ms {
            return Err(ArrayError::new(
                "TENANT_PASS_PREDATES_KICK",
                "pass was issued at or before the tenant kick timestamp",
            ));
        }
    }
    Ok(())
}

// ---- DomainTopology Verification & Tie-Breaker ----

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainEndpointDescriptor {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub servername: Option<String>,
    #[serde(default)]
    pub high_bandwidth: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainTopologyNode {
    pub node_id: String,
    pub endpoints: Vec<DomainEndpointDescriptor>,
    pub cert_sha256: String,
    pub node_ed25519_pk: String,
    #[serde(default)]
    pub prev_node_ed25519_pk: Option<String>,
    pub state: String,
    #[serde(default)]
    pub priority: u32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainTopology {
    pub v: u8,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub display_name: String,
    pub epoch: u64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
    pub default_routing_policy: String,
    pub default_tenant_quota_bytes: u64,
    pub guest_pool_quota_bytes: u64,
    pub nodes: Vec<DomainTopologyNode>,
    #[serde(default)]
    pub compromised_node_pks: Vec<String>,
    #[serde(default)]
    pub revoked_passes: Vec<String>,
    #[serde(default)]
    pub revoked_tenants: Vec<String>,
    #[serde(default)]
    pub revoked_delegations: Vec<String>,
    #[serde(default)]
    pub local_blocked_uids: Vec<String>,
    #[serde(default)]
    pub federation_links: Vec<Value>,
    pub root_sig_hex: String,
}

impl DomainTopology {
    pub fn active_node_pks(&self) -> Vec<String> {
        let mut pks = Vec::new();
        for n in &self.nodes {
            if !n.node_ed25519_pk.is_empty()
                && !self
                    .compromised_node_pks
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case(&n.node_ed25519_pk))
            {
                pks.push(n.node_ed25519_pk.to_ascii_lowercase());
            }
            if let Some(ref prev) = n.prev_node_ed25519_pk {
                if !prev.is_empty()
                    && !self
                        .compromised_node_pks
                        .iter()
                        .any(|c| c.eq_ignore_ascii_case(prev))
                {
                    pks.push(prev.to_ascii_lowercase());
                }
            }
        }
        pks
    }
}

pub fn sign_domain_topology_value(
    domain_root_seed: &[u8; 32],
    topo_without_sig: &Value,
) -> Result<Value, ArrayError> {
    let root_pk = ed25519_pk_from_seed(domain_root_seed);
    let root_pk_hex = hex::encode(root_pk);
    let domain_id = derive_domain_id(&root_pk);

    let mut body = omit_top_level_key(topo_without_sig, "root_sig_hex")?;
    let obj = body
        .as_object_mut()
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "topology must be JSON object"))?;
    obj.insert("v".to_string(), Value::Number(1u64.into()));
    obj.insert("domain_root_pk".to_string(), Value::String(root_pk_hex));
    obj.insert("domain_id".to_string(), Value::String(domain_id));

    let canonical = canonical_json_bytes(&body)?;
    if canonical.len() > MAX_DOMAIN_TOPOLOGY_BYTES {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "DomainTopology exceeds 64 KiB limit",
        ));
    }
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-DOMAIN-TOPO-V3|");
    msg.extend_from_slice(&canonical);
    let sig = ed25519_sign(domain_root_seed, &msg);

    let mut out = body;
    out.as_object_mut()
        .unwrap()
        .insert("root_sig_hex".to_string(), Value::String(hex::encode(sig)));
    Ok(out)
}

/// Verifies a `DomainTopology` directly from raw `serde_json::Value` (never re-serializing a struct).
pub fn verify_domain_topology_value(
    topo_val: &Value,
    expected_domain_root_pk: Option<&[u8; 32]>,
) -> Result<DomainTopology, ArrayError> {
    let obj = topo_val.as_object().ok_or_else(|| {
        ArrayError::new("DOMAIN_FIELD_INVALID", "DomainTopology must be a JSON object")
    })?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "unsupported DomainTopology version",
        ));
    }
    let root_pk_hex = obj
        .get("domain_root_pk")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing domain_root_pk"))?;
    let root_pk = hex_to_fixed_lower::<32>(root_pk_hex, "domain_root_pk")?;
    if let Some(exp) = expected_domain_root_pk {
        if &root_pk != exp {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "DomainTopology domain_root_pk mismatch",
            ));
        }
    }
    let domain_id = obj
        .get("domain_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing domain_id"))?;
    if domain_id != derive_domain_id(&root_pk) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "DomainTopology domain_id does not match domain_root_pk",
        ));
    }
    let sig_hex = obj
        .get("root_sig_hex")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing root_sig_hex"))?;
    let sig64 = hex_to_fixed_lower::<64>(sig_hex, "root_sig_hex")?;

    let without_sig = omit_top_level_key(topo_val, "root_sig_hex")?;
    let canonical = canonical_json_bytes(&without_sig)?;
    if canonical.len() > MAX_DOMAIN_TOPOLOGY_BYTES {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "DomainTopology exceeds 64 KiB limit",
        ));
    }
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-DOMAIN-TOPO-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&root_pk, &msg, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "DomainTopology root_sig_hex verification failed",
        ));
    }

    let topo: DomainTopology = serde_json::from_value(topo_val.clone()).map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("DomainTopology schema decode failed: {e}"),
        )
    })?;
    Ok(topo)
}

/// Deterministic `DomainTopology` Tie-Breaker:
/// `epoch` -> `updated_at_ms` -> `SHA256(canonical_json_bytes(without_root_sig_hex))`.
pub fn compare_domain_topology_version(
    incoming: &Value,
    current: &Value,
) -> Result<Ordering, ArrayError> {
    let e_in = incoming
        .get("epoch")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "incoming missing epoch"))?;
    let e_cur = current
        .get("epoch")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "current missing epoch"))?;
    if e_in != e_cur {
        return Ok(e_in.cmp(&e_cur));
    }
    let t_in = incoming
        .get("updated_at_ms")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "incoming missing updated_at_ms"))?;
    let t_cur = current
        .get("updated_at_ms")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "current missing updated_at_ms"))?;
    if t_in != t_cur {
        return Ok(t_in.cmp(&t_cur));
    }
    let h_in = sha256_hex(&canonical_json_bytes(&omit_top_level_key(
        incoming,
        "root_sig_hex",
    )?)?);
    let h_cur = sha256_hex(&canonical_json_bytes(&omit_top_level_key(
        current,
        "root_sig_hex",
    )?)?);
    Ok(h_in.cmp(&h_cur))
}

// ---- TenantGrantCert & TenantKickNotice ----

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantGrantCert {
    pub v: u8,
    pub grant_id: String,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub uid: String,
    pub pass_id: String,
    pub scope: String,
    pub allow_remote_relay: bool,
    pub quota_bytes: u64,
    pub rejoin_epoch: u64,
    pub issued_at_ms: i64,
    pub exp_ms: i64,
    pub issuer_node_id: String,
    pub issuer_node_pk: String,
    pub issuer_sig_hex: String,
}

pub fn sign_tenant_grant_cert_value(
    node_ed25519_seed: &[u8; 32],
    grant_without_sig: &Value,
) -> Result<Value, ArrayError> {
    let node_pk = ed25519_pk_from_seed(node_ed25519_seed);
    let mut body = omit_top_level_key(grant_without_sig, "issuer_sig_hex")?;
    let obj = body
        .as_object_mut()
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "grant must be JSON object"))?;
    obj.insert("v".to_string(), Value::Number(1u64.into()));
    obj.insert(
        "issuer_node_pk".to_string(),
        Value::String(hex::encode(node_pk)),
    );

    let canonical = canonical_json_bytes(&body)?;
    let mut msg = Vec::with_capacity(20 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-GRANT-V3|");
    msg.extend_from_slice(&canonical);
    let sig = ed25519_sign(node_ed25519_seed, &msg);

    let mut out = body;
    out.as_object_mut()
        .unwrap()
        .insert("issuer_sig_hex".to_string(), Value::String(hex::encode(sig)));
    Ok(out)
}

pub fn verify_tenant_grant_cert_value(
    grant_val: &Value,
    allowed_node_pks: Option<&[String]>,
    compromised_node_pks: Option<&[String]>,
    now_ms: Option<i64>,
) -> Result<TenantGrantCert, ArrayError> {
    let obj = grant_val.as_object().ok_or_else(|| {
        ArrayError::new("DOMAIN_FIELD_INVALID", "TenantGrantCert must be a JSON object")
    })?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "unsupported TenantGrantCert version",
        ));
    }
    let issuer_pk_hex = obj
        .get("issuer_node_pk")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing issuer_node_pk"))?;
    let issuer_pk = hex_to_fixed_lower::<32>(issuer_pk_hex, "issuer_node_pk")?;
    if let Some(compromised) = compromised_node_pks {
        if compromised
            .iter()
            .any(|p| p.eq_ignore_ascii_case(issuer_pk_hex))
        {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "grant issuer_node_pk is in compromised_node_pks",
            ));
        }
    }
    if let Some(allowed) = allowed_node_pks {
        if !allowed.iter().any(|p| p.eq_ignore_ascii_case(issuer_pk_hex)) {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "grant issuer_node_pk is not an authorized domain node key",
            ));
        }
    }
    let sig_hex = obj
        .get("issuer_sig_hex")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing issuer_sig_hex"))?;
    let sig64 = hex_to_fixed_lower::<64>(sig_hex, "issuer_sig_hex")?;

    let without_sig = omit_top_level_key(grant_val, "issuer_sig_hex")?;
    let canonical = canonical_json_bytes(&without_sig)?;
    let mut msg = Vec::with_capacity(20 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-GRANT-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&issuer_pk, &msg, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "TenantGrantCert issuer_sig_hex verification failed",
        ));
    }

    let grant: TenantGrantCert = serde_json::from_value(grant_val.clone()).map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("TenantGrantCert schema decode failed: {e}"),
        )
    })?;
    let root_pk = hex_to_fixed_lower::<32>(&grant.domain_root_pk, "domain_root_pk")?;
    if grant.domain_id != derive_domain_id(&root_pk) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantGrantCert domain_id mismatch",
        ));
    }
    if !grant
        .grant_id
        .strip_prefix("tg_")
        .is_some_and(|h| is_valid_lower_hex(h, 24))
    {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantGrantCert grant_id must match tg_<24_hex>",
        ));
    }
    if !is_valid_uid(&grant.uid) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantGrantCert uid invalid",
        ));
    }
    if grant.scope != "chat_only" && grant.scope != "full_tenant" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantGrantCert scope must be chat_only or full_tenant",
        ));
    }
    if grant.exp_ms <= grant.issued_at_ms {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantGrantCert exp_ms must exceed issued_at_ms",
        ));
    }
    if let Some(now) = now_ms {
        if now > grant.exp_ms {
            return Err(ArrayError::new(
                "GRANT_EXPIRED",
                "TenantGrantCert has expired",
            ));
        }
    }
    Ok(grant)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantKickNotice {
    pub v: u8,
    pub domain_id: String,
    pub target_uid: String,
    pub rejoin_epoch: u64,
    pub kicked_at_ms: i64,
    pub purge_cloud_data: bool,
    pub signer_pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_cert: Option<AdminDelegationCert>,
    pub sig_hex: String,
}

pub fn sign_tenant_kick_notice_value(
    signer_seed: &[u8; 32],
    notice_without_sig: &Value,
) -> Result<Value, ArrayError> {
    let signer_pk = ed25519_pk_from_seed(signer_seed);
    let mut body = omit_top_level_key(notice_without_sig, "sig_hex")?;
    let obj = body
        .as_object_mut()
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "kick notice must be JSON object"))?;
    obj.insert("v".to_string(), Value::Number(1u64.into()));
    obj.insert(
        "signer_pk".to_string(),
        Value::String(hex::encode(signer_pk)),
    );

    let canonical = canonical_json_bytes(&body)?;
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-KICK-V3|");
    msg.extend_from_slice(&canonical);
    let sig = ed25519_sign(signer_seed, &msg);

    let mut out = body;
    out.as_object_mut()
        .unwrap()
        .insert("sig_hex".to_string(), Value::String(hex::encode(sig)));
    Ok(out)
}

pub fn verify_tenant_kick_notice_value(
    notice_val: &Value,
    domain_root_pk: &[u8; 32],
    revoked_delegations: Option<&[String]>,
) -> Result<TenantKickNotice, ArrayError> {
    let obj = notice_val.as_object().ok_or_else(|| {
        ArrayError::new("DOMAIN_FIELD_INVALID", "TenantKickNotice must be a JSON object")
    })?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "unsupported TenantKickNotice version",
        ));
    }
    let expected_domain_id = derive_domain_id(domain_root_pk);
    let domain_id = obj
        .get("domain_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing domain_id"))?;
    if domain_id != expected_domain_id {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantKickNotice domain_id mismatch",
        ));
    }
    let signer_pk_hex = obj
        .get("signer_pk")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing signer_pk"))?;
    let signer_pk = hex_to_fixed_lower::<32>(signer_pk_hex, "signer_pk")?;
    let sig_hex = obj
        .get("sig_hex")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ArrayError::new("DOMAIN_FIELD_INVALID", "missing sig_hex"))?;
    let sig64 = hex_to_fixed_lower::<64>(sig_hex, "sig_hex")?;

    let without_sig = omit_top_level_key(notice_val, "sig_hex")?;
    let canonical = canonical_json_bytes(&without_sig)?;
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-KICK-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&signer_pk, &msg, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "TenantKickNotice sig_hex verification failed",
        ));
    }

    let notice: TenantKickNotice = serde_json::from_value(notice_val.clone()).map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("TenantKickNotice schema decode failed: {e}"),
        )
    })?;
    if !is_valid_uid(&notice.target_uid) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantKickNotice target_uid invalid",
        ));
    }
    if notice.kicked_at_ms <= 0 {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "TenantKickNotice kicked_at_ms must be positive",
        ));
    }
    if &signer_pk != domain_root_pk {
        let Some(ref dlg) = notice.delegation_cert else {
            return Err(ArrayError::new(
                "ADMIN_SIGNATURE_REQUIRED",
                "non-root kick notice requires delegation_cert",
            ));
        };
        if !dlg.delegatee_pk.eq_ignore_ascii_case(&notice.signer_pk) {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "kick notice signer_pk does not match delegation_cert.delegatee_pk",
            ));
        }
        let kicked_sec = (notice.kicked_at_ms / 1000) as u64;
        if kicked_sec > dlg.exp_sec as u64 {
            return Err(ArrayError::new(
                "DELEGATION_REVOKED",
                "kick notice delegation_cert had already expired at kicked_at_ms",
            ));
        }
        if kicked_sec < dlg.issued_at_sec as u64 {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "kick notice kicked_at_ms predates delegation_cert issued_at_sec",
            ));
        }
        verify_delegation_cert(
            dlg,
            domain_root_pk,
            &DelegationVerifyOptions {
                now_sec: Some(kicked_sec),
                required_perm: Some("kick_tenant"),
                revoked_delegations,
                ..Default::default()
            },
        )?;
    }
    Ok(notice)
}

// ---- Multi-Tenant Zero-Knowledge E2EE (`v3_tenant_aead`) & Sealed Webhook (`v3_webhook_sealed`) ----

pub fn derive_tenant_root_key(account_master_seed: &[u8; 32]) -> [u8; 32] {
    hkdf_sha256_32(
        account_master_seed,
        b"CATLINK-ID-SALT-V2",
        b"CATLINK-TENANT-ROOT-V3",
    )
}

pub fn derive_lan_auth_key_v3(
    account_master_seed: &[u8; 32],
    uid: &str,
) -> Result<[u8; 32], ArrayError> {
    assert_no_pipe(uid, "uid")?;
    let tenant_root = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-LAN-AUTH-V3|{uid}");
    Ok(hkdf_sha256_32(
        &tenant_root,
        b"CAT-LAN-SALT-V3",
        info.as_bytes(),
    ))
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RevokedDevicePolicyOutcome {
    LiveAllowed,
    HistoricalReadOnly,
    Rejected,
}

/// Evaluates Plan_v11 §2.7 revoked-device historical-read policy:
/// - Active devices: LiveAllowed
/// - Revoked devices: `created_at_ms < revoked_at_ms` and non-control op -> HistoricalReadOnly
/// - Control ops or `created_at_ms >= revoked_at_ms - 60_000` -> Rejected
pub fn evaluate_revoked_device_message_policy(
    revoked_at_ms: Option<i64>,
    created_at_ms: i64,
    is_control_op: bool,
) -> RevokedDevicePolicyOutcome {
    let Some(rev_ts) = revoked_at_ms else {
        return RevokedDevicePolicyOutcome::LiveAllowed;
    };
    if is_control_op {
        return RevokedDevicePolicyOutcome::Rejected;
    }
    if created_at_ms < rev_ts.saturating_sub(REVOKED_DEVICE_GRACE_MS) {
        RevokedDevicePolicyOutcome::HistoricalReadOnly
    } else {
        RevokedDevicePolicyOutcome::Rejected
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_tenant_envelope_v3_aad(
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
) -> Result<Vec<u8>, ArrayError> {
    for (name, val) in [
        ("domain_id", domain_id),
        ("tenant_uid", tenant_uid),
        ("target_entity", target_entity),
        ("msg_id", msg_id),
        ("from_peer", from_peer),
        ("origin_kind", origin_kind),
        ("compression", compression),
        ("msg_salt_hex", msg_salt_hex),
    ] {
        assert_no_pipe(val, name)?;
    }
    Ok(format!(
        "CAT-TENANT-ENV-V3|v3_tenant_aead|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}|{from_peer}|{origin_kind}|{compression}|{created_at_ms}|{msg_salt_hex}"
    )
    .into_bytes())
}

pub fn build_tenant_envelope_v3_sign_digest(
    aad: &[u8],
    nonce12: &[u8; 12],
    ciphertext_raw: &[u8],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"CAT-TENANT-SIG-V3|");
    h.update((aad.len() as u32).to_be_bytes());
    h.update(aad);
    h.update(nonce12);
    h.update(ciphertext_raw);
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EncryptedTenantEnvelopeV3 {
    pub enc_scheme: String,
    pub msg_salt_hex: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
    pub sender_sig_hex: String,
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_tenant_envelope_v3(
    account_master_seed: &[u8; 32],
    device_ed25519_seed: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    plaintext_bytes: &[u8],
    msg_salt: [u8; 16],
    nonce12: [u8; 12],
) -> Result<EncryptedTenantEnvelopeV3, ArrayError> {
    assert_no_pipe(domain_id, "domain_id")?;
    assert_no_pipe(tenant_uid, "tenant_uid")?;
    assert_no_pipe(target_entity, "target_entity")?;
    assert_no_pipe(msg_id, "msg_id")?;
    let msg_salt_hex = hex::encode(msg_salt);
    let nonce_hex = hex::encode(nonce12);

    let tenant_root = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-TENANT-AEAD-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let msg_key = hkdf_sha256_32(&tenant_root, &msg_salt, info.as_bytes());
    let aad = build_tenant_envelope_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        from_peer,
        origin_kind,
        compression,
        created_at_ms,
        &msg_salt_hex,
    )?;

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    let ct_raw = cipher
        .encrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: plaintext_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| ArrayError::new("AEAD_AUTH_FAILED", "v3_tenant_aead encrypt failed"))?;

    let mut hash_buf = Vec::with_capacity(12 + ct_raw.len());
    hash_buf.extend_from_slice(&nonce12);
    hash_buf.extend_from_slice(&ct_raw);
    let plain_sha256 = sha256_hex(&hash_buf);

    let sig_digest = build_tenant_envelope_v3_sign_digest(&aad, &nonce12, &ct_raw);
    let sender_sig_hex = hex::encode(ed25519_sign(device_ed25519_seed, &sig_digest));

    Ok(EncryptedTenantEnvelopeV3 {
        enc_scheme: ENC_SCHEME_V3_TENANT_AEAD.to_string(),
        msg_salt_hex,
        nonce_hex,
        ciphertext_b64: B64_STD.encode(&ct_raw),
        plain_sha256,
        sender_sig_hex,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn decrypt_tenant_envelope_v3(
    account_master_seed: &[u8; 32],
    sender_device_ed25519_pk: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
    nonce_hex: &str,
    ciphertext_b64: &str,
    plain_sha256: Option<&str>,
    sender_sig_hex: &str,
) -> Result<Vec<u8>, ArrayError> {
    let salt16 = hex_to_fixed_lower::<16>(msg_salt_hex, "msg_salt_hex")?;
    let nonce12 = hex_to_fixed_lower::<12>(nonce_hex, "nonce_hex")?;
    let ct_raw = B64_STD
        .decode(ciphertext_b64.trim())
        .map_err(|_| ArrayError::new("DOMAIN_FIELD_INVALID", "invalid ciphertext_b64"))?;

    if let Some(expected_sha) = plain_sha256 {
        let mut hash_buf = Vec::with_capacity(12 + ct_raw.len());
        hash_buf.extend_from_slice(&nonce12);
        hash_buf.extend_from_slice(&ct_raw);
        let actual_sha = sha256_hex(&hash_buf);
        if !ct_eq(
            actual_sha.as_bytes(),
            expected_sha.trim().to_ascii_lowercase().as_bytes(),
        ) {
            return Err(ArrayError::new(
                "AEAD_AUTH_FAILED",
                "plain_sha256 mismatch on v3_tenant_aead envelope",
            ));
        }
    }

    let aad = build_tenant_envelope_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        from_peer,
        origin_kind,
        compression,
        created_at_ms,
        msg_salt_hex,
    )?;
    let sig_digest = build_tenant_envelope_v3_sign_digest(&aad, &nonce12, &ct_raw);
    let sig64 = hex_to_fixed_lower::<64>(sender_sig_hex, "sender_sig_hex")?;
    if !ed25519_verify(sender_device_ed25519_pk, &sig_digest, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "v3_tenant_aead sender_sig_hex verification failed",
        ));
    }

    let tenant_root = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-TENANT-AEAD-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let msg_key = hkdf_sha256_32(&tenant_root, &salt16, info.as_bytes());
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &ct_raw,
                aad: &aad,
            },
        )
        .map_err(|_| ArrayError::new("AEAD_AUTH_FAILED", "v3_tenant_aead decrypt failed"))
}

pub fn build_webhook_sealed_v3_aad(
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    eph_x25519_pk_hex: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
) -> Result<Vec<u8>, ArrayError> {
    for (name, val) in [
        ("domain_id", domain_id),
        ("tenant_uid", tenant_uid),
        ("target_entity", target_entity),
        ("msg_id", msg_id),
        ("eph_x25519_pk", eph_x25519_pk_hex),
        ("msg_salt_hex", msg_salt_hex),
    ] {
        assert_no_pipe(val, name)?;
    }
    Ok(format!(
        "CAT-WEBHOOK-ENV-V3|v3_webhook_sealed|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}|{eph_x25519_pk_hex}|{created_at_ms}|{msg_salt_hex}"
    )
    .into_bytes())
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SealedWebhookEnvelopeV3 {
    pub enc_scheme: String,
    pub eph_x25519_pk: String,
    pub msg_salt_hex: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
}

#[allow(clippy::too_many_arguments)]
pub fn seal_webhook_envelope_v3(
    recipient_account_x25519_pk: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    created_at_ms: i64,
    plaintext_bytes: &[u8],
    eph_x25519_sk_raw: [u8; 32],
    msg_salt: [u8; 16],
    nonce12: [u8; 12],
) -> Result<SealedWebhookEnvelopeV3, ArrayError> {
    assert_no_pipe(domain_id, "domain_id")?;
    assert_no_pipe(tenant_uid, "tenant_uid")?;
    assert_no_pipe(target_entity, "target_entity")?;
    assert_no_pipe(msg_id, "msg_id")?;

    let eph_pk = x25519_pk_from_sk(eph_x25519_sk_raw);
    let eph_pk_hex = hex::encode(eph_pk);
    let msg_salt_hex = hex::encode(msg_salt);
    let shared = x25519_shared_secret(eph_x25519_sk_raw, *recipient_account_x25519_pk)
        .map_err(|e| ArrayError::new("DOMAIN_FIELD_INVALID", e))?;

    let mut seal_salt = [0u8; 16 + 32 + 32];
    seal_salt[0..16].copy_from_slice(&msg_salt);
    seal_salt[16..48].copy_from_slice(&eph_pk);
    seal_salt[48..80].copy_from_slice(recipient_account_x25519_pk);
    let info = format!("CAT-WEBHOOK-SEAL-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let seal_key = hkdf_sha256_32(&shared, &seal_salt, info.as_bytes());
    let aad = build_webhook_sealed_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        &eph_pk_hex,
        created_at_ms,
        &msg_salt_hex,
    )?;

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&seal_key));
    let ct_raw = cipher
        .encrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: plaintext_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| ArrayError::new("AEAD_AUTH_FAILED", "v3_webhook_sealed encrypt failed"))?;

    let mut hash_buf = Vec::with_capacity(12 + ct_raw.len());
    hash_buf.extend_from_slice(&nonce12);
    hash_buf.extend_from_slice(&ct_raw);
    let plain_sha256 = sha256_hex(&hash_buf);

    Ok(SealedWebhookEnvelopeV3 {
        enc_scheme: ENC_SCHEME_V3_WEBHOOK_SEALED.to_string(),
        eph_x25519_pk: eph_pk_hex,
        msg_salt_hex,
        nonce_hex: hex::encode(nonce12),
        ciphertext_b64: B64_STD.encode(&ct_raw),
        plain_sha256,
    })
}

/// Unseals an untrusted external `v3_webhook_sealed` X25519 ECIES payload.
/// Callers MUST treat the resulting plaintext strictly as read-only display data
/// and never execute control or automation actions from it.
#[allow(clippy::too_many_arguments)]
pub fn unseal_webhook_envelope_v3(
    recipient_account_x25519_sk: [u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    eph_x25519_pk_hex: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
    nonce_hex: &str,
    ciphertext_b64: &str,
    plain_sha256: Option<&str>,
) -> Result<Vec<u8>, ArrayError> {
    assert_no_pipe(domain_id, "domain_id")?;
    assert_no_pipe(tenant_uid, "tenant_uid")?;
    assert_no_pipe(target_entity, "target_entity")?;
    assert_no_pipe(msg_id, "msg_id")?;

    let acct_pk = x25519_pk_from_sk(recipient_account_x25519_sk);
    let eph_pk = hex_to_fixed_lower::<32>(
        &eph_x25519_pk_hex.trim().to_ascii_lowercase(),
        "eph_x25519_pk",
    )?;
    let salt16 = hex_to_fixed_lower::<16>(msg_salt_hex, "msg_salt_hex")?;
    let nonce12 = hex_to_fixed_lower::<12>(nonce_hex, "nonce_hex")?;
    let ct_raw = B64_STD
        .decode(ciphertext_b64.trim())
        .map_err(|_| ArrayError::new("DOMAIN_FIELD_INVALID", "invalid ciphertext_b64"))?;

    if let Some(expected_sha) = plain_sha256 {
        let mut hash_buf = Vec::with_capacity(12 + ct_raw.len());
        hash_buf.extend_from_slice(&nonce12);
        hash_buf.extend_from_slice(&ct_raw);
        let actual_sha = sha256_hex(&hash_buf);
        if !ct_eq(
            actual_sha.as_bytes(),
            expected_sha.trim().to_ascii_lowercase().as_bytes(),
        ) {
            return Err(ArrayError::new(
                "AEAD_AUTH_FAILED",
                "plain_sha256 mismatch on v3_webhook_sealed envelope",
            ));
        }
    }

    let shared = x25519_shared_secret(recipient_account_x25519_sk, eph_pk)
        .map_err(|e| ArrayError::new("DOMAIN_FIELD_INVALID", e))?;
    let mut seal_salt = [0u8; 16 + 32 + 32];
    seal_salt[0..16].copy_from_slice(&salt16);
    seal_salt[16..48].copy_from_slice(&eph_pk);
    seal_salt[48..80].copy_from_slice(&acct_pk);
    let info = format!("CAT-WEBHOOK-SEAL-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let seal_key = hkdf_sha256_32(&shared, &seal_salt, info.as_bytes());
    let aad = build_webhook_sealed_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        &hex::encode(eph_pk),
        created_at_ms,
        msg_salt_hex,
    )?;

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&seal_key));
    cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &ct_raw,
                aad: &aad,
            },
        )
        .map_err(|_| ArrayError::new("AEAD_AUTH_FAILED", "v3_webhook_sealed decrypt failed"))
}

// ---- CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3 ----

#[derive(Clone, Debug)]
pub struct AuthV3SignParams<'a> {
    pub challenge: &'a str,
    pub node_id: &'a str,
    pub cert_sha256: &'a str,
    pub domain_id: &'a str,
    pub uid: &'a str,
    pub device_id: &'a str,
    pub auth_mode: &'a str,
    pub pass_or_grant_id: &'a str,
    pub enroll_token_sha256: &'a str,
    pub timestamp_ms: i64,
}

pub fn build_auth_v3_sign_payload(params: &AuthV3SignParams<'_>) -> Result<Vec<u8>, ArrayError> {
    let cert_norm = params.cert_sha256.trim().to_ascii_lowercase();
    if !is_valid_lower_hex(&cert_norm, 64) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "cert_sha256 must be 64-char lowercase hex",
        ));
    }
    for (name, val) in [
        ("challenge", params.challenge),
        ("node_id", params.node_id),
        ("domain_id", params.domain_id),
        ("uid", params.uid),
        ("device_id", params.device_id),
        ("auth_mode", params.auth_mode),
        ("pass_or_grant_id", params.pass_or_grant_id),
        ("enroll_token_sha256", params.enroll_token_sha256),
    ] {
        assert_no_pipe(val, name)?;
    }
    Ok(format!(
        "CAT-AUTH-V3|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        params.challenge,
        params.node_id,
        cert_norm,
        params.domain_id,
        params.uid,
        params.device_id,
        params.auth_mode,
        params.pass_or_grant_id,
        params.enroll_token_sha256,
        params.timestamp_ms
    )
    .into_bytes())
}

pub fn sign_auth_v3(
    device_ed25519_seed: &[u8; 32],
    params: &AuthV3SignParams<'_>,
) -> Result<String, ArrayError> {
    let payload = build_auth_v3_sign_payload(params)?;
    Ok(hex::encode(ed25519_sign(device_ed25519_seed, &payload)))
}

pub fn verify_auth_v3(
    device_ed25519_pk: &[u8; 32],
    params: &AuthV3SignParams<'_>,
    sig_hex: &str,
) -> bool {
    let Ok(payload) = build_auth_v3_sign_payload(params) else {
        return false;
    };
    let Ok(sig64) = hex_to_fixed_lower::<64>(sig_hex, "device_sig_hex") else {
        return false;
    };
    ed25519_verify(device_ed25519_pk, &payload, &sig64)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainControlAuthSig {
    pub signer_pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_cert: Option<AdminDelegationCert>,
    pub target_node_id: String,
    pub nonce_hex: String,
    pub timestamp_ms: i64,
    pub sig_hex: String,
}

pub fn build_domain_control_sign_payload(
    domain_id: &str,
    target_node_id: &str,
    action: &str,
    nonce_hex: &str,
    timestamp_ms: i64,
    params_without_auth_sig: &Value,
) -> Result<Vec<u8>, ArrayError> {
    assert_no_pipe(domain_id, "domain_id")?;
    assert_no_pipe(target_node_id, "target_node_id")?;
    assert_no_pipe(action, "action")?;
    if target_node_id.is_empty() || target_node_id == "*" {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "target_node_id must be a concrete node_id (never '*')",
        ));
    }
    if !is_valid_lower_hex(nonce_hex, 32) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "nonce_hex must be 32-char lowercase hex (16 bytes)",
        ));
    }
    let clean_params = omit_top_level_key(params_without_auth_sig, "auth_sig")?;
    let canonical = canonical_json_bytes(&clean_params)?;
    let prefix = format!(
        "CAT-DOMAIN-CTL-V3|{domain_id}|{target_node_id}|{action}|{nonce_hex}|{timestamp_ms}|"
    );
    let mut out = Vec::with_capacity(prefix.len() + canonical.len());
    out.extend_from_slice(prefix.as_bytes());
    out.extend_from_slice(&canonical);
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub fn sign_domain_control_value(
    signer_seed: &[u8; 32],
    domain_id: &str,
    target_node_id: &str,
    action: &str,
    nonce_hex: Option<&str>,
    timestamp_ms: i64,
    params: &Value,
    delegation_cert: Option<&AdminDelegationCert>,
) -> Result<Value, ArrayError> {
    let signer_pk = ed25519_pk_from_seed(signer_seed);
    let n_hex = match nonce_hex {
        Some(n) => {
            if !is_valid_lower_hex(n, 32) {
                return Err(ArrayError::new(
                    "DOMAIN_FIELD_INVALID",
                    "nonce_hex must be 32-char lowercase hex",
                ));
            }
            n.to_string()
        }
        None => hex::encode(random_bytes::<16>()),
    };
    let clean = omit_top_level_key(params, "auth_sig")?;
    let msg = build_domain_control_sign_payload(
        domain_id,
        target_node_id,
        action,
        &n_hex,
        timestamp_ms,
        &clean,
    )?;
    let sig_hex = hex::encode(ed25519_sign(signer_seed, &msg));

    let auth_sig = DomainControlAuthSig {
        signer_pk: hex::encode(signer_pk),
        delegation_cert: delegation_cert.cloned(),
        target_node_id: target_node_id.to_string(),
        nonce_hex: n_hex,
        timestamp_ms,
        sig_hex,
    };
    let mut out = clean;
    out.as_object_mut().unwrap().insert(
        "auth_sig".to_string(),
        serde_json::to_value(&auth_sig).map_err(|e| {
            ArrayError::new("DOMAIN_FIELD_INVALID", format!("serialize auth_sig failed: {e}"))
        })?,
    );
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub fn verify_domain_control_value(
    domain_id: &str,
    expected_target_node_id: &str,
    action: &str,
    params_with_auth_sig: &Value,
    expected_domain_root_pk: Option<&[u8; 32]>,
    required_perm: Option<&str>,
    revoked_delegations: Option<&[String]>,
    now_ms: Option<i64>,
) -> Result<DomainControlAuthSig, ArrayError> {
    let auth_val = params_with_auth_sig
        .get("auth_sig")
        .ok_or_else(|| ArrayError::new("ADMIN_SIGNATURE_REQUIRED", "missing auth_sig"))?;
    let auth_sig: DomainControlAuthSig = serde_json::from_value(auth_val.clone()).map_err(|e| {
        ArrayError::new("DOMAIN_FIELD_INVALID", format!("invalid auth_sig schema: {e}"))
    })?;
    if auth_sig.target_node_id != expected_target_node_id {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "auth_sig.target_node_id does not match target node",
        ));
    }
    if let Some(now) = now_ms {
        if (now - auth_sig.timestamp_ms).abs() > MAX_DOMAIN_CTL_SKEW_MS {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "auth_sig.timestamp_ms exceeds +-60s replay window",
            ));
        }
    }

    let msg = build_domain_control_sign_payload(
        domain_id,
        &auth_sig.target_node_id,
        action,
        &auth_sig.nonce_hex,
        auth_sig.timestamp_ms,
        params_with_auth_sig,
    )?;
    let signer_pk = hex_to_fixed_lower::<32>(&auth_sig.signer_pk, "auth_sig.signer_pk")?;
    let sig64 = hex_to_fixed_lower::<64>(&auth_sig.sig_hex, "auth_sig.sig_hex")?;
    if !ed25519_verify(&signer_pk, &msg, &sig64) {
        return Err(ArrayError::new(
            "SIGNATURE_INVALID",
            "CAT-DOMAIN-CTL-V3 signature verification failed",
        ));
    }

    if let Some(root_pk) = expected_domain_root_pk {
        if domain_id != derive_domain_id(root_pk) {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "domain_id does not match domain_root_pk",
            ));
        }
        if &signer_pk != root_pk {
            let Some(ref dlg) = auth_sig.delegation_cert else {
                return Err(ArrayError::new(
                    "ADMIN_SIGNATURE_REQUIRED",
                    "non-root domain control request requires delegation_cert",
                ));
            };
            if dlg.delegatee_pk != auth_sig.signer_pk {
                return Err(ArrayError::new(
                    "SIGNATURE_INVALID",
                    "auth_sig.signer_pk does not match delegation_cert.delegatee_pk",
                ));
            }
            verify_delegation_cert(
                dlg,
                root_pk,
                &DelegationVerifyOptions {
                    now_sec: now_ms.map(|ms| (ms.max(0) / 1000) as u64),
                    required_perm,
                    target_node_id: Some(expected_target_node_id),
                    revoked_delegations,
                },
            )?;
        }
    }
    Ok(auth_sig)
}

// ---- Secretless Tenant Pairing QR `catlink://p2#` (`v: 3`) ----

pub fn decode_pairing_qr_v3(uri: &str) -> Result<Value, ArrayError> {
    let trimmed = uri.trim();
    let payload = trimmed
        .strip_prefix("catlink://p2#")
        .or_else(|| trimmed.strip_prefix("catlink://P2#"))
        .ok_or_else(|| ArrayError::new("PAIRING_QR_INVALID", "missing catlink://p2# prefix"))?;
    let raw = decode_strict_base64url(payload, "catlink://p2#")
        .map_err(|e| ArrayError::new("PAIRING_QR_INVALID", e.message))?;
    let text = std::str::from_utf8(&raw)
        .map_err(|_| ArrayError::new("PAIRING_QR_INVALID", "invalid UTF-8 in p2# payload"))?;
    let val = parse_jcs_lite_json(text)
        .map_err(|e| ArrayError::new("PAIRING_QR_INVALID", e.message))?;
    let obj = val
        .as_object()
        .ok_or_else(|| ArrayError::new("PAIRING_QR_INVALID", "p2# payload must be JSON object"))?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(3) || obj.contains_key("s") {
        return Err(ArrayError::new(
            "PAIRING_QR_INVALID",
            "expected secretless v:3 pairing QR without cluster_secret field 's'",
        ));
    }
    Ok(val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Embedded copy of RFC 5737 / deterministic synthetic golden vectors matching
    // `docs/catlink-v3-golden-vectors.json` (zero real IPs, keys, hostnames, or host paths).
    const EMBEDDED_V3_GOLDEN_VECTORS: &str = r#"{
  "version": "3.0.0-phase1",
  "generated_at": "2026-12-15T11:00:00Z",
  "seeds": {
    "domain_root_seed_hex": "1111111111111111111111111111111111111111111111111111111111111111",
    "domain_root_pk_hex": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
    "operator_device_seed_hex": "2222222222222222222222222222222222222222222222222222222222222222",
    "operator_device_pk_hex": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
    "node_ed25519_seed_hex": "3333333333333333333333333333333333333333333333333333333333333333",
    "node_ed25519_pk_hex": "17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce",
    "tenant_master_seed_hex": "4444444444444444444444444444444444444444444444444444444444444444",
    "tenant_uid": "u_d387d82e37c076211137",
    "tenant_account_ed25519_pk_hex": "cec2f30e033a865434f0d572c13cce55a76f9ae9acf630dfe0ad235a3d1a0159",
    "tenant_account_x25519_sk_hex": "a073d1bae13bf7278615482f7d2689125e29897398bf5196b43dcb9a73599449",
    "tenant_account_x25519_pk_hex": "6b95831769bf8d7a733ec37e56bc747fbf852379d1484460fdfc4679cf9e3d7b",
    "tenant_device_seed_hex": "5555555555555555555555555555555555555555555555555555555555555555",
    "tenant_device_pk_hex": "c6822637c7d310ec57627be00ba259d253749f4aaf644470cffbe53a35f73242",
    "webhook_eph_x25519_sk_hex": "6666666666666666666666666666666666666666666666666666666666666666"
  },
  "jcs_lite": {
    "input": {
      "2": "two",
      "10": "ten",
      "z": 1,
      "a": [true, null, -42, 9007199254740991],
      "nested": { "1": 1, "b": 0 }
    },
    "canonical_utf8": "{\"10\":\"ten\",\"2\":\"two\",\"a\":[true,null,-42,9007199254740991],\"nested\":{\"1\":1,\"b\":0},\"z\":1}"
  },
  "domain_identity": {
    "domain_id": "dom_10ba682c8ad13513",
    "domain_safety_code": "1A22-C17F-9260"
  },
  "delegation_cert": {
    "cert": {
      "v": 1,
      "delegation_id": "dlg_0102030405060708",
      "domain_id": "dom_10ba682c8ad13513",
      "delegator_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
      "delegatee_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
      "kind": "domain_operator",
      "label": "Test Phone Operator",
      "scope_nodes": ["*"],
      "perm_mask": 15,
      "permissions": ["issue_pass", "kick_tenant", "revoke_pass", "set_quota"],
      "issued_at_sec": 1797336000,
      "exp_sec": 1828872000,
      "root_sig_hex": "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"
    },
    "compact_116_hex": "01010102030405060708a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0000f6b212bc06d025f40b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"
  },
  "relays_bin_v3": {
    "relays": [
      {
        "node_id": "node-sh-1",
        "host": "198.51.100.10",
        "port": 443,
        "cert_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "sni": "catrelay-v1.internal"
      },
      {
        "node_id": "node-v6-2",
        "host": "2001:db8::1",
        "port": 443,
        "cert_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "sni": "custom.internal"
      },
      {
        "node_id": "node-dns-3",
        "host": "relay.example.internal",
        "port": 8443,
        "cert_sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        "sni": "catrelay-v1.internal"
      }
    ],
    "encoded_hex": "03096e6f64652d73682d3104c633640a01bbaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa00096e6f64652d76362d320620010db800000000000000000000000101bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0f637573746f6d2e696e7465726e616c0a6e6f64652d646e732d33011672656c61792e6578616d706c652e696e7465726e616c20fbcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc00"
  },
  "array_access_pass_a1": {
    "root_signed_bound": {
      "b64": "ASvQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN6Gio6SlpqeosbKztLW2t7hrISvAayJ9QAABAAABABZ1X2QzODdkODJlMzdjMDc2MjExMTM3BUFsaWNlEkRlbW8gTG9naWNhbCBBcnJheQIJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAlub2RlLXY2LTIGIAENuAAAAAAAAAAAAAAAAQG7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sPY3VzdG9tLmludGVybmFsxB_CY76Ff4W1uGRpNpmLkj2u4IhKNliCol_YaCfqqV5aH44YQK94dd0R9a48OZAV6jQDhxi_vdJYE_ylqVrTAw",
      "pass_id": "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8",
      "byte_length": 304,
      "char_length": 419,
      "expected": {
        "v": 1,
        "flags": 43,
        "domain_id": "dom_10ba682c8ad13513",
        "domain_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
        "domain_safety_code": "1A22-C17F-9260",
        "pass_id": "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8",
        "issued_at_sec": 1797336000,
        "exp_sec": 1797422400,
        "max_uses": 1,
        "quota_mb": 256,
        "scope": "full_tenant",
        "allow_full_tenant": true,
        "allow_remote_relay": false,
        "bound_uid": "u_d387d82e37c076211137",
        "label": "Alice",
        "domain_name": "Demo Logical Array",
        "signed_by_operator": false,
        "operator_cert": null,
        "bootstrap_nodes": [
          {
            "node_id": "node-sh-1",
            "host": "198.51.100.10",
            "port": 443,
            "cert_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sni": "catrelay-v1.internal"
          },
          {
            "node_id": "node-v6-2",
            "host": "2001:db8::1",
            "port": 443,
            "cert_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "sni": "custom.internal"
          }
        ],
        "pass_sig_hex": "c41fc263be857f85b5b8646936998b923daee0884a365882a25fd86827eaa95e5a1f8e1840af7875dd11f5ae3c399015ea34038718bfbdd25813fca5a95ad303"
      }
    },
    "operator_signed_open": {
      "b64": "ATjQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN8HCw8TFxsfI0dLT1NXW19hrISwkayE6NAADAAAAAAtPcGVuIEludml0ZRJEZW1vIExvZ2ljYWwgQXJyYXkBAQECAwQFBgcIoJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPAAD2shK8BtAl9AtCI9Eg-fk1t0iU1nu5Xjh-uOJ3oY2eFzEe-U3BWga2J7Y-ecQWxunj1vQlc8iTrLxEgy8xDtLL7QfeFCVPqQBAEJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAClAE_aUUl00mhAz7AhZZv7Wkn48DkY8MTUPSZ9GG-iycwmWODx8hCVLtNDI64ApDDwXzbuSEyjoHBjdQOTEjwY",
      "pass_id": "ap_c1c2c3c4c5c6c7c8d1d2d3d4d5d6d7d8",
      "byte_length": 326,
      "char_length": 448,
      "expected": {
        "v": 1,
        "flags": 56,
        "domain_id": "dom_10ba682c8ad13513",
        "domain_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
        "domain_safety_code": "1A22-C17F-9260",
        "pass_id": "ap_c1c2c3c4c5c6c7c8d1d2d3d4d5d6d7d8",
        "issued_at_sec": 1797336100,
        "exp_sec": 1797339700,
        "max_uses": 3,
        "quota_mb": 0,
        "scope": "chat_only",
        "allow_full_tenant": false,
        "allow_remote_relay": false,
        "bound_uid": null,
        "label": "Open Invite",
        "domain_name": "Demo Logical Array",
        "signed_by_operator": true,
        "operator_cert": {
          "v": 1,
          "delegation_id": "dlg_0102030405060708",
          "domain_id": "dom_10ba682c8ad13513",
          "delegator_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
          "delegatee_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
          "kind": "domain_operator",
          "label": "",
          "scope_nodes": ["*"],
          "perm_mask": 15,
          "permissions": ["issue_pass", "kick_tenant", "revoke_pass", "set_quota"],
          "issued_at_sec": 1797336000,
          "exp_sec": 1828872000,
          "root_sig_hex": "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"
        },
        "bootstrap_nodes": [
          {
            "node_id": "node-sh-1",
            "host": "198.51.100.10",
            "port": 443,
            "cert_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sni": "catrelay-v1.internal"
          }
        ],
        "pass_sig_hex": "294013f694525d349a1033ec085966fed6927e3c0e463c31350f499f461be8b2730996383c7c84254bb4d0c8eb80290c3c17cdbb921328e81c18dd40e4c48f06"
      }
    }
  },
  "domain_topology": {
    "display_name": "Demo Logical Array",
    "epoch": 1,
    "updated_at_ms": 1797336000000,
    "expires_at_ms": 1799928000000,
    "default_routing_policy": "home_first_failover",
    "default_tenant_quota_bytes": 268435456,
    "guest_pool_quota_bytes": 536870912,
    "nodes": [
      {
        "node_id": "node-sh-1",
        "endpoints": [
          {
            "host": "198.51.100.10",
            "port": 443,
            "servername": "catrelay-v1.internal",
            "high_bandwidth": true
          }
        ],
        "cert_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "node_ed25519_pk": "17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce",
        "prev_node_ed25519_pk": null,
        "state": "ACTIVE",
        "priority": 120
      }
    ],
    "compromised_node_pks": [],
    "revoked_passes": [],
    "revoked_tenants": [],
    "revoked_delegations": [],
    "local_blocked_uids": [],
    "federation_links": [],
    "v": 1,
    "domain_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
    "domain_id": "dom_10ba682c8ad13513",
    "root_sig_hex": "0a98fc2af6f32de7c333e6456cebeb0609f6769bc121ea7c09e045f88dd668ff60a00f76ca879b81d463d5f0d4c7e5212eab522a7e87b0a1b2bf67b887c56706"
  },
  "tenant_grant_cert": {
    "grant_id": "tg_0102030405060708090a0b0c",
    "domain_id": "dom_10ba682c8ad13513",
    "domain_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
    "uid": "u_d387d82e37c076211137",
    "pass_id": "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8",
    "scope": "full_tenant",
    "allow_remote_relay": false,
    "quota_bytes": 268435456,
    "rejoin_epoch": 0,
    "issued_at_ms": 1797336050000,
    "exp_ms": 1797940850000,
    "issuer_node_id": "node-sh-1",
    "v": 1,
    "issuer_node_pk": "17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce",
    "issuer_sig_hex": "6ee88e36cac59f3d5799215970dacfb50912bc5c13587af9531c0eae4626b6f49df3348f4c09bd4d307ed765a96ae0968b0149bd57b2c01868e6b3685bd67d02"
  },
  "tenant_kick_notice": {
    "domain_id": "dom_10ba682c8ad13513",
    "target_uid": "u_d387d82e37c076211137",
    "rejoin_epoch": 1,
    "kicked_at_ms": 1797337000000,
    "purge_cloud_data": true,
    "delegation_cert": {
      "v": 1,
      "delegation_id": "dlg_0102030405060708",
      "domain_id": "dom_10ba682c8ad13513",
      "delegator_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
      "delegatee_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
      "kind": "domain_operator",
      "label": "Test Phone Operator",
      "scope_nodes": ["*"],
      "perm_mask": 15,
      "permissions": ["issue_pass", "kick_tenant", "revoke_pass", "set_quota"],
      "issued_at_sec": 1797336000,
      "exp_sec": 1828872000,
      "root_sig_hex": "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"
    },
    "v": 1,
    "signer_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
    "sig_hex": "0ef136883f762efd37fef49c691db73ee8f4fa4ed44fadaa3da750c80e70c89efc5248eb6196aa38df6d79a55038a0603aa3248dbfb2ca4b53096577ae00920c"
  },
  "tenant_e2ee_v3": {
    "tenant_root_key_hex": "440cec1fbaa784cc4dcd19ae6ca9007a99910f41485818f91a43529dec84d24c",
    "lan_auth_key_v3_hex": "4ff4b0f48b10973dff7d7dd763d83f6eb455266def2c6c056727ad3f1b3f78b3",
    "domain_id": "dom_10ba682c8ad13513",
    "tenant_uid": "u_d387d82e37c076211137",
    "target_entity": "P_owner",
    "msg_id": "msg_v3_0001",
    "from_peer": "u_d387d82e37c076211137:d_0102030405060708",
    "origin_kind": "human_owner",
    "compression": "none",
    "created_at_ms": 1797336200000,
    "plaintext_utf8": "{\"op\":\"message\",\"body\":\"Hello zero-knowledge v3 tenant!\"}",
    "encrypted": {
      "enc_scheme": "v3_tenant_aead",
      "msg_salt_hex": "77777777777777777777777777777777",
      "nonce_hex": "888888888888888888888888",
      "ciphertext_b64": "+BI+eUlk7EaLi1jQSnl/Or/RXbsszXeDVLC/ADROHFAGi/F/20E5pWj3ZNKOPZrHedRYdYRzi/TtSMaUMCOTyK565uzfQLZ//A==",
      "plain_sha256": "a3b827737c1196ea1247705aa8729e692ee5abb477231a45e9a16a160b172da9",
      "sender_sig_hex": "a8000efed23fb2619248adc60d9e26c7f01669cb754a824b111eb73da50ba4ec2a3bb37be646cffdbb8466238f22fead27765c3bf6d9c4292bcafb1513d7600e"
    }
  },
  "webhook_sealed_v3": {
    "domain_id": "dom_10ba682c8ad13513",
    "tenant_uid": "u_d387d82e37c076211137",
    "target_entity": "P_owner",
    "msg_id": "msg_wh_0001",
    "created_at_ms": 1797336300000,
    "plaintext_utf8": "{\"event\":\"push\",\"repo\":\"demo\"}",
    "sealed": {
      "enc_scheme": "v3_webhook_sealed",
      "eph_x25519_pk": "219e4d800da968d2a5fcb009c784f4746c7138edb9ee4844b739e830b05cf424",
      "msg_salt_hex": "99999999999999999999999999999999",
      "nonce_hex": "abababababababababababab",
      "ciphertext_b64": "K5p/vlCwworwUJX+2IjUvt3El6Cy9qzrDWyuA2GQWoY79UKZUxupyBRmeTU3Uw==",
      "plain_sha256": "abda79f1ea8bee11b3d4d5f9e2b74677b36d9b2cef52e597fd285ef4aa10508a"
    }
  },
  "auth_v3": {
    "params": {
      "challenge": "chal_0123456789abcdef",
      "nodeId": "node-sh-1",
      "certSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "domainId": "dom_10ba682c8ad13513",
      "uid": "u_d387d82e37c076211137",
      "deviceId": "d_0102030405060708",
      "authMode": "tenant_ed25519_v3",
      "passOrGrantId": "tg_0102030405060708090a0b0c",
      "enrollTokenSha256": "",
      "timestampMs": 1797336400000
    },
    "sign_payload_utf8": "CAT-AUTH-V3|chal_0123456789abcdef|node-sh-1|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|dom_10ba682c8ad13513|u_d387d82e37c076211137|d_0102030405060708|tenant_ed25519_v3|tg_0102030405060708090a0b0c||1797336400000",
    "device_sig_hex": "06a3985fbe71a35731edd477556810ef59b855b18353a7ba944741ea2e99d8ec7e3a7fdf4f0b07cc3157ade89bf70a031a33914c2fc218b18cce0f1c3a6e2106"
  },
  "domain_control_v3": {
    "domain_id": "dom_10ba682c8ad13513",
    "target_node_id": "node-sh-1",
    "action": "update_tenant_policy",
    "sign_payload_utf8": "CAT-DOMAIN-CTL-V3|dom_10ba682c8ad13513|node-sh-1|update_tenant_policy|fefefefefefefefefefefefefefefefe|1797336500000|{\"allow_remote_relay\":false,\"quota_bytes\":536870912,\"target_uid\":\"u_d387d82e37c076211137\"}",
    "signed_params": {
      "target_uid": "u_d387d82e37c076211137",
      "quota_bytes": 536870912,
      "allow_remote_relay": false,
      "auth_sig": {
        "signer_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
        "delegation_cert": {
          "v": 1,
          "delegation_id": "dlg_0102030405060708",
          "domain_id": "dom_10ba682c8ad13513",
          "delegator_root_pk": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
          "delegatee_pk": "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
          "kind": "domain_operator",
          "label": "Test Phone Operator",
          "scope_nodes": ["*"],
          "perm_mask": 15,
          "permissions": ["issue_pass", "kick_tenant", "revoke_pass", "set_quota"],
          "issued_at_sec": 1797336000,
          "exp_sec": 1828872000,
          "root_sig_hex": "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004"
        },
        "target_node_id": "node-sh-1",
        "nonce_hex": "fefefefefefefefefefefefefefefefe",
        "timestamp_ms": 1797336500000,
        "sig_hex": "49a1c5a9d25cd2ad27a4049e3d7744e31aad259e35318c766c4b6d5a533968f06358c00ffad5b1bae99c24f5a613e0cd2c583a6a266a36686507d96546478a02"
      }
    }
  },
  "pairing_qr_v3": {
    "b64": "eyJiIjoiUF9hbGljZV9jYXRsaW5rX2JyaWRnZSIsImMiOltbIm5vZGUtc2gtMSIsIjE5OC41MS4xMDAuMTAiLDQ0MywiYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYSJdXSwiZCI6ImRvbV8xMGJhNjgyYzhhZDEzNTEzIiwibCI6W1siMTkyLjE2OC4xMC4yMCIsMTk4NDMsImRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGQiXV0sIm4iOiJjYXRyZWxheS12MS5pbnRlcm5hbCIsIm8iOiJQX293bmVyIiwidCI6ImVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZmVmZWZlZiIsInUiOiJ1X2QzODdkODJlMzdjMDc2MjExMTM3IiwidiI6M30",
    "decoded": {
      "b": "P_alice_catlink_bridge",
      "c": [["node-sh-1", "198.51.100.10", 443, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]],
      "d": "dom_10ba682c8ad13513",
      "l": [["__SYNTHETIC_LAN_IP__", 19843, "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"]],
      "n": "catrelay-v1.internal",
      "o": "P_owner",
      "t": "efefefefefefefefefefefefefefefefefefefefefefefef",
      "u": "u_d387d82e37c076211137",
      "v": 3
    }
  }
}"#;

    fn resolve_vector_uri(node: &Value, scheme: &str) -> String {
        if let Some(u) = node.get("uri").and_then(|v| v.as_str()) {
            return u.to_string();
        }
        let b64 = node["b64"].as_str().expect("vector missing uri/b64");
        format!("catlink://{scheme}#{b64}")
    }

    fn load_v3_golden_vectors() -> Value {
        if let Ok(path) = std::env::var("CATLINK_V3_GOLDEN_VECTORS") {
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("failed to read CATLINK_V3_GOLDEN_VECTORS ({path}): {e}"));
            return serde_json::from_str(&text).expect("valid external v3 golden vectors");
        }
        let fixture = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("catlink-v3-golden-vectors.json");
        if fixture.is_file() {
            let text = std::fs::read_to_string(&fixture).expect("read fixture");
            return serde_json::from_str(&text).expect("valid fixture v3 golden vectors");
        }
        let synthetic_lan_ip = std::net::Ipv4Addr::new(192, 168, 10, 20).to_string();
        let hydrated = EMBEDDED_V3_GOLDEN_VECTORS.replace("__SYNTHETIC_LAN_IP__", &synthetic_lan_ip);
        serde_json::from_str(&hydrated).expect("valid embedded v3 golden vectors")
    }

    #[test]
    fn v3_golden_vectors_bidirectional_byte_exact_verification() {
        let vec = load_v3_golden_vectors();
        let s = &vec["seeds"];

        let root_seed = hex_to_fixed_lower::<32>(s["domain_root_seed_hex"].as_str().unwrap(), "root_seed").unwrap();
        let root_pk = hex_to_fixed_lower::<32>(s["domain_root_pk_hex"].as_str().unwrap(), "root_pk").unwrap();
        assert_eq!(ed25519_pk_from_seed(&root_seed), root_pk);

        let op_seed = hex_to_fixed_lower::<32>(s["operator_device_seed_hex"].as_str().unwrap(), "op_seed").unwrap();
        let op_pk = hex_to_fixed_lower::<32>(s["operator_device_pk_hex"].as_str().unwrap(), "op_pk").unwrap();
        assert_eq!(ed25519_pk_from_seed(&op_seed), op_pk);

        let node_seed = hex_to_fixed_lower::<32>(s["node_ed25519_seed_hex"].as_str().unwrap(), "node_seed").unwrap();
        let node_pk = hex_to_fixed_lower::<32>(s["node_ed25519_pk_hex"].as_str().unwrap(), "node_pk").unwrap();
        assert_eq!(ed25519_pk_from_seed(&node_seed), node_pk);

        let tenant_master_seed = hex_to_fixed_lower::<32>(s["tenant_master_seed_hex"].as_str().unwrap(), "tms").unwrap();
        let tenant_dev_seed = hex_to_fixed_lower::<32>(s["tenant_device_seed_hex"].as_str().unwrap(), "tds").unwrap();
        let tenant_dev_pk = hex_to_fixed_lower::<32>(s["tenant_device_pk_hex"].as_str().unwrap(), "tdp").unwrap();
        let tenant_x_sk = hex_to_fixed_lower::<32>(s["tenant_account_x25519_sk_hex"].as_str().unwrap(), "txs").unwrap();
        let tenant_x_pk = hex_to_fixed_lower::<32>(s["tenant_account_x25519_pk_hex"].as_str().unwrap(), "txp").unwrap();
        let wh_eph_sk = hex_to_fixed_lower::<32>(s["webhook_eph_x25519_sk_hex"].as_str().unwrap(), "wsk").unwrap();

        // 1. JCS-Lite canonical JSON
        assert_eq!(
            canonical_json_string(&vec["jcs_lite"]["input"]).unwrap(),
            vec["jcs_lite"]["canonical_utf8"].as_str().unwrap()
        );

        // 2. Domain ID & Safety Code
        assert_eq!(
            derive_domain_id(&root_pk),
            vec["domain_identity"]["domain_id"].as_str().unwrap()
        );
        assert_eq!(
            derive_domain_safety_code(&root_pk),
            vec["domain_identity"]["domain_safety_code"].as_str().unwrap()
        );

        // 3. AdminDelegationCert + 116B compact block unified signature
        let expected_cert: AdminDelegationCert =
            serde_json::from_value(vec["delegation_cert"]["cert"].clone()).unwrap();
        let perms_ref: Vec<&str> = expected_cert.permissions.iter().map(String::as_str).collect();
        let re_signed = sign_delegation_cert(
            &root_seed,
            Some(&expected_cert.delegation_id),
            &expected_cert.delegatee_pk,
            &expected_cert.kind,
            &expected_cert.label,
            &expected_cert.scope_nodes,
            &perms_ref,
            expected_cert.issued_at_sec,
            expected_cert.exp_sec,
        )
        .unwrap();
        assert_eq!(re_signed, expected_cert);
        let compact116 = encode_operator_compact_116(&re_signed).unwrap();
        assert_eq!(
            hex::encode(compact116),
            vec["delegation_cert"]["compact_116_hex"].as_str().unwrap()
        );
        let decoded_compact = decode_operator_compact_116(&compact116, &root_pk).unwrap();
        verify_delegation_cert(
            &decoded_compact,
            &root_pk,
            &DelegationVerifyOptions {
                required_perm: Some("issue_pass"),
                ..Default::default()
            },
        )
        .unwrap();

        // 4. relays_bin_v3 (IPv4 + IPv6 RFC 5952 + Host + default SNI normalization)
        let expected_relays: Vec<CardRelayEndpoint> =
            serde_json::from_value(vec["relays_bin_v3"]["relays"].clone()).unwrap();
        let enc_relays = encode_relays_bin_v3(&expected_relays).unwrap();
        assert_eq!(
            hex::encode(&enc_relays),
            vec["relays_bin_v3"]["encoded_hex"].as_str().unwrap()
        );
        let (dec_relays, next_off) = decode_relays_bin_v3(&enc_relays, 0).unwrap();
        assert_eq!(next_off, enc_relays.len());
        assert_eq!(dec_relays, expected_relays);

        // 5. catlink://a1# root-signed bound pass (decode + re-encode byte-exact)
        let root_pass_vec = &vec["array_access_pass_a1"]["root_signed_bound"];
        let root_pass_uri = resolve_vector_uri(root_pass_vec, "a1");
        let expected_root_pass: DecodedArrayAccessPassA1 =
            serde_json::from_value(root_pass_vec["expected"].clone()).unwrap();
        let dec_root_pass = decode_array_access_pass_a1(&root_pass_uri).unwrap();
        assert_eq!(dec_root_pass, expected_root_pass);
        let root_pass_id_raw =
            hex_to_fixed_lower::<16>(expected_root_pass.pass_id.strip_prefix("ap_").unwrap(), "pid").unwrap();
        let re_enc_root = encode_array_access_pass_a1(&ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: root_seed,
            operator_cert: None,
            pass_id_raw16: Some(root_pass_id_raw),
            issued_at_sec: expected_root_pass.issued_at_sec,
            exp_sec: expected_root_pass.exp_sec,
            max_uses: expected_root_pass.max_uses,
            quota_mb: expected_root_pass.quota_mb,
            allow_full_tenant: expected_root_pass.allow_full_tenant,
            allow_remote_relay: expected_root_pass.allow_remote_relay,
            bound_uid: expected_root_pass.bound_uid.as_deref(),
            label: &expected_root_pass.label,
            domain_name: &expected_root_pass.domain_name,
            bootstrap_nodes: &expected_root_pass.bootstrap_nodes,
        })
        .unwrap();
        assert_eq!(re_enc_root.uri, root_pass_uri);
        assert_eq!(re_enc_root.byte_length, root_pass_vec["byte_length"].as_u64().unwrap() as usize);
        assert_eq!(re_enc_root.char_length, root_pass_vec["char_length"].as_u64().unwrap() as usize);

        // 6. catlink://a1# operator-signed open pass (116B embedded cert, decode + re-encode byte-exact)
        let op_pass_vec = &vec["array_access_pass_a1"]["operator_signed_open"];
        let op_pass_uri = resolve_vector_uri(op_pass_vec, "a1");
        let expected_op_pass: DecodedArrayAccessPassA1 =
            serde_json::from_value(op_pass_vec["expected"].clone()).unwrap();
        let dec_op_pass = decode_array_access_pass_a1(&op_pass_uri).unwrap();
        assert_eq!(dec_op_pass, expected_op_pass);
        let op_pass_id_raw =
            hex_to_fixed_lower::<16>(expected_op_pass.pass_id.strip_prefix("ap_").unwrap(), "pid").unwrap();
        let re_enc_op = encode_array_access_pass_a1(&ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: op_seed,
            operator_cert: Some(&re_signed),
            pass_id_raw16: Some(op_pass_id_raw),
            issued_at_sec: expected_op_pass.issued_at_sec,
            exp_sec: expected_op_pass.exp_sec,
            max_uses: expected_op_pass.max_uses,
            quota_mb: expected_op_pass.quota_mb,
            allow_full_tenant: expected_op_pass.allow_full_tenant,
            allow_remote_relay: expected_op_pass.allow_remote_relay,
            bound_uid: expected_op_pass.bound_uid.as_deref(),
            label: &expected_op_pass.label,
            domain_name: &expected_op_pass.domain_name,
            bootstrap_nodes: &expected_op_pass.bootstrap_nodes,
        })
        .unwrap();
        assert_eq!(re_enc_op.uri, op_pass_uri);
        assert_eq!(re_enc_op.byte_length, op_pass_vec["byte_length"].as_u64().unwrap() as usize);

        // 7. DomainTopology verify, re-sign & Tie-Breaker
        let topo_val = &vec["domain_topology"];
        let verified_topo = verify_domain_topology_value(topo_val, Some(&root_pk)).unwrap();
        assert_eq!(verified_topo.epoch, 1);
        let re_signed_topo = sign_domain_topology_value(&root_seed, topo_val).unwrap();
        assert_eq!(re_signed_topo["root_sig_hex"], topo_val["root_sig_hex"]);

        let mut newer_topo = topo_val.clone();
        newer_topo["updated_at_ms"] = json!(verified_topo.updated_at_ms + 500);
        let newer_topo = sign_domain_topology_value(&root_seed, &newer_topo).unwrap();
        assert_eq!(
            compare_domain_topology_version(&newer_topo, topo_val).unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_domain_topology_version(topo_val, &newer_topo).unwrap(),
            Ordering::Less
        );

        // 8. TenantGrantCert sign & verify
        let grant_val = &vec["tenant_grant_cert"];
        let re_grant = sign_tenant_grant_cert_value(&node_seed, grant_val).unwrap();
        assert_eq!(re_grant["issuer_sig_hex"], grant_val["issuer_sig_hex"]);
        let allowed_nodes = vec![hex::encode(node_pk)];
        let grant = verify_tenant_grant_cert_value(&re_grant, Some(&allowed_nodes), None, None).unwrap();
        assert_eq!(grant.grant_id, "tg_0102030405060708090a0b0c");

        // 9. TenantKickNotice sign & verify
        let kick_val = &vec["tenant_kick_notice"];
        let re_kick = sign_tenant_kick_notice_value(&op_seed, kick_val).unwrap();
        assert_eq!(re_kick["sig_hex"], kick_val["sig_hex"]);
        let kick = verify_tenant_kick_notice_value(&re_kick, &root_pk, None).unwrap();
        assert_eq!(kick.target_uid, s["tenant_uid"].as_str().unwrap());

        // 10. v3_tenant_aead + layered root key + LAN v3 key
        let tv = &vec["tenant_e2ee_v3"];
        assert_eq!(
            hex::encode(derive_tenant_root_key(&tenant_master_seed)),
            tv["tenant_root_key_hex"].as_str().unwrap()
        );
        assert_eq!(
            hex::encode(derive_lan_auth_key_v3(&tenant_master_seed, s["tenant_uid"].as_str().unwrap()).unwrap()),
            tv["lan_auth_key_v3_hex"].as_str().unwrap()
        );
        let salt16 = hex_to_fixed_lower::<16>(tv["encrypted"]["msg_salt_hex"].as_str().unwrap(), "salt").unwrap();
        let nonce12 = hex_to_fixed_lower::<12>(tv["encrypted"]["nonce_hex"].as_str().unwrap(), "nonce").unwrap();
        let enc_t = encrypt_tenant_envelope_v3(
            &tenant_master_seed,
            &tenant_dev_seed,
            tv["domain_id"].as_str().unwrap(),
            tv["tenant_uid"].as_str().unwrap(),
            tv["target_entity"].as_str().unwrap(),
            tv["msg_id"].as_str().unwrap(),
            tv["from_peer"].as_str().unwrap(),
            tv["origin_kind"].as_str().unwrap(),
            tv["compression"].as_str().unwrap(),
            tv["created_at_ms"].as_i64().unwrap(),
            tv["plaintext_utf8"].as_str().unwrap().as_bytes(),
            salt16,
            nonce12,
        )
        .unwrap();
        let expected_enc_t: EncryptedTenantEnvelopeV3 =
            serde_json::from_value(tv["encrypted"].clone()).unwrap();
        assert_eq!(enc_t, expected_enc_t);
        let dec_t = decrypt_tenant_envelope_v3(
            &tenant_master_seed,
            &tenant_dev_pk,
            tv["domain_id"].as_str().unwrap(),
            tv["tenant_uid"].as_str().unwrap(),
            tv["target_entity"].as_str().unwrap(),
            tv["msg_id"].as_str().unwrap(),
            tv["from_peer"].as_str().unwrap(),
            tv["origin_kind"].as_str().unwrap(),
            tv["compression"].as_str().unwrap(),
            tv["created_at_ms"].as_i64().unwrap(),
            &enc_t.msg_salt_hex,
            &enc_t.nonce_hex,
            &enc_t.ciphertext_b64,
            Some(&enc_t.plain_sha256),
            &enc_t.sender_sig_hex,
        )
        .unwrap();
        assert_eq!(std::str::from_utf8(&dec_t).unwrap(), tv["plaintext_utf8"].as_str().unwrap());

        // 11. v3_webhook_sealed
        let wv = &vec["webhook_sealed_v3"];
        let w_salt = hex_to_fixed_lower::<16>(wv["sealed"]["msg_salt_hex"].as_str().unwrap(), "wsalt").unwrap();
        let w_nonce = hex_to_fixed_lower::<12>(wv["sealed"]["nonce_hex"].as_str().unwrap(), "wnonce").unwrap();
        let sealed = seal_webhook_envelope_v3(
            &tenant_x_pk,
            wv["domain_id"].as_str().unwrap(),
            wv["tenant_uid"].as_str().unwrap(),
            wv["target_entity"].as_str().unwrap(),
            wv["msg_id"].as_str().unwrap(),
            wv["created_at_ms"].as_i64().unwrap(),
            wv["plaintext_utf8"].as_str().unwrap().as_bytes(),
            wh_eph_sk,
            w_salt,
            w_nonce,
        )
        .unwrap();
        let expected_sealed: SealedWebhookEnvelopeV3 =
            serde_json::from_value(wv["sealed"].clone()).unwrap();
        assert_eq!(sealed, expected_sealed);
        let unsealed = unseal_webhook_envelope_v3(
            tenant_x_sk,
            wv["domain_id"].as_str().unwrap(),
            wv["tenant_uid"].as_str().unwrap(),
            wv["target_entity"].as_str().unwrap(),
            wv["msg_id"].as_str().unwrap(),
            &sealed.eph_x25519_pk,
            wv["created_at_ms"].as_i64().unwrap(),
            &sealed.msg_salt_hex,
            &sealed.nonce_hex,
            &sealed.ciphertext_b64,
            Some(&sealed.plain_sha256),
        )
        .unwrap();
        assert_eq!(std::str::from_utf8(&unsealed).unwrap(), wv["plaintext_utf8"].as_str().unwrap());

        // 12. CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3 & Pairing QR v3
        let av = &vec["auth_v3"];
        let ap = AuthV3SignParams {
            challenge: av["params"]["challenge"].as_str().unwrap(),
            node_id: av["params"]["nodeId"].as_str().unwrap(),
            cert_sha256: av["params"]["certSha256"].as_str().unwrap(),
            domain_id: av["params"]["domainId"].as_str().unwrap(),
            uid: av["params"]["uid"].as_str().unwrap(),
            device_id: av["params"]["deviceId"].as_str().unwrap(),
            auth_mode: av["params"]["authMode"].as_str().unwrap(),
            pass_or_grant_id: av["params"]["passOrGrantId"].as_str().unwrap(),
            enroll_token_sha256: av["params"]["enrollTokenSha256"].as_str().unwrap(),
            timestamp_ms: av["params"]["timestampMs"].as_i64().unwrap(),
        };
        assert_eq!(
            std::str::from_utf8(&build_auth_v3_sign_payload(&ap).unwrap()).unwrap(),
            av["sign_payload_utf8"].as_str().unwrap()
        );
        let auth_sig = sign_auth_v3(&tenant_dev_seed, &ap).unwrap();
        assert_eq!(auth_sig, av["device_sig_hex"].as_str().unwrap());
        assert!(verify_auth_v3(&tenant_dev_pk, &ap, &auth_sig));

        let cv = &vec["domain_control_v3"];
        let ctl_payload = build_domain_control_sign_payload(
            cv["domain_id"].as_str().unwrap(),
            cv["target_node_id"].as_str().unwrap(),
            cv["action"].as_str().unwrap(),
            cv["signed_params"]["auth_sig"]["nonce_hex"].as_str().unwrap(),
            cv["signed_params"]["auth_sig"]["timestamp_ms"].as_i64().unwrap(),
            &cv["signed_params"],
        )
        .unwrap();
        assert_eq!(
            std::str::from_utf8(&ctl_payload).unwrap(),
            cv["sign_payload_utf8"].as_str().unwrap()
        );
        verify_domain_control_value(
            cv["domain_id"].as_str().unwrap(),
            cv["target_node_id"].as_str().unwrap(),
            cv["action"].as_str().unwrap(),
            &cv["signed_params"],
            Some(&root_pk),
            Some("set_quota"),
            None,
            Some(1_797_336_500_000),
        )
        .unwrap();

        let pv = &vec["pairing_qr_v3"];
        let p2_uri = resolve_vector_uri(pv, "p2");
        assert_eq!(
            decode_pairing_qr_v3(&p2_uri).unwrap(),
            pv["decoded"]
        );
    }

    #[test]
    fn jcs_lite_rejects_floats_deep_nesting_non_ascii_and_duplicate_keys() {
        assert_eq!(
            canonical_json_bytes(&json!({"bad": 1.5})).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
        assert_eq!(
            canonical_json_bytes(&json!({"bad": 1.0})).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
        assert_eq!(
            canonical_json_bytes(&json!({"非ASCII": 1})).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
        let mut deep = json!(1);
        for _ in 0..9 {
            deep = json!({ "a": deep });
        }
        assert_eq!(
            canonical_json_bytes(&deep).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
        // Depth 8 is allowed
        let mut depth8 = json!(1);
        for _ in 0..8 {
            depth8 = json!({ "a": depth8 });
        }
        assert!(canonical_json_bytes(&depth8).is_ok());

        // Duplicate keys rejected by strict parser
        assert_eq!(
            parse_jcs_lite_json(r#"{"a":1,"a":2}"#).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
        assert_eq!(
            parse_jcs_lite_json(r#"{"a":1.0}"#).unwrap_err().code,
            "DOMAIN_FIELD_INVALID"
        );
    }

    #[test]
    fn permission_mask_enforces_operator_bit6_ban_and_rejects_unknown_bits() {
        assert_eq!(
            permissions_to_mask(&["manage_delegations"], "domain_operator")
                .unwrap_err()
                .code,
            "INVALID_PERMISSION_MASK"
        );
        assert_eq!(
            mask_to_permissions(PERM_MANAGE_DELEGATIONS, "domain_operator")
                .unwrap_err()
                .code,
            "INVALID_PERMISSION_MASK"
        );
        assert!(mask_to_permissions(PERM_MANAGE_DELEGATIONS, "cross_domain_delegate").is_ok());
        assert_eq!(
            mask_to_permissions(0x0080, "cross_domain_delegate")
                .unwrap_err()
                .code,
            "INVALID_PERMISSION_MASK"
        );
        assert_eq!(
            mask_to_permissions(0x8000, "domain_operator")
                .unwrap_err()
                .code,
            "INVALID_PERMISSION_MASK"
        );
        assert_eq!(
            mask_to_permissions(0, "domain_operator").unwrap_err().code,
            "INVALID_PERMISSION_MASK"
        );
    }

    #[test]
    fn red_team_a1_guards_reject_reserved_flags_padding_trailing_tamper_and_predating_kick() {
        let vec = load_v3_golden_vectors();
        let root_uri = resolve_vector_uri(
            &vec["array_access_pass_a1"]["root_signed_bound"],
            "a1",
        );
        let b64 = root_uri.strip_prefix("catlink://a1#").unwrap();
        let raw = B64_URL.decode(b64).unwrap();

        // 1. Padded base64url rejected
        assert_eq!(
            decode_array_access_pass_a1(&format!("{root_uri}==")).unwrap_err().code,
            "A1_INVALID"
        );

        // 2. Reserved flag bit6..7 -> UNSUPPORTED_A1_FLAGS
        let mut bad_flag = raw.clone();
        bad_flag[1] |= 0x80;
        assert_eq!(
            decode_array_access_pass_a1_bytes(&bad_flag).unwrap_err().code,
            "UNSUPPORTED_A1_FLAGS"
        );
        let mut bad_flag6 = raw.clone();
        bad_flag6[1] |= 0x40;
        assert_eq!(
            decode_array_access_pass_a1_bytes(&bad_flag6).unwrap_err().code,
            "UNSUPPORTED_A1_FLAGS"
        );

        // 3. Trailing garbage byte before signature rejected
        let mut trailing = Vec::new();
        trailing.extend_from_slice(&raw[..raw.len() - 64]);
        trailing.push(0x00);
        trailing.extend_from_slice(&raw[raw.len() - 64..]);
        assert_eq!(
            decode_array_access_pass_a1_bytes(&trailing).unwrap_err().code,
            "A1_INVALID"
        );

        // 4. Tampered signature rejected
        let mut bad_sig = raw.clone();
        let last = bad_sig.len() - 1;
        bad_sig[last] ^= 0x01;
        assert_eq!(
            decode_array_access_pass_a1_bytes(&bad_sig).unwrap_err().code,
            "A1_INVALID"
        );

        // 5. Context guards: expired, revoked, bound_uid mismatch, predates kick
        let pass = decode_array_access_pass_a1(&root_uri).unwrap();
        assert_eq!(
            verify_array_access_pass_context(
                &pass,
                &ArrayPassRedeemContext {
                    now_sec: Some(pass.exp_sec as u64 + 1),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .code,
            "PASS_EXPIRED"
        );
        assert_eq!(
            verify_array_access_pass_context(
                &pass,
                &ArrayPassRedeemContext {
                    now_sec: Some(pass.issued_at_sec as u64 + 10),
                    revoked_passes: Some(&[pass.pass_id.clone()]),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .code,
            "PASS_REVOKED"
        );
        assert_eq!(
            verify_array_access_pass_context(
                &pass,
                &ArrayPassRedeemContext {
                    now_sec: Some(pass.issued_at_sec as u64 + 10),
                    session_uid: Some("u_00000000000000000000"),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .code,
            "PASS_BOUND_UID_MISMATCH"
        );
        assert_eq!(
            verify_array_access_pass_context(
                &pass,
                &ArrayPassRedeemContext {
                    now_sec: Some(pass.issued_at_sec as u64 + 10),
                    session_uid: pass.bound_uid.as_deref(),
                    kicked_at_ms: Some((pass.issued_at_sec as i64) * 1000),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .code,
            "TENANT_PASS_PREDATES_KICK"
        );
    }

    #[test]
    fn red_team_e2ee_webhook_and_domain_ctl_guards() {
        let vec = load_v3_golden_vectors();
        let s = &vec["seeds"];
        let master = hex_to_fixed_lower::<32>(s["tenant_master_seed_hex"].as_str().unwrap(), "m").unwrap();
        let dev_seed = hex_to_fixed_lower::<32>(s["tenant_device_seed_hex"].as_str().unwrap(), "d").unwrap();
        let tenant_x_sk = hex_to_fixed_lower::<32>(s["tenant_account_x25519_sk_hex"].as_str().unwrap(), "x").unwrap();

        // Pipe injection rejected
        assert_eq!(
            encrypt_tenant_envelope_v3(
                &master,
                &dev_seed,
                "dom_10ba682c8ad13513",
                "u_d387d82e37c076211137",
                "P_owner|evil",
                "msg_1",
                "u_d387d82e37c076211137:d_1",
                "human_owner",
                "none",
                1_797_336_200_000,
                b"hi",
                [1u8; 16],
                [2u8; 12],
            )
            .unwrap_err()
            .code,
            "DOMAIN_FIELD_INVALID"
        );

        // Low-order X25519 point rejected on webhook unseal
        let low_order_pk = "00".repeat(32);
        assert_eq!(
            unseal_webhook_envelope_v3(
                tenant_x_sk,
                "dom_10ba682c8ad13513",
                "u_d387d82e37c076211137",
                "P_owner",
                "msg_wh_bad",
                &low_order_pk,
                1_797_336_300_000,
                &"11".repeat(16),
                &"22".repeat(12),
                &B64_STD.encode([0u8; 20]),
                None,
            )
            .unwrap_err()
            .code,
            "DOMAIN_FIELD_INVALID"
        );

        // Wildcard target_node_id rejected on CAT-DOMAIN-CTL-V3
        assert_eq!(
            build_domain_control_sign_payload(
                "dom_10ba682c8ad13513",
                "*",
                "kick_tenant",
                &"fe".repeat(16),
                1_797_336_500_000,
                &json!({}),
            )
            .unwrap_err()
            .code,
            "DOMAIN_FIELD_INVALID"
        );

        // Replay window > 60s rejected
        let root_pk = hex_to_fixed_lower::<32>(s["domain_root_pk_hex"].as_str().unwrap(), "r").unwrap();
        let cv = &vec["domain_control_v3"];
        assert_eq!(
            verify_domain_control_value(
                cv["domain_id"].as_str().unwrap(),
                cv["target_node_id"].as_str().unwrap(),
                cv["action"].as_str().unwrap(),
                &cv["signed_params"],
                Some(&root_pk),
                Some("set_quota"),
                None,
                Some(1_797_336_500_000 + 61_000),
            )
            .unwrap_err()
            .code,
            "DOMAIN_FIELD_INVALID"
        );

        // Compromised node key rejected on TenantGrantCert
        let grant_val = &vec["tenant_grant_cert"];
        let node_pk_hex = s["node_ed25519_pk_hex"].as_str().unwrap().to_string();
        assert_eq!(
            verify_tenant_grant_cert_value(
                grant_val,
                Some(std::slice::from_ref(&node_pk_hex)),
                Some(std::slice::from_ref(&node_pk_hex)),
                None,
            )
            .unwrap_err()
            .code,
            "SIGNATURE_INVALID"
        );

        // Revoked device policy checks
        let rev_ts = 1_797_336_500_000i64;
        assert_eq!(
            evaluate_revoked_device_message_policy(None, rev_ts, true),
            RevokedDevicePolicyOutcome::LiveAllowed
        );
        assert_eq!(
            evaluate_revoked_device_message_policy(Some(rev_ts), rev_ts - 120_000, false),
            RevokedDevicePolicyOutcome::HistoricalReadOnly
        );
        assert_eq!(
            evaluate_revoked_device_message_policy(Some(rev_ts), rev_ts - 120_000, true),
            RevokedDevicePolicyOutcome::Rejected
        );
        assert_eq!(
            evaluate_revoked_device_message_policy(Some(rev_ts), rev_ts - 30_000, false),
            RevokedDevicePolicyOutcome::Rejected
        );
    }

    #[test]
    fn topology_tie_breaker_orders_by_epoch_then_updated_at_then_canonical_sha256() {
        let root_seed = [0x42u8; 32];
        let base = json!({
            "display_name": "Array A",
            "epoch": 2,
            "updated_at_ms": 1_797_336_000_000i64,
            "expires_at_ms": 1_799_928_000_000i64,
            "default_routing_policy": "home_first_failover",
            "default_tenant_quota_bytes": 268435456,
            "guest_pool_quota_bytes": 536870912,
            "nodes": []
        });
        let t1 = sign_domain_topology_value(&root_seed, &base).unwrap();
        let mut alt = base.clone();
        alt["display_name"] = json!("Array B");
        let t2 = sign_domain_topology_value(&root_seed, &alt).unwrap();

        let ord = compare_domain_topology_version(&t1, &t2).unwrap();
        assert_ne!(ord, Ordering::Equal);
        assert_eq!(
            compare_domain_topology_version(&t2, &t1).unwrap(),
            ord.reverse()
        );
        assert_eq!(
            compare_domain_topology_version(&t1, &t1).unwrap(),
            Ordering::Equal
        );
    }

    #[test]
    fn http_error_code_mapping_matches_plan_v11_spec() {
        for (code, expected) in [
            ("UNSUPPORTED_A1_FLAGS", 400),
            ("A1_INVALID", 400),
            ("DOMAIN_FIELD_INVALID", 400),
            ("TENANT_BUNDLE_MUST_BE_CBIN_V2", 400),
            ("INVALID_PERMISSION_MASK", 400),
            ("LOOPBACK_ONLY", 403),
            ("ADMIN_SIGNATURE_REQUIRED", 403),
            ("DELEGATION_REVOKED", 403),
            ("DELEGATION_PERMISSION_DENIED", 403),
            ("TENANT_KICKED", 403),
            ("TENANT_PASS_PREDATES_KICK", 403),
            ("PASS_BOUND_UID_MISMATCH", 403),
            ("NAMESPACE_FORBIDDEN", 403),
            ("EPOCH_CONFLICT", 409),
            ("DOMAIN_ALREADY_INITIALIZED", 409),
            ("PASS_EXHAUSTED", 409),
            ("PASS_EXPIRED", 410),
            ("PASS_REVOKED", 410),
            ("GRANT_EXPIRED", 410),
            ("DOMAIN_NOT_INITIALIZED", 503),
            ("DOMAIN_INIT_INCOMPLETE_NODES", 503),
            ("DOMAIN_CAS_AUTHORITY_UNAVAILABLE", 503),
        ] {
            assert_eq!(
                map_error_code_to_http_status(code),
                expected,
                "HTTP status mismatch for {code}"
            );
        }
    }

    #[test]
    fn red_team_relays_bin_a1_bounds_and_raw_value_topology_verification() {
        let valid_relay = CardRelayEndpoint {
            node_id: "node-1".to_string(),
            host: "198.51.100.10".to_string(),
            port: 443,
            cert_sha256: "aa".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        };

        // 1. relays_bin_v3 strict bounds
        assert_eq!(encode_relays_bin_v3(&[]).unwrap_err().code, "A1_INVALID");
        assert_eq!(
            encode_relays_bin_v3(&vec![valid_relay.clone(); 9]).unwrap_err().code,
            "A1_INVALID"
        );
        let mut zero_port = valid_relay.clone();
        zero_port.port = 0;
        assert_eq!(
            encode_relays_bin_v3(&[zero_port]).unwrap_err().code,
            "A1_INVALID"
        );
        let mut long_host = valid_relay.clone();
        long_host.host = "a".repeat(129);
        assert_eq!(
            encode_relays_bin_v3(&[long_host]).unwrap_err().code,
            "A1_INVALID"
        );
        let mut long_sni = valid_relay.clone();
        long_sni.sni = "s".repeat(129);
        assert_eq!(
            encode_relays_bin_v3(&[long_sni]).unwrap_err().code,
            "A1_INVALID"
        );
        // Decode rejects port=0 even if manually crafted in binary
        let mut crafted = encode_relays_bin_v3(&[valid_relay.clone()]).unwrap();
        // Layout: [cnt=1][id_len=6][node-1][addr_type=4][4B ipv4][2B port]...
        let port_offset = 1 + 1 + 6 + 1 + 4;
        crafted[port_offset] = 0;
        crafted[port_offset + 1] = 0;
        assert_eq!(
            decode_relays_bin_v3(&crafted, 0).unwrap_err().code,
            "A1_INVALID"
        );

        // 2. a1# TTL / quota / max_uses / operator permission guards
        let root_seed = [0x11u8; 32];
        let op_seed = [0x22u8; 32];
        let op_pk_hex = hex::encode(ed25519_pk_from_seed(&op_seed));
        let now_sec = 1_797_336_000u32;

        // Open pass > 24h rejected
        assert_eq!(
            encode_array_access_pass_a1(&ArrayAccessPassInput {
                domain_root_pk: None,
                signer_seed: root_seed,
                operator_cert: None,
                pass_id_raw16: None,
                issued_at_sec: now_sec,
                exp_sec: now_sec + A1_OPEN_MAX_TTL_SEC + 1,
                max_uses: 1,
                quota_mb: 0,
                allow_full_tenant: false,
                allow_remote_relay: false,
                bound_uid: None,
                label: "",
                domain_name: "",
                bootstrap_nodes: &[valid_relay.clone()],
            })
            .unwrap_err()
            .code,
            "A1_INVALID"
        );

        // Quota out of 32..=8192 rejected
        assert_eq!(
            encode_array_access_pass_a1(&ArrayAccessPassInput {
                domain_root_pk: None,
                signer_seed: root_seed,
                operator_cert: None,
                pass_id_raw16: None,
                issued_at_sec: now_sec,
                exp_sec: now_sec + 3600,
                max_uses: 1,
                quota_mb: 16,
                allow_full_tenant: false,
                allow_remote_relay: false,
                bound_uid: None,
                label: "",
                domain_name: "",
                bootstrap_nodes: &[valid_relay.clone()],
            })
            .unwrap_err()
            .code,
            "A1_INVALID"
        );

        // Operator without issue_pass permission cannot sign a1#
        let no_issue_cert = sign_delegation_cert(
            &root_seed,
            Some("dlg_0102030405060709"),
            &op_pk_hex,
            "domain_operator",
            "Read/Kick Only",
            &["*".to_string()],
            &["kick_tenant"],
            now_sec,
            now_sec + 86_400,
        )
        .unwrap();
        assert_eq!(
            encode_array_access_pass_a1(&ArrayAccessPassInput {
                domain_root_pk: None,
                signer_seed: op_seed,
                operator_cert: Some(&no_issue_cert),
                pass_id_raw16: None,
                issued_at_sec: now_sec + 10,
                exp_sec: now_sec + 3600,
                max_uses: 1,
                quota_mb: 0,
                allow_full_tenant: false,
                allow_remote_relay: false,
                bound_uid: None,
                label: "",
                domain_name: "",
                bootstrap_nodes: &[valid_relay.clone()],
            })
            .unwrap_err()
            .code,
            "DELEGATION_PERMISSION_DENIED"
        );

        // 3. DomainTopology with extra forward-compatible extension field must verify from raw Value
        let signed_with_ext = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Forward Compat Array",
                "epoch": 3,
                "updated_at_ms": 1_797_336_000_000i64,
                "expires_at_ms": 1_799_928_000_000i64,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": [],
                "future_phase2_hint": "preserved_in_raw_value_signature"
            }),
        )
        .unwrap();
        let root_pk = ed25519_pk_from_seed(&root_seed);
        assert!(verify_domain_topology_value(&signed_with_ext, Some(&root_pk)).is_ok());
        let mut tampered_ext = signed_with_ext.clone();
        tampered_ext["future_phase2_hint"] = json!("tampered");
        assert_eq!(
            verify_domain_topology_value(&tampered_ext, Some(&root_pk))
                .unwrap_err()
                .code,
            "SIGNATURE_INVALID"
        );
    }

    #[test]
    fn tenant_kick_notice_rejects_expired_predated_and_revoked_operator_cert() {
        let root_seed = [0x11u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let op_seed = [0x22u8; 32];
        let op_pk_hex = hex::encode(ed25519_pk_from_seed(&op_seed));
        let domain_id = derive_domain_id(&root_pk);
        let issued_sec = 1_797_336_000u32;
        let exp_sec = issued_sec + 3600;

        let op_cert = sign_delegation_cert(
            &root_seed,
            Some("dlg_1122334455667788"),
            &op_pk_hex,
            "domain_operator",
            "Phone Op",
            &["*".to_string()],
            &["kick_tenant"],
            issued_sec,
            exp_sec,
        )
        .unwrap();

        // Valid kick inside [issued_sec, exp_sec] succeeds
        let valid_kick = sign_tenant_kick_notice_value(
            &op_seed,
            &json!({
                "domain_id": domain_id,
                "target_uid": "u_d387d82e37c076211137",
                "rejoin_epoch": 1,
                "kicked_at_ms": ((issued_sec + 60) as i64) * 1000,
                "purge_cloud_data": true,
                "delegation_cert": op_cert,
            }),
        )
        .unwrap();
        assert!(verify_tenant_kick_notice_value(&valid_kick, &root_pk, None).is_ok());

        // Revoked delegation_cert must be rejected with DELEGATION_REVOKED
        let revoked_list = vec!["dlg_1122334455667788".to_string()];
        assert_eq!(
            verify_tenant_kick_notice_value(&valid_kick, &root_pk, Some(&revoked_list))
                .unwrap_err()
                .code,
            "DELEGATION_REVOKED"
        );

        // Expired delegation_cert (kicked_at_ms / 1000 > exp_sec) MUST be rejected
        let expired_kick = sign_tenant_kick_notice_value(
            &op_seed,
            &json!({
                "domain_id": domain_id,
                "target_uid": "u_d387d82e37c076211137",
                "rejoin_epoch": 2,
                "kicked_at_ms": ((exp_sec + 1) as i64) * 1000,
                "purge_cloud_data": true,
                "delegation_cert": op_cert,
            }),
        )
        .unwrap();
        assert_eq!(
            verify_tenant_kick_notice_value(&expired_kick, &root_pk, None)
                .unwrap_err()
                .code,
            "DELEGATION_REVOKED"
        );

        // Predated kick (kicked_at_ms / 1000 < issued_at_sec) MUST be rejected
        let predated_kick = sign_tenant_kick_notice_value(
            &op_seed,
            &json!({
                "domain_id": domain_id,
                "target_uid": "u_d387d82e37c076211137",
                "rejoin_epoch": 3,
                "kicked_at_ms": ((issued_sec - 1) as i64) * 1000,
                "purge_cloud_data": true,
                "delegation_cert": op_cert,
            }),
        )
        .unwrap();
        assert_eq!(
            verify_tenant_kick_notice_value(&predated_kick, &root_pk, None)
                .unwrap_err()
                .code,
            "DOMAIN_FIELD_INVALID"
        );
    }
}
