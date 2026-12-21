#![allow(dead_code)]

use rusqlite::{params, Connection, OptionalExtension};
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::array_pass::{
    compare_domain_topology_version, decode_array_access_pass_a1, hex_to_fixed_lower,
    mask_to_permissions, parse_jcs_lite_json, verify_array_access_pass_context,
    verify_delegation_cert, verify_domain_topology_value, verify_tenant_grant_cert_value,
    verify_tenant_kick_notice_value, AdminDelegationCert, ArrayError, ArrayPassRedeemContext,
    DecodedArrayAccessPassA1, DelegationVerifyOptions, DomainTopology, TenantGrantCert,
    TenantKickNotice, DEFAULT_TENANT_QUOTA_MB, PERM_MANAGE_DELEGATIONS, PERM_UNKNOWN_MASK,
};
use super::crypto::{protect_secret_bytes, unprotect_secret_bytes, CardRelayEndpoint};
use super::store::StoredRelay;
pub use super::wire::{
    FRAME_DOMAIN_CONTROL, FRAME_DOMAIN_EVENT, FRAME_DOMAIN_RESULT, FRAME_DOMAIN_TOPOLOGY_UPDATE,
};
use super::wire::encode_json_frame;

// ---- Desktop Wire Frames 0x60..0x63 (Plan_v11 §3.3) ----

// Tenant read / self-management actions
pub const ACTION_GET_ARRAY_STATUS: &str = "get_array_status";
pub const ACTION_REFRESH_TENANT_GRANT: &str = "refresh_tenant_grant";
pub const ACTION_LEAVE_TENANT: &str = "leave_tenant";
pub const ACTION_REGISTER_TENANT_WEBHOOK: &str = "register_tenant_webhook";

// Admin read-only actions
pub const ACTION_GET_DOMAIN_OVERVIEW: &str = "get_domain_overview";
pub const ACTION_LIST_PASSES: &str = "list_passes";
pub const ACTION_LIST_TENANTS: &str = "list_tenants";
pub const ACTION_LIST_DELEGATIONS: &str = "list_delegations";

// Admin write actions (mandatory CAT-DOMAIN-CTL-V3 auth_sig)
pub const ACTION_INIT_DOMAIN: &str = "init_domain";
pub const ACTION_PUSH_DOMAIN_TOPOLOGY: &str = "push_domain_topology";
pub const ACTION_REGISTER_ACCESS_PASS: &str = "register_access_pass";
pub const ACTION_REVOKE_ACCESS_PASS: &str = "revoke_access_pass";
pub const ACTION_UPDATE_TENANT_POLICY: &str = "update_tenant_policy";
pub const ACTION_KICK_TENANT: &str = "kick_tenant";
pub const ACTION_REVOKE_DELEGATION: &str = "revoke_delegation";

// 0x63 DOMAIN_EVENT types
pub const DOMAIN_EVENT_TENANT_GRANT_UPDATED: &str = "tenant_grant_updated";
pub const DOMAIN_EVENT_TENANT_KICKED: &str = "tenant_kicked";
pub const DOMAIN_EVENT_DELEGATION_REVOKED: &str = "delegation_revoked";

pub fn is_valid_domain_action(action: &str) -> bool {
    matches!(
        action,
        ACTION_GET_ARRAY_STATUS
            | ACTION_REFRESH_TENANT_GRANT
            | ACTION_LEAVE_TENANT
            | ACTION_REGISTER_TENANT_WEBHOOK
            | ACTION_GET_DOMAIN_OVERVIEW
            | ACTION_LIST_PASSES
            | ACTION_LIST_TENANTS
            | ACTION_LIST_DELEGATIONS
            | ACTION_INIT_DOMAIN
            | ACTION_PUSH_DOMAIN_TOPOLOGY
            | ACTION_REGISTER_ACCESS_PASS
            | ACTION_REVOKE_ACCESS_PASS
            | ACTION_UPDATE_TENANT_POLICY
            | ACTION_KICK_TENANT
            | ACTION_REVOKE_DELEGATION
    )
}

pub fn domain_action_requires_auth_sig(action: &str) -> bool {
    matches!(
        action,
        ACTION_INIT_DOMAIN
            | ACTION_PUSH_DOMAIN_TOPOLOGY
            | ACTION_REGISTER_ACCESS_PASS
            | ACTION_REVOKE_ACCESS_PASS
            | ACTION_UPDATE_TENANT_POLICY
            | ACTION_KICK_TENANT
            | ACTION_REVOKE_DELEGATION
    )
}

pub fn required_permission_for_domain_action(action: &str) -> Option<&'static str> {
    match action {
        ACTION_REGISTER_ACCESS_PASS => Some("issue_pass"),
        ACTION_REVOKE_ACCESS_PASS => Some("revoke_pass"),
        ACTION_UPDATE_TENANT_POLICY => Some("set_quota"),
        ACTION_KICK_TENANT => Some("kick_tenant"),
        ACTION_PUSH_DOMAIN_TOPOLOGY => Some("manage_nodes"),
        ACTION_REVOKE_DELEGATION => Some("manage_delegations"),
        _ => None,
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainControlReq {
    pub req_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub domain_id: String,
    pub action: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainControlRes {
    pub req_id: String,
    pub action: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// `0x62 DOMAIN_TOPOLOGY_UPDATE` frame.
/// Wire format is raw `DomainTopology` JSON directly (matching relay-server `domain_service.rs`),
/// while deserialization also accepts legacy `{ domain_id, epoch, topology }` wrapper envelopes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DomainTopologyUpdateFrame {
    pub domain_id: String,
    pub epoch: u64,
    pub topology: Value,
}

impl DomainTopologyUpdateFrame {
    pub fn from_value(val: Value) -> Result<Self, ArrayError> {
        let Some(obj) = val.as_object() else {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "逻辑阵列拓扑帧格式有误，必须是 JSON 对象",
            ));
        };
        if let Some(inner) = obj.get("topology").filter(|v| v.is_object()) {
            let domain_id = inner
                .get("domain_id")
                .and_then(|v| v.as_str())
                .or_else(|| obj.get("domain_id").and_then(|v| v.as_str()))
                .unwrap_or("")
                .to_string();
            let epoch = inner
                .get("epoch")
                .and_then(|v| v.as_u64())
                .or_else(|| obj.get("epoch").and_then(|v| v.as_u64()))
                .unwrap_or(0);
            return Ok(Self {
                domain_id,
                epoch,
                topology: inner.clone(),
            });
        }
        let domain_id = obj
            .get("domain_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let epoch = obj.get("epoch").and_then(|v| v.as_u64()).unwrap_or(0);
        Ok(Self {
            domain_id,
            epoch,
            topology: val,
        })
    }
}

impl Serialize for DomainTopologyUpdateFrame {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        if self.topology.is_object() {
            self.topology.serialize(serializer)
        } else {
            json!({
                "domain_id": self.domain_id,
                "epoch": self.epoch,
            })
            .serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for DomainTopologyUpdateFrame {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let val = Value::deserialize(deserializer)?;
        Self::from_value(val).map_err(de::Error::custom)
    }
}

/// `0x63 DOMAIN_EVENT` frame. Primary field is `payload` (matching relay-server `domain_protocol.rs`),
/// with `#[serde(alias = "data")]` for backward compatibility.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DomainEventFrame {
    pub event: String,
    #[serde(default)]
    pub domain_id: String,
    #[serde(default, alias = "data")]
    pub payload: Value,
    #[serde(default)]
    pub created_at_ms: i64,
}

impl DomainEventFrame {
    /// Extracts a strictly non-empty target UID from a `tenant_kicked` event payload.
    pub fn extract_kick_target_uid(&self) -> Option<&str> {
        self.payload
            .get("target_uid")
            .or_else(|| self.payload.get("uid"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// Extracts a strictly non-empty delegation ID from a `delegation_revoked` event payload.
    pub fn extract_revoked_delegation_id(&self) -> Option<&str> {
        self.payload
            .get("delegation_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

/// Strictly parses an external raw JSON string through JCS-Lite (rejects duplicate keys,
/// floating-point numbers, non-ASCII keys, and nesting > 8) before verifying `DomainTopology`.
pub fn parse_domain_topology_jcs(raw_json: &str) -> Result<Value, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    let frame = DomainTopologyUpdateFrame::from_value(val)?;
    Ok(frame.topology)
}

pub fn parse_domain_topology_update_jcs(
    raw_json: &str,
) -> Result<DomainTopologyUpdateFrame, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    DomainTopologyUpdateFrame::from_value(val)
}

pub fn parse_domain_event_frame_jcs(raw_json: &str) -> Result<DomainEventFrame, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    serde_json::from_value(val).map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("逻辑阵列事件帧格式有误：{e}"),
        )
    })
}

pub fn parse_tenant_grant_cert_jcs(raw_json: &str) -> Result<Value, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    if !val.is_object() {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "租户漫游凭证格式有误，必须是 JSON 对象",
        ));
    }
    Ok(val)
}

pub fn parse_tenant_kick_notice_jcs(raw_json: &str) -> Result<Value, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    if !val.is_object() {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "移出通知凭证格式有误，必须是 JSON 对象",
        ));
    }
    Ok(val)
}

pub fn parse_admin_delegation_cert_jcs(raw_json: &str) -> Result<AdminDelegationCert, ArrayError> {
    let val = parse_jcs_lite_json(raw_json)?;
    serde_json::from_value(val).map_err(|e| {
        ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            format!("运维授权证格式有误：{e}"),
        )
    })
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TopologyApplyOutcome {
    pub topology: DomainTopology,
    pub revoked_local_delegation_id: Option<String>,
}

pub fn encode_domain_control_frame(req: &DomainControlReq) -> Result<Vec<u8>, String> {
    encode_json_frame(FRAME_DOMAIN_CONTROL, req)
}

pub fn encode_domain_result_frame(res: &DomainControlRes) -> Result<Vec<u8>, String> {
    encode_json_frame(FRAME_DOMAIN_RESULT, res)
}

pub fn encode_domain_topology_update_frame(
    frame: &DomainTopologyUpdateFrame,
) -> Result<Vec<u8>, String> {
    encode_json_frame(FRAME_DOMAIN_TOPOLOGY_UPDATE, frame)
}

pub fn encode_domain_event_frame(ev: &DomainEventFrame) -> Result<Vec<u8>, String> {
    encode_json_frame(FRAME_DOMAIN_EVENT, ev)
}

// ---- Standalone Desktop Persisted Array State Models ----

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct StoredArrayState {
    pub joined: bool,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub display_name: String,
    pub domain_safety_code: String,
    pub scope: String,
    pub allow_remote_relay: bool,
    pub quota_bytes: u64,
    pub used_bytes: u64,
    pub msg_bytes: u64,
    pub bundle_bytes: u64,
    pub admin_role: String,
    pub admin_permissions: Vec<String>,
    pub pass_id: Option<String>,
    pub pending_pass_uri: Option<String>,
    pub routing_policy: String,
    pub bootstrap_nodes: Vec<CardRelayEndpoint>,
    pub joined_at_ms: i64,
    pub updated_at_ms: i64,
}

impl Default for StoredArrayState {
    fn default() -> Self {
        Self {
            joined: false,
            domain_id: String::new(),
            domain_root_pk: String::new(),
            display_name: String::new(),
            domain_safety_code: String::new(),
            scope: "chat_only".to_string(),
            allow_remote_relay: false,
            quota_bytes: 0,
            used_bytes: 0,
            msg_bytes: 0,
            bundle_bytes: 0,
            admin_role: "none".to_string(),
            admin_permissions: Vec::new(),
            pass_id: None,
            pending_pass_uri: None,
            routing_policy: "home_first_failover".to_string(),
            bootstrap_nodes: Vec::new(),
            joined_at_ms: 0,
            updated_at_ms: 0,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredOperatorCertRecord {
    pub cert: AdminDelegationCert,
    pub revoked: bool,
    pub updated_at_ms: i64,
}

pub struct TenantArrayStore {
    db_path: PathBuf,
    conn: Mutex<Option<Connection>>,
}

impl TenantArrayStore {
    pub fn open(db_path: impl AsRef<Path>) -> Result<Self, String> {
        let db_path = db_path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create array db dir {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("failed to open array sqlite {}: {e}", db_path.display()))?;
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            "#,
        )
        .map_err(|e| format!("failed to configure array sqlite pragmas: {e}"))?;
        Self::init_schema(&conn)?;
        Ok(Self {
            db_path,
            conn: Mutex::new(Some(conn)),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn init_schema(conn: &Connection) -> Result<(), String> {
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS array_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                joined INTEGER NOT NULL DEFAULT 0,
                domain_id TEXT NOT NULL DEFAULT '',
                domain_root_pk TEXT NOT NULL DEFAULT '',
                display_name TEXT NOT NULL DEFAULT '',
                domain_safety_code TEXT NOT NULL DEFAULT '',
                scope TEXT NOT NULL DEFAULT 'chat_only',
                allow_remote_relay INTEGER NOT NULL DEFAULT 0,
                quota_bytes INTEGER NOT NULL DEFAULT 0,
                used_bytes INTEGER NOT NULL DEFAULT 0,
                msg_bytes INTEGER NOT NULL DEFAULT 0,
                bundle_bytes INTEGER NOT NULL DEFAULT 0,
                admin_role TEXT NOT NULL DEFAULT 'none',
                admin_permissions_json TEXT NOT NULL DEFAULT '[]',
                pass_id TEXT,
                pending_pass_uri_protected TEXT,
                routing_policy TEXT NOT NULL DEFAULT 'home_first_failover',
                bootstrap_nodes_json TEXT NOT NULL DEFAULT '[]',
                joined_at_ms INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS array_domain_topologies (
                domain_id TEXT PRIMARY KEY,
                domain_root_pk TEXT NOT NULL,
                epoch INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                topology_json TEXT NOT NULL,
                saved_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS array_min_seen_epoch (
                domain_id TEXT PRIMARY KEY,
                min_epoch INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS array_tenant_grant_cert (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                domain_id TEXT NOT NULL,
                grant_id TEXT NOT NULL,
                uid TEXT NOT NULL,
                rejoin_epoch INTEGER NOT NULL DEFAULT 0,
                exp_ms INTEGER NOT NULL,
                grant_cert_protected TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS array_domain_operator_cert (
                domain_id TEXT PRIMARY KEY,
                delegation_id TEXT NOT NULL,
                delegatee_pk TEXT NOT NULL,
                perm_mask INTEGER NOT NULL,
                exp_sec INTEGER NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                operator_cert_protected TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS array_kicked_domains (
                domain_id TEXT PRIMARY KEY,
                rejoin_epoch INTEGER NOT NULL DEFAULT 0,
                kicked_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            "#,
        )
        .map_err(|e| format!("failed to initialize array sqlite schema: {e}"))?;
        Ok(())
    }

    fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| "tenant array store mutex poisoned".to_string())?;
        let Some(ref conn) = *guard else {
            return Err("tenant array store already closed".to_string());
        };
        f(conn)
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.conn.lock() {
            if let Some(conn) = guard.take() {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                drop(conn);
            }
        }
    }

    // ---- array_state ----

    pub fn load_array_state(&self) -> Result<StoredArrayState, String> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    r#"
                    SELECT
                        joined, domain_id, domain_root_pk, display_name, domain_safety_code,
                        scope, allow_remote_relay, quota_bytes, used_bytes, msg_bytes, bundle_bytes,
                        admin_role, admin_permissions_json, pass_id, pending_pass_uri_protected,
                        routing_policy, bootstrap_nodes_json, joined_at_ms, updated_at_ms
                    FROM array_state WHERE id = 1
                    "#,
                    [],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)? != 0,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, i64>(6)? != 0,
                            r.get::<_, i64>(7)?.max(0) as u64,
                            r.get::<_, i64>(8)?.max(0) as u64,
                            r.get::<_, i64>(9)?.max(0) as u64,
                            r.get::<_, i64>(10)?.max(0) as u64,
                            r.get::<_, String>(11)?,
                            r.get::<_, String>(12)?,
                            r.get::<_, Option<String>>(13)?,
                            r.get::<_, Option<String>>(14)?,
                            r.get::<_, String>(15)?,
                            r.get::<_, String>(16)?,
                            r.get::<_, i64>(17)?,
                            r.get::<_, i64>(18)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("load array_state failed: {e}"))?;

            let Some(row) = row else {
                return Ok(StoredArrayState::default());
            };

            let pending_pass_uri = match row.14 {
                Some(ref prot) if !prot.trim().is_empty() => {
                    let plain = unprotect_secret_bytes(prot)?;
                    Some(
                        String::from_utf8(plain)
                            .map_err(|_| "corrupt protected pending_pass_uri UTF-8".to_string())?,
                    )
                }
                _ => None,
            };
            let admin_permissions: Vec<String> =
                serde_json::from_str(&row.12).unwrap_or_default();
            let bootstrap_nodes: Vec<CardRelayEndpoint> =
                serde_json::from_str(&row.16).unwrap_or_default();

            Ok(StoredArrayState {
                joined: row.0,
                domain_id: row.1,
                domain_root_pk: row.2,
                display_name: row.3,
                domain_safety_code: row.4,
                scope: row.5,
                allow_remote_relay: row.6,
                quota_bytes: row.7,
                used_bytes: row.8,
                msg_bytes: row.9,
                bundle_bytes: row.10,
                admin_role: row.11,
                admin_permissions,
                pass_id: row.13,
                pending_pass_uri,
                routing_policy: row.15,
                bootstrap_nodes,
                joined_at_ms: row.17,
                updated_at_ms: row.18,
            })
        })
    }

    pub fn save_array_state(&self, state: &StoredArrayState) -> Result<(), String> {
        let protected_pass = match state.pending_pass_uri {
            Some(ref uri) if !uri.trim().is_empty() => Some(protect_secret_bytes(uri.as_bytes())?),
            _ => None,
        };
        let perms_json = serde_json::to_string(&state.admin_permissions)
            .map_err(|e| format!("serialize admin_permissions failed: {e}"))?;
        let nodes_json = serde_json::to_string(&state.bootstrap_nodes)
            .map_err(|e| format!("serialize bootstrap_nodes failed: {e}"))?;

        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO array_state (
                    id, joined, domain_id, domain_root_pk, display_name, domain_safety_code,
                    scope, allow_remote_relay, quota_bytes, used_bytes, msg_bytes, bundle_bytes,
                    admin_role, admin_permissions_json, pass_id, pending_pass_uri_protected,
                    routing_policy, bootstrap_nodes_json, joined_at_ms, updated_at_ms
                ) VALUES (
                    1, ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9, ?10, ?11,
                    ?12, ?13, ?14, ?15,
                    ?16, ?17, ?18, ?19
                )
                ON CONFLICT(id) DO UPDATE SET
                    joined = excluded.joined,
                    domain_id = excluded.domain_id,
                    domain_root_pk = excluded.domain_root_pk,
                    display_name = excluded.display_name,
                    domain_safety_code = excluded.domain_safety_code,
                    scope = excluded.scope,
                    allow_remote_relay = excluded.allow_remote_relay,
                    quota_bytes = excluded.quota_bytes,
                    used_bytes = excluded.used_bytes,
                    msg_bytes = excluded.msg_bytes,
                    bundle_bytes = excluded.bundle_bytes,
                    admin_role = excluded.admin_role,
                    admin_permissions_json = excluded.admin_permissions_json,
                    pass_id = excluded.pass_id,
                    pending_pass_uri_protected = excluded.pending_pass_uri_protected,
                    routing_policy = excluded.routing_policy,
                    bootstrap_nodes_json = excluded.bootstrap_nodes_json,
                    joined_at_ms = excluded.joined_at_ms,
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    if state.joined { 1i64 } else { 0i64 },
                    state.domain_id,
                    state.domain_root_pk,
                    state.display_name,
                    state.domain_safety_code,
                    state.scope,
                    if state.allow_remote_relay { 1i64 } else { 0i64 },
                    state.quota_bytes as i64,
                    state.used_bytes as i64,
                    state.msg_bytes as i64,
                    state.bundle_bytes as i64,
                    state.admin_role,
                    perms_json,
                    state.pass_id,
                    protected_pass,
                    state.routing_policy,
                    nodes_json,
                    state.joined_at_ms,
                    state.updated_at_ms,
                ],
            )
            .map_err(|e| format!("save array_state failed: {e}"))?;
            Ok(())
        })
    }

    // ---- min_seen_epoch & domain_topology ----

    pub fn get_min_seen_epoch(&self, domain_id: &str) -> Result<u64, String> {
        self.with_conn(|conn| {
            let val: Option<i64> = conn
                .query_row(
                    "SELECT min_epoch FROM array_min_seen_epoch WHERE domain_id = ?1",
                    params![domain_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("query min_seen_epoch failed: {e}"))?;
            Ok(val.map(|v| v.max(0) as u64).unwrap_or(0))
        })
    }

    pub fn bump_min_seen_epoch(
        &self,
        domain_id: &str,
        epoch: u64,
        now_ms: i64,
    ) -> Result<u64, String> {
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO array_min_seen_epoch (domain_id, min_epoch, updated_at_ms)
                VALUES (?1, ?2, ?3)
                ON CONFLICT(domain_id) DO UPDATE SET
                    min_epoch = MAX(array_min_seen_epoch.min_epoch, excluded.min_epoch),
                    updated_at_ms = CASE
                        WHEN excluded.min_epoch > array_min_seen_epoch.min_epoch THEN excluded.updated_at_ms
                        ELSE array_min_seen_epoch.updated_at_ms
                    END
                "#,
                params![domain_id, epoch as i64, now_ms],
            )
            .map_err(|e| format!("bump min_seen_epoch failed: {e}"))?;
            let current: i64 = conn
                .query_row(
                    "SELECT min_epoch FROM array_min_seen_epoch WHERE domain_id = ?1",
                    params![domain_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("read back min_seen_epoch failed: {e}"))?;
            Ok(current.max(0) as u64)
        })
    }

    pub fn load_domain_topology_raw(&self, domain_id: &str) -> Result<Option<Value>, String> {
        self.with_conn(|conn| {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT topology_json FROM array_domain_topologies WHERE domain_id = ?1",
                    params![domain_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("load domain_topology failed: {e}"))?;
            match raw {
                Some(txt) => {
                    let val: Value = parse_jcs_lite_json(&txt)
                        .map_err(|e| format!("corrupt stored domain_topology JSON: {e}"))?;
                    Ok(Some(val))
                }
                None => Ok(None),
            }
        })
    }

    pub fn load_domain_topology(&self, domain_id: &str) -> Result<Option<DomainTopology>, String> {
        let Some(val) = self.load_domain_topology_raw(domain_id)? else {
            return Ok(None);
        };
        let topo: DomainTopology = serde_json::from_value(val)
            .map_err(|e| format!("corrupt stored DomainTopology schema: {e}"))?;
        Ok(Some(topo))
    }

    /// Strictly parses raw JSON via JCS-Lite, cryptographically verifies `DomainTopology`,
    /// enforces monotonic `min_seen_epoch` + Tie-Breaker, checks local operator delegation
    /// revocation against the old cert BEFORE overwriting, and atomically commits without deadlock.
    pub fn save_verified_domain_topology_json(
        &self,
        raw_json: &str,
        expected_root_pk: Option<&[u8; 32]>,
        now_ms: i64,
    ) -> Result<TopologyApplyOutcome, ArrayError> {
        let topo_val = parse_domain_topology_jcs(raw_json)?;
        self.save_verified_domain_topology_with_effects(&topo_val, expected_root_pk, now_ms)
    }

    /// Cryptographically verifies `topo_val`, enforces monotonic `min_seen_epoch` + Tie-Breaker,
    /// and atomically persists both the raw topology JSON and updated `min_seen_epoch`.
    /// If the incoming topology revokes the locally stored `domain_operator_cert`, this method
    /// compares the existing cert BEFORE overwriting and atomically deletes the revoked cert and
    /// resets cached `admin_role` in the same SQLite transaction (zero re-entrant lock / zero deadlock).
    pub fn save_verified_domain_topology_with_effects(
        &self,
        topo_val: &Value,
        expected_root_pk: Option<&[u8; 32]>,
        now_ms: i64,
    ) -> Result<TopologyApplyOutcome, ArrayError> {
        let topo = verify_domain_topology_value(topo_val, expected_root_pk)?;
        let min_seen = self
            .get_min_seen_epoch(&topo.domain_id)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
        if topo.epoch < min_seen {
            return Err(ArrayError::new(
                "EPOCH_CONFLICT",
                format!(
                    "收到的逻辑阵列拓扑版本（{}）低于本机已见版本（{}），已拒绝回滚",
                    topo.epoch, min_seen
                ),
            ));
        }

        if let Some(existing_val) = self
            .load_domain_topology_raw(&topo.domain_id)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?
        {
            let ord = compare_domain_topology_version(topo_val, &existing_val)?;
            if ord == Ordering::Less {
                return Err(ArrayError::new(
                    "EPOCH_CONFLICT",
                    "收到的逻辑阵列拓扑早于本机当前版本，已忽略",
                ));
            }
        }

        let topo_json = serde_json::to_string(topo_val).map_err(|e| {
            ArrayError::new("DOMAIN_FIELD_INVALID", format!("序列化拓扑失败：{e}"))
        })?;

        let revoked_local_delegation_id = self
            .with_conn(|conn| {
                let tx = conn
                    .unchecked_transaction()
                    .map_err(|e| format!("begin topology tx failed: {e}"))?;

                // Compare existing local operator delegation BEFORE overwriting topology
                let existing_dlg_id: Option<String> = tx
                    .query_row(
                        "SELECT delegation_id FROM array_domain_operator_cert WHERE domain_id = ?1",
                        params![topo.domain_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("query local operator cert before topology update failed: {e}"))?;

                let revoked_hit = existing_dlg_id
                    .filter(|did| topo.revoked_delegations.iter().any(|r| r == did));

                tx.execute(
                    r#"
                    INSERT INTO array_domain_topologies (
                        domain_id, domain_root_pk, epoch, updated_at_ms, expires_at_ms, topology_json, saved_at_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                    ON CONFLICT(domain_id) DO UPDATE SET
                        domain_root_pk = excluded.domain_root_pk,
                        epoch = excluded.epoch,
                        updated_at_ms = excluded.updated_at_ms,
                        expires_at_ms = excluded.expires_at_ms,
                        topology_json = excluded.topology_json,
                        saved_at_ms = excluded.saved_at_ms
                    "#,
                    params![
                        topo.domain_id,
                        topo.domain_root_pk,
                        topo.epoch as i64,
                        topo.updated_at_ms,
                        topo.expires_at_ms,
                        topo_json,
                        now_ms,
                    ],
                )
                .map_err(|e| format!("upsert domain_topology failed: {e}"))?;
                tx.execute(
                    r#"
                    INSERT INTO array_min_seen_epoch (domain_id, min_epoch, updated_at_ms)
                    VALUES (?1, ?2, ?3)
                    ON CONFLICT(domain_id) DO UPDATE SET
                        min_epoch = MAX(array_min_seen_epoch.min_epoch, excluded.min_epoch),
                        updated_at_ms = excluded.updated_at_ms
                    "#,
                    params![topo.domain_id, topo.epoch as i64, now_ms],
                )
                .map_err(|e| format!("update min_seen_epoch failed: {e}"))?;

                if revoked_hit.is_some() {
                    tx.execute(
                        "DELETE FROM array_domain_operator_cert WHERE domain_id = ?1",
                        params![topo.domain_id],
                    )
                    .map_err(|e| format!("delete revoked operator cert failed: {e}"))?;
                    tx.execute(
                        r#"
                        UPDATE array_state
                        SET admin_role = 'none', admin_permissions_json = '[]', updated_at_ms = ?2
                        WHERE id = 1 AND domain_id = ?1
                        "#,
                        params![topo.domain_id, now_ms],
                    )
                    .map_err(|e| format!("clear cached admin_role after revocation failed: {e}"))?;
                }

                tx.commit()
                    .map_err(|e| format!("commit topology tx failed: {e}"))?;
                Ok(revoked_hit)
            })
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

        Ok(TopologyApplyOutcome {
            topology: topo,
            revoked_local_delegation_id,
        })
    }

    pub fn save_verified_domain_topology(
        &self,
        topo_val: &Value,
        expected_root_pk: Option<&[u8; 32]>,
        now_ms: i64,
    ) -> Result<DomainTopology, ArrayError> {
        self.save_verified_domain_topology_with_effects(topo_val, expected_root_pk, now_ms)
            .map(|out| out.topology)
    }

    // ---- DPAPI-protected tenant_grant_cert ----

    pub fn load_tenant_grant_cert(&self) -> Result<Option<TenantGrantCert>, String> {
        self.with_conn(|conn| {
            let prot: Option<String> = conn
                .query_row(
                    "SELECT grant_cert_protected FROM array_tenant_grant_cert WHERE id = 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("load tenant_grant_cert failed: {e}"))?;
            let Some(prot) = prot else {
                return Ok(None);
            };
            let plain = unprotect_secret_bytes(&prot)?;
            let cert: TenantGrantCert = serde_json::from_slice(&plain)
                .map_err(|e| format!("corrupt protected tenant_grant_cert JSON: {e}"))?;
            Ok(Some(cert))
        })
    }

    pub fn save_verified_tenant_grant_cert_json(
        &self,
        raw_json: &str,
        now_ms: i64,
    ) -> Result<TenantGrantCert, ArrayError> {
        let grant_val = parse_tenant_grant_cert_jcs(raw_json)?;
        self.save_verified_tenant_grant_cert(&grant_val, now_ms)
    }

    /// Persists `TenantGrantCert` ONLY after anchoring it against a locally stored
    /// `DomainTopology` whose `domain_root_pk` signature verifies and whose non-empty
    /// `allowed_node_pks` (excluding `compromised_node_pks`) contains `issuer_node_pk`.
    pub fn save_verified_tenant_grant_cert(
        &self,
        grant_val: &Value,
        now_ms: i64,
    ) -> Result<TenantGrantCert, ArrayError> {
        let domain_id = grant_val
            .get("domain_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ArrayError::new("DOMAIN_FIELD_INVALID", "租户漫游凭证缺少有效的逻辑阵列标识")
            })?;

        let topo_raw = self
            .load_domain_topology_raw(domain_id)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?
            .ok_or_else(|| {
                ArrayError::new(
                    "SIGNATURE_INVALID",
                    "缺少经域根密钥验签的逻辑阵列拓扑锚点，拒绝保存租户漫游凭证",
                )
            })?;

        let state = self
            .load_array_state()
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
        let expected_root_pk = if state.domain_id == domain_id && !state.domain_root_pk.is_empty() {
            Some(hex_to_fixed_lower::<32>(
                &state.domain_root_pk,
                "state.domain_root_pk",
            )?)
        } else {
            None
        };
        let verified_topo =
            verify_domain_topology_value(&topo_raw, expected_root_pk.as_ref())?;

        let allowed_pks = verified_topo.active_node_pks();
        if allowed_pks.is_empty() {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "逻辑阵列拓扑中无可用的授权节点公钥，拒绝保存租户漫游凭证",
            ));
        }

        let grant = verify_tenant_grant_cert_value(
            grant_val,
            Some(&allowed_pks),
            Some(&verified_topo.compromised_node_pks),
            Some(now_ms),
        )?;
        if !grant
            .domain_root_pk
            .eq_ignore_ascii_case(&verified_topo.domain_root_pk)
        {
            return Err(ArrayError::new(
                "SIGNATURE_INVALID",
                "租户漫游凭证的域根公钥与当前逻辑阵列拓扑不一致",
            ));
        }

        let plain_json = serde_json::to_vec(&grant).map_err(|e| {
            ArrayError::new("DOMAIN_FIELD_INVALID", format!("序列化漫游凭证失败：{e}"))
        })?;
        let protected = protect_secret_bytes(&plain_json)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO array_tenant_grant_cert (
                    id, domain_id, grant_id, uid, rejoin_epoch, exp_ms, grant_cert_protected, updated_at_ms
                ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT(id) DO UPDATE SET
                    domain_id = excluded.domain_id,
                    grant_id = excluded.grant_id,
                    uid = excluded.uid,
                    rejoin_epoch = excluded.rejoin_epoch,
                    exp_ms = excluded.exp_ms,
                    grant_cert_protected = excluded.grant_cert_protected,
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    grant.domain_id,
                    grant.grant_id,
                    grant.uid,
                    grant.rejoin_epoch as i64,
                    grant.exp_ms,
                    protected,
                    now_ms,
                ],
            )
            .map_err(|e| format!("save tenant_grant_cert failed: {e}"))?;
            Ok(())
        })
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

        Ok(grant)
    }

    pub fn delete_tenant_grant_cert(&self) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute("DELETE FROM array_tenant_grant_cert WHERE id = 1", [])
                .map_err(|e| format!("delete tenant_grant_cert failed: {e}"))?;
            Ok(())
        })
    }

    // ---- DPAPI-protected domain_operator_cert ----

    pub fn load_domain_operator_cert(
        &self,
        domain_id: &str,
    ) -> Result<Option<StoredOperatorCertRecord>, String> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    r#"
                    SELECT operator_cert_protected, revoked, updated_at_ms
                    FROM array_domain_operator_cert
                    WHERE domain_id = ?1
                    "#,
                    params![domain_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)? != 0,
                            r.get::<_, i64>(2)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("load domain_operator_cert failed: {e}"))?;
            let Some((prot, revoked, updated_at_ms)) = row else {
                return Ok(None);
            };
            let plain = unprotect_secret_bytes(&prot)?;
            let cert: AdminDelegationCert = serde_json::from_slice(&plain)
                .map_err(|e| format!("corrupt protected domain_operator_cert JSON: {e}"))?;
            Ok(Some(StoredOperatorCertRecord {
                cert,
                revoked,
                updated_at_ms,
            }))
        })
    }

    pub fn save_verified_domain_operator_cert_json(
        &self,
        raw_json: &str,
        expected_root_pk: &[u8; 32],
        now_ms: i64,
    ) -> Result<AdminDelegationCert, ArrayError> {
        let cert = parse_admin_delegation_cert_jcs(raw_json)?;
        self.save_verified_domain_operator_cert(&cert, expected_root_pk, now_ms)?;
        Ok(cert)
    }

    pub fn save_verified_domain_operator_cert(
        &self,
        cert: &AdminDelegationCert,
        expected_root_pk: &[u8; 32],
        now_ms: i64,
    ) -> Result<(), ArrayError> {
        if cert.kind != "domain_operator" {
            return Err(ArrayError::new(
                "DOMAIN_FIELD_INVALID",
                "仅允许保存日常运维授权证（domain_operator）",
            ));
        }
        if (cert.perm_mask & PERM_MANAGE_DELEGATIONS) != 0
            || (cert.perm_mask & PERM_UNKNOWN_MASK) != 0
        {
            return Err(ArrayError::new(
                "INVALID_PERMISSION_MASK",
                "日常运维授权证包含非法或越权权限位",
            ));
        }
        let topo = self
            .load_domain_topology(&cert.domain_id)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
        let revoked_dlgs = topo.as_ref().map(|t| t.revoked_delegations.as_slice());
        let now_sec = (now_ms.max(0) / 1000) as u64;
        verify_delegation_cert(
            cert,
            expected_root_pk,
            &DelegationVerifyOptions {
                now_sec: Some(now_sec),
                revoked_delegations: revoked_dlgs,
                ..Default::default()
            },
        )?;
        let plain = serde_json::to_vec(cert).map_err(|e| {
            ArrayError::new("DOMAIN_FIELD_INVALID", format!("serialize operator cert failed: {e}"))
        })?;
        let protected = protect_secret_bytes(&plain)
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO array_domain_operator_cert (
                    domain_id, delegation_id, delegatee_pk, perm_mask, exp_sec, revoked,
                    operator_cert_protected, updated_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7)
                ON CONFLICT(domain_id) DO UPDATE SET
                    delegation_id = excluded.delegation_id,
                    delegatee_pk = excluded.delegatee_pk,
                    perm_mask = excluded.perm_mask,
                    exp_sec = excluded.exp_sec,
                    revoked = 0,
                    operator_cert_protected = excluded.operator_cert_protected,
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    cert.domain_id,
                    cert.delegation_id,
                    cert.delegatee_pk,
                    cert.perm_mask as i64,
                    cert.exp_sec as i64,
                    protected,
                    now_ms,
                ],
            )
            .map_err(|e| format!("save domain_operator_cert failed: {e}"))?;
            Ok(())
        })
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

        Ok(())
    }

    pub fn mark_domain_operator_cert_revoked(
        &self,
        domain_id: &str,
        delegation_id: &str,
        now_ms: i64,
    ) -> Result<bool, String> {
        self.with_conn(|conn| {
            let changed = conn
                .execute(
                    r#"
                    UPDATE array_domain_operator_cert
                    SET revoked = 1, updated_at_ms = ?3
                    WHERE domain_id = ?1 AND delegation_id = ?2
                    "#,
                    params![domain_id, delegation_id, now_ms],
                )
                .map_err(|e| format!("revoke domain_operator_cert failed: {e}"))?;
            if changed > 0 {
                let _ = conn.execute(
                    r#"
                    UPDATE array_state
                    SET admin_role = 'none', admin_permissions_json = '[]', updated_at_ms = ?2
                    WHERE id = 1 AND domain_id = ?1
                    "#,
                    params![domain_id, now_ms],
                );
            }
            Ok(changed > 0)
        })
    }

    pub fn delete_domain_operator_cert(&self, domain_id: &str, now_ms: i64) -> Result<bool, String> {
        if domain_id.trim().is_empty() {
            return Ok(false);
        }
        self.with_conn(|conn| {
            let deleted = conn
                .execute(
                    "DELETE FROM array_domain_operator_cert WHERE domain_id = ?1",
                    params![domain_id],
                )
                .map_err(|e| format!("delete domain_operator_cert failed: {e}"))?;
            let _ = conn.execute(
                r#"
                UPDATE array_state
                SET admin_role = 'none', admin_permissions_json = '[]', updated_at_ms = ?2
                WHERE id = 1 AND domain_id = ?1
                "#,
                params![domain_id, now_ms],
            );
            Ok(deleted > 0)
        })
    }

    pub fn delete_domain_operator_cert_by_delegation_id(
        &self,
        delegation_id: &str,
        domain_id_filter: Option<&str>,
        now_ms: i64,
    ) -> Result<Option<String>, String> {
        let clean_dlg = delegation_id.trim();
        if clean_dlg.is_empty() {
            return Ok(None);
        }
        self.with_conn(|conn| {
            let matched_domain: Option<String> = if let Some(did) = domain_id_filter.filter(|s| !s.trim().is_empty()) {
                conn.query_row(
                    "SELECT domain_id FROM array_domain_operator_cert WHERE domain_id = ?1 AND delegation_id = ?2",
                    params![did, clean_dlg],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("query operator cert by domain+delegation failed: {e}"))?
            } else {
                conn.query_row(
                    "SELECT domain_id FROM array_domain_operator_cert WHERE delegation_id = ?1 LIMIT 1",
                    params![clean_dlg],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("query operator cert by delegation failed: {e}"))?
            };
            let Some(dom) = matched_domain else {
                return Ok(None);
            };
            conn.execute(
                "DELETE FROM array_domain_operator_cert WHERE domain_id = ?1 AND delegation_id = ?2",
                params![dom, clean_dlg],
            )
            .map_err(|e| format!("delete operator cert by delegation failed: {e}"))?;
            let _ = conn.execute(
                r#"
                UPDATE array_state
                SET admin_role = 'none', admin_permissions_json = '[]', updated_at_ms = ?2
                WHERE id = 1 AND domain_id = ?1
                "#,
                params![dom, now_ms],
            );
            Ok(Some(dom))
        })
    }

    pub fn load_any_active_operator_cert(
        &self,
        device_ed25519_pk: &str,
        now_ms: i64,
    ) -> Result<Option<AdminDelegationCert>, String> {
        let now_sec = (now_ms.max(0) / 1000) as i64;
        let rows: Vec<(String, String)> = self.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT domain_id, operator_cert_protected
                    FROM array_domain_operator_cert
                    WHERE revoked = 0 AND exp_sec >= ?1
                    ORDER BY updated_at_ms DESC
                    "#,
                )
                .map_err(|e| format!("prepare active operator certs failed: {e}"))?;
            let iter = stmt
                .query_map(params![now_sec], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(|e| format!("query active operator certs failed: {e}"))?;
            let mut out = Vec::new();
            for row in iter {
                out.push(row.map_err(|e| format!("read operator cert row failed: {e}"))?);
            }
            Ok(out)
        })?;

        for (dom_id, prot) in rows {
            let Ok(plain) = unprotect_secret_bytes(&prot) else {
                continue;
            };
            let Ok(cert) = serde_json::from_slice::<AdminDelegationCert>(&plain) else {
                continue;
            };
            if !cert.delegatee_pk.eq_ignore_ascii_case(device_ed25519_pk) {
                continue;
            }
            let topo = self.load_domain_topology(&dom_id).ok().flatten();
            if let Some(ref t) = topo {
                if t.revoked_delegations.iter().any(|r| r == &cert.delegation_id) {
                    continue;
                }
            }
            let root_pk = match topo {
                Some(ref t) => hex_to_fixed_lower::<32>(&t.domain_root_pk, "domain_root_pk").ok(),
                None => hex_to_fixed_lower::<32>(&cert.delegator_root_pk, "delegator_root_pk").ok(),
            };
            let Some(rpk) = root_pk else {
                continue;
            };
            if verify_delegation_cert(
                &cert,
                &rpk,
                &DelegationVerifyOptions {
                    now_sec: Some(now_sec.max(0) as u64),
                    revoked_delegations: topo.as_ref().map(|t| t.revoked_delegations.as_slice()),
                    ..Default::default()
                },
            )
            .is_ok()
            {
                return Ok(Some(cert));
            }
        }
        Ok(None)
    }

    // ---- Kick Tracking & Membership Leave (Preserves Local History) ----

    pub fn get_kicked_at_ms(&self, domain_id: &str) -> Result<Option<i64>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT kicked_at_ms FROM array_kicked_domains WHERE domain_id = ?1",
                params![domain_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| format!("query kicked_at_ms failed: {e}"))
        })
    }

    pub fn apply_verified_tenant_kick_notice_json(
        &self,
        raw_json: &str,
        domain_root_pk: &[u8; 32],
        current_uid: Option<&str>,
        now_ms: i64,
    ) -> Result<TenantKickNotice, ArrayError> {
        let notice_val = parse_tenant_kick_notice_jcs(raw_json)?;
        self.apply_verified_tenant_kick_notice(&notice_val, domain_root_pk, current_uid, now_ms)
    }

    pub fn apply_verified_tenant_kick_notice(
        &self,
        notice_val: &Value,
        domain_root_pk: &[u8; 32],
        current_uid: Option<&str>,
        now_ms: i64,
    ) -> Result<TenantKickNotice, ArrayError> {
        let domain_id = notice_val
            .get("domain_id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let topo = if !domain_id.is_empty() {
            self.load_domain_topology(domain_id)
                .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?
        } else {
            None
        };
        let revoked_dlgs = topo.as_ref().map(|t| t.revoked_delegations.as_slice());
        let notice = verify_tenant_kick_notice_value(notice_val, domain_root_pk, revoked_dlgs)?;

        if current_uid.is_some_and(|u| u == notice.target_uid) {
            self.with_conn(|conn| {
                conn.execute(
                    r#"
                    INSERT INTO array_kicked_domains (domain_id, rejoin_epoch, kicked_at_ms, updated_at_ms)
                    VALUES (?1, ?2, ?3, ?4)
                    ON CONFLICT(domain_id) DO UPDATE SET
                        rejoin_epoch = MAX(array_kicked_domains.rejoin_epoch, excluded.rejoin_epoch),
                        kicked_at_ms = MAX(array_kicked_domains.kicked_at_ms, excluded.kicked_at_ms),
                        updated_at_ms = excluded.updated_at_ms
                    "#,
                    params![
                        notice.domain_id,
                        notice.rejoin_epoch as i64,
                        notice.kicked_at_ms,
                        now_ms,
                    ],
                )
                .map_err(|e| format!("record kicked domain failed: {e}"))?;
                Ok(())
            })
            .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

            let st = self
                .load_array_state()
                .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
            if st.joined && st.domain_id == notice.domain_id {
                self.clear_active_membership_preserve_history(now_ms)
                    .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
            }
        }
        Ok(notice)
    }

    /// Leaves the active logical array, erasing session credentials (`tenant_grant_cert`,
    /// `domain_operator_cert`, and `pending_pass_uri`) while keeping `min_seen_epoch`,
    /// kick records, and all local chat history.
    pub fn clear_active_membership_preserve_history(&self, now_ms: i64) -> Result<(), String> {
        let prev = self.load_array_state().unwrap_or_default();
        let mut reset = StoredArrayState::default();
        reset.updated_at_ms = now_ms;
        self.save_array_state(&reset)?;
        self.delete_tenant_grant_cert()?;
        if !prev.domain_id.is_empty() {
            let _ = self.delete_domain_operator_cert(&prev.domain_id, now_ms);
        } else {
            let _ = self.with_conn(|conn| {
                conn.execute("DELETE FROM array_domain_operator_cert", [])
                    .map_err(|e| format!("clear domain_operator_cert failed: {e}"))?;
                Ok(())
            });
        }
        Ok(())
    }
}

// ---- Local HTTP Handler Envelope & Routes (Plan_v11 §4.3) ----

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ArrayHttpResponse {
    pub status: u16,
    pub body: Value,
}

impl ArrayHttpResponse {
    pub fn ok(data: Value) -> Self {
        Self {
            status: 200,
            body: json!({
                "ok": true,
                "data": data,
            }),
        }
    }

    pub fn err(err: ArrayError) -> Self {
        Self {
            status: err.http_status(),
            body: json!({
                "ok": false,
                "error_code": err.code,
                "error_message": err.message,
            }),
        }
    }

    pub fn err_code(code: &'static str, message: impl Into<String>) -> Self {
        Self::err(ArrayError::new(code, message))
    }

    pub fn to_json_string(&self) -> String {
        self.body.to_string()
    }

    /// Full proxy envelope preserving exact HTTP status code for Tauri `social_local_http_proxy`.
    pub fn to_proxy_envelope_json_string(&self) -> String {
        json!({
            "http_status": self.status,
            "body": self.body,
        })
        .to_string()
    }
}

#[derive(Clone, Debug)]
pub struct ArrayHttpContext<'a> {
    pub account_uid: Option<&'a str>,
    pub device_ed25519_pk: Option<&'a str>,
    pub connected_relays: &'a [String],
    pub stored_relays: &'a [StoredRelay],
    pub is_loopback: bool,
    pub is_domain_root: bool,
    pub now_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ArrayHttpSideEffect {
    UpsertRelaysAndReconnect { relays: Vec<CardRelayEndpoint> },
    EmitArrayStatusUpdated { status_payload: Value },
}

fn effective_quota_bytes(quota_mb: u32, topo_default_quota: Option<u64>) -> u64 {
    if quota_mb > 0 {
        (quota_mb as u64) * 1024 * 1024
    } else {
        topo_default_quota.unwrap_or((DEFAULT_TENANT_QUOTA_MB as u64) * 1024 * 1024)
    }
}

fn all_domain_root_permissions() -> Vec<String> {
    vec![
        "issue_pass".to_string(),
        "kick_tenant".to_string(),
        "manage_delegations".to_string(),
        "manage_federation".to_string(),
        "manage_nodes".to_string(),
        "revoke_pass".to_string(),
        "set_quota".to_string(),
    ]
}

fn resolve_active_operator_role(
    store: &TenantArrayStore,
    domain_id: &str,
    anchored_root_pk: Option<&str>,
    device_ed25519_pk: Option<&str>,
    topo: Option<&DomainTopology>,
    now_ms: i64,
) -> (String, Vec<String>) {
    let Ok(Some(rec)) = store.load_domain_operator_cert(domain_id) else {
        return ("none".to_string(), Vec::new());
    };
    if rec.revoked || rec.cert.kind != "domain_operator" {
        return ("none".to_string(), Vec::new());
    }
    let now_sec = (now_ms.max(0) / 1000) as u64;
    if now_sec > rec.cert.exp_sec as u64 {
        return ("none".to_string(), Vec::new());
    }
    if let Some(dev_pk) = device_ed25519_pk {
        if !rec.cert.delegatee_pk.eq_ignore_ascii_case(dev_pk) {
            return ("none".to_string(), Vec::new());
        }
    }
    if let Some(t) = topo {
        if t.revoked_delegations
            .iter()
            .any(|r| r == &rec.cert.delegation_id)
        {
            return ("none".to_string(), Vec::new());
        }
    }
    let root_pk_hex = topo
        .map(|t| t.domain_root_pk.as_str())
        .or_else(|| anchored_root_pk.filter(|s| !s.is_empty()))
        .unwrap_or(rec.cert.delegator_root_pk.as_str());
    let Ok(root_pk) = hex_to_fixed_lower::<32>(root_pk_hex, "domain_root_pk") else {
        return ("none".to_string(), Vec::new());
    };
    if verify_delegation_cert(
        &rec.cert,
        &root_pk,
        &DelegationVerifyOptions {
            now_sec: Some(now_sec),
            revoked_delegations: topo.as_ref().map(|t| t.revoked_delegations.as_slice()),
            ..Default::default()
        },
    )
    .is_err()
    {
        return ("none".to_string(), Vec::new());
    }
    match mask_to_permissions(rec.cert.perm_mask, &rec.cert.kind) {
        Ok(perms) => ("domain_operator".to_string(), perms),
        Err(_) => ("none".to_string(), Vec::new()),
    }
}

pub fn build_logical_array_status_payload(
    store: &TenantArrayStore,
    ctx: &ArrayHttpContext<'_>,
) -> Result<Value, ArrayError> {
    let state = store
        .load_array_state()
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
    if !state.joined || state.domain_id.is_empty() {
        return Ok(json!({
            "initialized": false,
            "joined": false,
            "domain_id": "",
            "display_name": "",
            "domain_safety_code": "",
            "scope": "chat_only",
            "allow_remote_relay": false,
            "quota_bytes": 0,
            "used_bytes": 0,
            "msg_bytes": 0,
            "bundle_bytes": 0,
            "admin_role": "none",
            "admin_permissions": [],
            "grant_expires_at_ms": Value::Null,
            "nodes": [],
        }));
    }

    let topo = store
        .load_domain_topology(&state.domain_id)
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
    let grant = store
        .load_tenant_grant_cert()
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?
        .filter(|g| g.domain_id == state.domain_id);

    let (op_role, op_perms) = resolve_active_operator_role(
        store,
        &state.domain_id,
        Some(state.domain_root_pk.as_str()),
        ctx.device_ed25519_pk,
        topo.as_ref(),
        ctx.now_ms,
    );
    // Never fall back to stale cached `state.admin_role` when no valid operator cert exists!
    let (admin_role, admin_permissions) = if ctx.is_domain_root {
        ("domain_root".to_string(), all_domain_root_permissions())
    } else if op_role != "none" {
        (op_role, op_perms)
    } else {
        ("none".to_string(), Vec::new())
    };

    let scope = grant
        .as_ref()
        .map(|g| g.scope.clone())
        .unwrap_or_else(|| state.scope.clone());
    let allow_remote_relay = grant
        .as_ref()
        .map(|g| g.allow_remote_relay)
        .unwrap_or(state.allow_remote_relay);
    let quota_bytes = grant
        .as_ref()
        .map(|g| g.quota_bytes)
        .filter(|&q| q > 0)
        .unwrap_or(state.quota_bytes);
    let display_name = topo
        .as_ref()
        .map(|t| t.display_name.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.display_name.clone());
    let routing_policy = topo
        .as_ref()
        .map(|t| t.default_routing_policy.clone())
        .unwrap_or_else(|| state.routing_policy.clone());

    let nodes: Vec<Value> = if let Some(ref t) = topo {
        t.nodes
            .iter()
            .filter(|n| {
                !n.state.eq_ignore_ascii_case("RETIRED") && !n.state.eq_ignore_ascii_case("IDLE")
            })
            .map(|n| {
                let connected = ctx.connected_relays.iter().any(|id| id == &n.node_id);
                json!({
                    "node_id": n.node_id,
                    "state": n.state,
                    "connected": connected,
                    "rtt_ms": Value::Null,
                    "priority": n.priority,
                    "endpoints_count": n.endpoints.len(),
                })
            })
            .collect()
    } else if !state.bootstrap_nodes.is_empty() {
        state
            .bootstrap_nodes
            .iter()
            .enumerate()
            .map(|(i, n)| {
                let connected = ctx.connected_relays.iter().any(|id| id == &n.node_id);
                json!({
                    "node_id": n.node_id,
                    "state": "ACTIVE",
                    "connected": connected,
                    "rtt_ms": Value::Null,
                    "priority": 100u32.saturating_sub(i as u32),
                    "endpoints_count": 1,
                })
            })
            .collect()
    } else {
        ctx.stored_relays
            .iter()
            .filter(|r| {
                !r.state.eq_ignore_ascii_case("RETIRED") && !r.state.eq_ignore_ascii_case("IDLE")
            })
            .map(|r| {
                let connected = ctx.connected_relays.iter().any(|id| id == &r.node_id);
                json!({
                    "node_id": r.node_id,
                    "state": r.state,
                    "connected": connected,
                    "rtt_ms": Value::Null,
                    "priority": r.priority,
                    "endpoints_count": 1,
                })
            })
            .collect()
    };

    let mut payload = json!({
        "initialized": true,
        "joined": true,
        "domain_id": state.domain_id,
        "display_name": display_name,
        "domain_safety_code": state.domain_safety_code,
        "scope": scope,
        "allow_remote_relay": allow_remote_relay,
        "quota_bytes": quota_bytes,
        "used_bytes": state.used_bytes,
        "msg_bytes": state.msg_bytes,
        "bundle_bytes": state.bundle_bytes,
        "admin_role": admin_role,
        "admin_permissions": admin_permissions,
        "grant_expires_at_ms": grant.as_ref().map(|g| g.exp_ms),
        "nodes": nodes,
        "routing_policy": routing_policy,
    });
    if let Some(ref t) = topo {
        payload["domain_epoch"] = json!(t.epoch);
    }
    Ok(payload)
}

fn extract_uri_from_body(body_val: &Value) -> Result<String, ArrayError> {
    let raw = body_val
        .get("uri")
        .or_else(|| body_val.get("pass_uri"))
        .or_else(|| body_val.get("a1_uri"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ArrayError::new("A1_INVALID", "请先粘贴或扫描有效的逻辑阵列通行证"))?;
    Ok(raw.to_string())
}

fn verify_pass_against_local_store(
    store: &TenantArrayStore,
    pass: &DecodedArrayAccessPassA1,
    ctx: &ArrayHttpContext<'_>,
) -> Result<Option<DomainTopology>, ArrayError> {
    let topo = store
        .load_domain_topology(&pass.domain_id)
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
    let expected_root = match topo {
        Some(ref t) => Some(hex_to_fixed_lower::<32>(
            &t.domain_root_pk,
            "topology.domain_root_pk",
        )?),
        None => None,
    };
    let kicked_at = store
        .get_kicked_at_ms(&pass.domain_id)
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;
    let now_sec = (ctx.now_ms.max(0) / 1000) as u64;

    verify_array_access_pass_context(
        pass,
        &ArrayPassRedeemContext {
            now_sec: Some(now_sec),
            session_uid: ctx.account_uid,
            expected_domain_root_pk: expected_root.as_ref(),
            revoked_passes: topo.as_ref().map(|t| t.revoked_passes.as_slice()),
            revoked_tenants: topo.as_ref().map(|t| t.revoked_tenants.as_slice()),
            revoked_delegations: topo.as_ref().map(|t| t.revoked_delegations.as_slice()),
            local_blocked_uids: topo.as_ref().map(|t| t.local_blocked_uids.as_slice()),
            kicked_at_ms: kicked_at,
        },
    )?;
    Ok(topo)
}

fn handle_pass_inspect(
    store: &TenantArrayStore,
    ctx: &ArrayHttpContext<'_>,
    body_val: &Value,
) -> Result<Value, ArrayError> {
    let uri = extract_uri_from_body(body_val)?;
    let pass = decode_array_access_pass_a1(&uri)?;
    let topo = verify_pass_against_local_store(store, &pass, ctx)?;
    let display_name = if !pass.domain_name.is_empty() {
        pass.domain_name.clone()
    } else if let Some(ref t) = topo {
        t.display_name.clone()
    } else {
        format!("逻辑阵列 {}", &pass.domain_id[4..10])
    };
    let quota_bytes =
        effective_quota_bytes(pass.quota_mb, topo.as_ref().map(|t| t.default_tenant_quota_bytes));

    Ok(json!({
        "valid": true,
        "domain_id": pass.domain_id,
        "domain_root_pk": pass.domain_root_pk,
        "domain_safety_code": pass.domain_safety_code,
        "display_name": display_name,
        "domain_name": display_name,
        "pass_id": pass.pass_id,
        "scope": pass.scope,
        "allow_full_tenant": pass.allow_full_tenant,
        "allow_remote_relay": pass.allow_remote_relay,
        "quota_mb": pass.quota_mb,
        "quota_bytes": quota_bytes,
        "max_uses": pass.max_uses,
        "bound_uid": pass.bound_uid,
        "label": pass.label,
        "issued_at_sec": pass.issued_at_sec,
        "exp_sec": pass.exp_sec,
        "issued_at_ms": (pass.issued_at_sec as i64) * 1000,
        "expires_at_ms": (pass.exp_sec as i64) * 1000,
        "signed_by_operator": pass.signed_by_operator,
        "bootstrap_nodes_count": pass.bootstrap_nodes.len(),
        "bootstrap_nodes": pass.bootstrap_nodes,
    }))
}

fn handle_array_join(
    store: &TenantArrayStore,
    ctx: &ArrayHttpContext<'_>,
    body_val: &Value,
) -> Result<(Value, Vec<ArrayHttpSideEffect>), ArrayError> {
    if !ctx.is_loopback {
        return Err(ArrayError::new(
            "LOOPBACK_ONLY",
            "加入逻辑阵列仅允许在本机桌面端直接操作",
        ));
    }
    let uri = extract_uri_from_body(body_val)?;
    let pass = decode_array_access_pass_a1(&uri)?;
    let topo = verify_pass_against_local_store(store, &pass, ctx)?;

    let display_name = if !pass.domain_name.is_empty() {
        pass.domain_name.clone()
    } else if let Some(ref t) = topo {
        t.display_name.clone()
    } else {
        format!("逻辑阵列 {}", &pass.domain_id[4..10])
    };
    let quota_bytes =
        effective_quota_bytes(pass.quota_mb, topo.as_ref().map(|t| t.default_tenant_quota_bytes));
    let (admin_role, admin_permissions) = if ctx.is_domain_root {
        ("domain_root".to_string(), all_domain_root_permissions())
    } else {
        resolve_active_operator_role(
            store,
            &pass.domain_id,
            Some(pass.domain_root_pk.as_str()),
            ctx.device_ed25519_pk,
            topo.as_ref(),
            ctx.now_ms,
        )
    };

    let next_state = StoredArrayState {
        joined: true,
        domain_id: pass.domain_id.clone(),
        domain_root_pk: pass.domain_root_pk.clone(),
        display_name: display_name.clone(),
        domain_safety_code: pass.domain_safety_code.clone(),
        scope: pass.scope.clone(),
        allow_remote_relay: pass.allow_remote_relay,
        quota_bytes,
        used_bytes: 0,
        msg_bytes: 0,
        bundle_bytes: 0,
        admin_role: admin_role.clone(),
        admin_permissions: admin_permissions.clone(),
        pass_id: Some(pass.pass_id.clone()),
        pending_pass_uri: Some(uri),
        routing_policy: topo
            .as_ref()
            .map(|t| t.default_routing_policy.clone())
            .unwrap_or_else(|| "home_first_failover".to_string()),
        bootstrap_nodes: pass.bootstrap_nodes.clone(),
        joined_at_ms: ctx.now_ms,
        updated_at_ms: ctx.now_ms,
    };
    store
        .save_array_state(&next_state)
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

    let status_payload = build_logical_array_status_payload(store, ctx)?;
    let connected_nodes_count = pass
        .bootstrap_nodes
        .iter()
        .filter(|n| ctx.connected_relays.iter().any(|c| c == &n.node_id))
        .count();

    let array_summary = json!({
        "domain_id": pass.domain_id,
        "display_name": display_name,
        "domain_safety_code": pass.domain_safety_code,
        "admin_role": admin_role,
        "admin_permissions": admin_permissions,
        "scope": pass.scope,
        "allow_remote_relay": pass.allow_remote_relay,
        "connected_nodes_count": connected_nodes_count,
    });

    let response_data = json!({
        "ok": true,
        "joined": true,
        "array_summary": array_summary,
        "domain_id": pass.domain_id,
        "display_name": display_name,
        "domain_safety_code": pass.domain_safety_code,
        "scope": pass.scope,
        "allow_remote_relay": pass.allow_remote_relay,
        "quota_bytes": quota_bytes,
        "pass_id": pass.pass_id,
        "bootstrap_nodes_count": pass.bootstrap_nodes.len(),
    });

    let effects = vec![
        ArrayHttpSideEffect::UpsertRelaysAndReconnect {
            relays: pass.bootstrap_nodes,
        },
        ArrayHttpSideEffect::EmitArrayStatusUpdated { status_payload },
    ];
    Ok((response_data, effects))
}

fn handle_array_leave(
    store: &TenantArrayStore,
    ctx: &ArrayHttpContext<'_>,
    body_val: &Value,
) -> Result<(Value, Vec<ArrayHttpSideEffect>), ArrayError> {
    if !ctx.is_loopback {
        return Err(ArrayError::new(
            "LOOPBACK_ONLY",
            "退出逻辑阵列仅允许在本机桌面端直接操作",
        ));
    }
    if body_val.get("confirm").and_then(|v| v.as_bool()) == Some(false) {
        return Err(ArrayError::new(
            "DOMAIN_FIELD_INVALID",
            "已取消退出逻辑阵列操作",
        ));
    }
    let purge_cloud_data = body_val
        .get("purge_cloud_data")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    store
        .clear_active_membership_preserve_history(ctx.now_ms)
        .map_err(|e| ArrayError::new("INTERNAL_ERROR", e))?;

    let status_payload = build_logical_array_status_payload(store, ctx)?;
    let data = json!({
        "ok": true,
        "local_history_preserved": true,
        "purged_bytes": 0,
        "cleared_msgs": 0,
        "cleared_bundles": 0,
        "purge_cloud_data": purge_cloud_data,
    });
    let effects = vec![ArrayHttpSideEffect::EmitArrayStatusUpdated { status_payload }];
    Ok((data, effects))
}

fn normalize_http_path(raw: &str) -> &str {
    let no_query = raw.split(['?', '#']).next().unwrap_or(raw).trim();
    if no_query.len() > 1 {
        no_query.trim_end_matches('/')
    } else {
        no_query
    }
}

pub(crate) fn parse_optional_json_body(body_json: Option<&str>) -> Result<Value, ArrayError> {
    match body_json {
        None => Ok(json!({})),
        Some(raw) if raw.trim().is_empty() => Ok(json!({})),
        Some(raw) => serde_json::from_str::<Value>(raw)
            .map_err(|_| ArrayError::new("DOMAIN_FIELD_INVALID", "请求参数格式有误，请检查后重试")),
    }
}

/// Thin local HTTP router for standalone desktop mode (`/api/v1/array/*`).
/// Strictly enforces Plan_v11 §4.3 response envelopes, loopback boundary, and HTTP status codes.
pub fn dispatch_local_array_http(
    store: &TenantArrayStore,
    ctx: &ArrayHttpContext<'_>,
    method: &str,
    path: &str,
    body_json: Option<&str>,
) -> (ArrayHttpResponse, Vec<ArrayHttpSideEffect>) {
    let clean_method = method.trim().to_ascii_uppercase();
    let clean_path = normalize_http_path(path);

    match clean_path {
        "/api/v1/array/status" => {
            if clean_method != "GET" {
                return (
                    ArrayHttpResponse::err_code("METHOD_NOT_ALLOWED", "当前接口仅支持 GET 请求"),
                    Vec::new(),
                );
            }
            match build_logical_array_status_payload(store, ctx) {
                Ok(data) => (ArrayHttpResponse::ok(data), Vec::new()),
                Err(err) => (ArrayHttpResponse::err(err), Vec::new()),
            }
        }
        "/api/v1/array/pass/inspect" => {
            if clean_method != "POST" {
                return (
                    ArrayHttpResponse::err_code("METHOD_NOT_ALLOWED", "当前接口仅支持 POST 请求"),
                    Vec::new(),
                );
            }
            let body_val = match parse_optional_json_body(body_json) {
                Ok(v) => v,
                Err(err) => return (ArrayHttpResponse::err(err), Vec::new()),
            };
            match handle_pass_inspect(store, ctx, &body_val) {
                Ok(data) => (ArrayHttpResponse::ok(data), Vec::new()),
                Err(err) => (ArrayHttpResponse::err(err), Vec::new()),
            }
        }
        "/api/v1/array/join" => {
            if clean_method != "POST" {
                return (
                    ArrayHttpResponse::err_code("METHOD_NOT_ALLOWED", "当前接口仅支持 POST 请求"),
                    Vec::new(),
                );
            }
            let body_val = match parse_optional_json_body(body_json) {
                Ok(v) => v,
                Err(err) => return (ArrayHttpResponse::err(err), Vec::new()),
            };
            match handle_array_join(store, ctx, &body_val) {
                Ok((data, effects)) => (ArrayHttpResponse::ok(data), effects),
                Err(err) => (ArrayHttpResponse::err(err), Vec::new()),
            }
        }
        "/api/v1/array/leave" => {
            if clean_method != "POST" {
                return (
                    ArrayHttpResponse::err_code("METHOD_NOT_ALLOWED", "当前接口仅支持 POST 请求"),
                    Vec::new(),
                );
            }
            let body_val = match parse_optional_json_body(body_json) {
                Ok(v) => v,
                Err(err) => return (ArrayHttpResponse::err(err), Vec::new()),
            };
            match handle_array_leave(store, ctx, &body_val) {
                Ok((data, effects)) => (ArrayHttpResponse::ok(data), effects),
                Err(err) => (ArrayHttpResponse::err(err), Vec::new()),
            }
        }
        p if p.starts_with("/api/v1/admin/domain") => {
            if !ctx.is_loopback {
                return (
                    ArrayHttpResponse::err_code(
                        "LOOPBACK_ONLY",
                        "逻辑阵列管理操作仅允许在本机桌面端直接执行",
                    ),
                    Vec::new(),
                );
            }
            (
                ArrayHttpResponse::err_code(
                    "DOMAIN_NOT_INITIALIZED",
                    "当前为独立桌面模式，暂不支持直接管理逻辑阵列，请连接主力电脑后再进行管理",
                ),
                Vec::new(),
            )
        }
        _ => (
            ArrayHttpResponse::err_code("NOT_FOUND", "未找到对应的逻辑阵列功能接口"),
            Vec::new(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::array_pass::{
        derive_domain_id, encode_array_access_pass_a1, sign_delegation_cert,
        sign_domain_topology_value, sign_tenant_grant_cert_value, sign_tenant_kick_notice_value,
        ArrayAccessPassInput,
    };
    use crate::social::crypto::{ed25519_pk_from_seed, DEFAULT_RELAY_SNI};
    use crate::social::wire::read_frame_with_limit;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static ARRAY_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_array_store(label: &str) -> (TenantArrayStore, PathBuf) {
        let seq = ARRAY_TEST_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "catlink-array-test-{}-{}-{seq}",
            label,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let db = dir.join("catlink_array.db");
        let store = TenantArrayStore::open(&db).expect("open tenant array store");
        (store, dir)
    }

    fn sample_relay() -> CardRelayEndpoint {
        CardRelayEndpoint {
            node_id: "node-sh-1".to_string(),
            host: "198.51.100.10".to_string(),
            port: 443,
            cert_sha256: "aa".repeat(32),
            sni: DEFAULT_RELAY_SNI.to_string(),
        }
    }

    #[tokio::test]
    async fn wire_frames_0x60_to_0x63_roundtrip_and_action_registry() {
        assert!(is_valid_domain_action(ACTION_GET_ARRAY_STATUS));
        assert!(is_valid_domain_action(ACTION_KICK_TENANT));
        assert!(!is_valid_domain_action("invalid_action"));
        assert!(domain_action_requires_auth_sig(ACTION_INIT_DOMAIN));
        assert!(domain_action_requires_auth_sig(ACTION_REVOKE_DELEGATION));
        assert!(!domain_action_requires_auth_sig(ACTION_GET_DOMAIN_OVERVIEW));
        assert_eq!(
            required_permission_for_domain_action(ACTION_KICK_TENANT),
            Some("kick_tenant")
        );

        let f60 = encode_domain_control_frame(&DomainControlReq {
            req_id: "dc_1".to_string(),
            domain_id: "dom_10ba682c8ad13513".to_string(),
            action: ACTION_GET_ARRAY_STATUS.to_string(),
            params: json!({}),
        })
        .unwrap();
        let f61 = encode_domain_result_frame(&DomainControlRes {
            req_id: "dc_1".to_string(),
            action: ACTION_GET_ARRAY_STATUS.to_string(),
            ok: true,
            data: Some(json!({ "joined": true })),
            error_code: None,
            error_message: None,
        })
        .unwrap();
        let f62 = encode_domain_topology_update_frame(&DomainTopologyUpdateFrame {
            domain_id: "dom_10ba682c8ad13513".to_string(),
            epoch: 3,
            topology: json!({ "v": 1, "domain_id": "dom_10ba682c8ad13513", "epoch": 3 }),
        })
        .unwrap();
        let f63 = encode_domain_event_frame(&DomainEventFrame {
            event: DOMAIN_EVENT_TENANT_KICKED.to_string(),
            domain_id: "dom_10ba682c8ad13513".to_string(),
            payload: json!({ "target_uid": "u_d387d82e37c076211137" }),
            created_at_ms: 1_797_336_500_000,
        })
        .unwrap();

        let mut combined = Vec::new();
        combined.extend_from_slice(&f60);
        combined.extend_from_slice(&f61);
        combined.extend_from_slice(&f62);
        combined.extend_from_slice(&f63);
        let mut cur = std::io::Cursor::new(combined);

        let (t0, p0) = read_frame_with_limit(&mut cur, 65536).await.unwrap().unwrap();
        assert_eq!(t0, FRAME_DOMAIN_CONTROL);
        let r0: DomainControlReq = serde_json::from_slice(&p0).unwrap();
        assert_eq!(r0.action, ACTION_GET_ARRAY_STATUS);

        let (t1, p1) = read_frame_with_limit(&mut cur, 65536).await.unwrap().unwrap();
        assert_eq!(t1, FRAME_DOMAIN_RESULT);
        let r1: DomainControlRes = serde_json::from_slice(&p1).unwrap();
        assert!(r1.ok);

        let (t2, p2) = read_frame_with_limit(&mut cur, 65536).await.unwrap().unwrap();
        assert_eq!(t2, FRAME_DOMAIN_TOPOLOGY_UPDATE);
        let raw_t2_val: Value = serde_json::from_slice(&p2).unwrap();
        assert!(
            raw_t2_val.get("topology").is_none(),
            "0x62 must serialize as bare DomainTopology JSON without wrapper"
        );
        let r2: DomainTopologyUpdateFrame = serde_json::from_slice(&p2).unwrap();
        assert_eq!(r2.epoch, 3);
        assert_eq!(r2.domain_id, "dom_10ba682c8ad13513");

        let (t3, p3) = read_frame_with_limit(&mut cur, 65536).await.unwrap().unwrap();
        assert_eq!(t3, FRAME_DOMAIN_EVENT);
        let raw_t3_val: Value = serde_json::from_slice(&p3).unwrap();
        assert!(raw_t3_val.get("payload").is_some(), "0x63 must serialize with `payload` field");
        let r3: DomainEventFrame = serde_json::from_slice(&p3).unwrap();
        assert_eq!(r3.event, DOMAIN_EVENT_TENANT_KICKED);
        assert_eq!(r3.extract_kick_target_uid(), Some("u_d387d82e37c076211137"));
    }

    #[test]
    fn dpapi_protects_credentials_and_enforces_monotonic_min_seen_epoch() {
        let (store, dir) = temp_array_store("dpapi_and_epoch");
        let root_seed = [0x11u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let domain_id = derive_domain_id(&root_pk);
        let node_seed = [0x33u8; 32];
        let node_pk = ed25519_pk_from_seed(&node_seed);
        let op_seed = [0x22u8; 32];
        let op_pk = ed25519_pk_from_seed(&op_seed);
        let now_ms = 1_797_336_500_000i64;

        // 1. Save verified epoch=2 topology -> succeeds and advances min_seen_epoch
        let topo2 = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Test Array",
                "epoch": 2,
                "updated_at_ms": now_ms,
                "expires_at_ms": now_ms + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": [{
                    "node_id": "node-sh-1",
                    "endpoints": [{"host": "198.51.100.10", "port": 443, "servername": "catrelay-v1.internal", "high_bandwidth": true}],
                    "cert_sha256": "aa".repeat(32),
                    "node_ed25519_pk": hex::encode(node_pk),
                    "prev_node_ed25519_pk": null,
                    "state": "ACTIVE",
                    "priority": 120
                }]
            }),
        )
        .unwrap();
        store
            .save_verified_domain_topology(&topo2, Some(&root_pk), now_ms)
            .unwrap();
        assert_eq!(store.get_min_seen_epoch(&domain_id).unwrap(), 2);

        // Zombie rollback epoch=1 MUST fail with EPOCH_CONFLICT
        let topo1 = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Stale Array",
                "epoch": 1,
                "updated_at_ms": now_ms + 9999,
                "expires_at_ms": now_ms + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": []
            }),
        )
        .unwrap();
        assert_eq!(
            store
                .save_verified_domain_topology(&topo1, Some(&root_pk), now_ms)
                .unwrap_err()
                .code,
            "EPOCH_CONFLICT"
        );

        // 2. Save verified TenantGrantCert -> must be DPAPI encrypted in SQLite
        let grant_val = sign_tenant_grant_cert_value(
            &node_seed,
            &json!({
                "grant_id": "tg_0102030405060708090a0b0c",
                "domain_id": domain_id,
                "domain_root_pk": hex::encode(root_pk),
                "uid": "u_d387d82e37c076211137",
                "pass_id": "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8",
                "scope": "full_tenant",
                "allow_remote_relay": false,
                "quota_bytes": 268435456,
                "rejoin_epoch": 0,
                "issued_at_ms": now_ms - 10_000,
                "exp_ms": now_ms + 86_400_000,
                "issuer_node_id": "node-sh-1"
            }),
        )
        .unwrap();
        let saved_grant = store
            .save_verified_tenant_grant_cert(&grant_val, now_ms)
            .unwrap();
        let loaded_grant = store.load_tenant_grant_cert().unwrap().unwrap();
        assert_eq!(loaded_grant, saved_grant);

        let raw_grant_col: String = store
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT grant_cert_protected FROM array_tenant_grant_cert WHERE id = 1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(
            !raw_grant_col.contains(&saved_grant.issuer_sig_hex),
            "grant signature must not be stored in plaintext"
        );
        #[cfg(target_os = "windows")]
        assert!(raw_grant_col.starts_with("dpapi:"));

        // 3. Save verified domain_operator_cert -> DPAPI encrypted at rest
        let op_cert = sign_delegation_cert(
            &root_seed,
            Some("dlg_0102030405060708"),
            &hex::encode(op_pk),
            "domain_operator",
            "Desktop Op",
            &["*".to_string()],
            &["issue_pass", "revoke_pass", "set_quota", "kick_tenant"],
            (now_ms / 1000) as u32 - 60,
            (now_ms / 1000) as u32 + 86_400,
        )
        .unwrap();
        store
            .save_verified_domain_operator_cert(&op_cert, &root_pk, now_ms)
            .unwrap();
        let loaded_op = store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .unwrap();
        assert_eq!(loaded_op.cert, op_cert);
        assert!(!loaded_op.revoked);

        let raw_op_col: String = store
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT operator_cert_protected FROM array_domain_operator_cert WHERE domain_id = ?1",
                    params![domain_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(
            !raw_op_col.contains(&op_cert.root_sig_hex),
            "operator cert must not be stored in plaintext"
        );
        #[cfg(target_os = "windows")]
        assert!(raw_op_col.starts_with("dpapi:"));

        // Revoking marks revoked=true
        assert!(store
            .mark_domain_operator_cert_revoked(&domain_id, &op_cert.delegation_id, now_ms + 1000)
            .unwrap());
        assert!(store
            .load_domain_operator_cert(&domain_id)
            .unwrap()
            .unwrap()
            .revoked);

        store.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_http_routes_cover_status_inspect_join_leave_loopback_and_kick_anti_resurrection() {
        let (store, dir) = temp_array_store("http_routes");
        let root_seed = [0x11u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let op_seed = [0x22u8; 32];
        let op_pk = ed25519_pk_from_seed(&op_seed);
        let now_sec = 1_797_336_500u32;
        let now_ms = (now_sec as i64) * 1000;
        let uid = "u_d387d82e37c076211137";
        let relay = sample_relay();

        let ctx = ArrayHttpContext {
            account_uid: Some(uid),
            device_ed25519_pk: Some(&hex::encode(op_pk)),
            connected_relays: &["node-sh-1".to_string()],
            stored_relays: &[],
            is_loopback: true,
            is_domain_root: false,
            now_ms,
        };

        // 1. Initial GET /api/v1/array/status -> unjoined
        let (res0, eff0) =
            dispatch_local_array_http(&store, &ctx, "GET", "/api/v1/array/status", None);
        assert_eq!(res0.status, 200);
        assert_eq!(res0.body["ok"], true);
        assert_eq!(res0.body["data"]["joined"], false);
        assert!(eff0.is_empty());

        // 2. Encode valid a1# pass and inspect offline
        let pass = encode_array_access_pass_a1(&ArrayAccessPassInput {
            domain_root_pk: Some(root_pk),
            signer_seed: root_seed,
            operator_cert: None,
            pass_id_raw16: Some([0xABu8; 16]),
            issued_at_sec: now_sec - 30,
            exp_sec: now_sec + 3600,
            max_uses: 1,
            quota_mb: 512,
            allow_full_tenant: true,
            allow_remote_relay: false,
            bound_uid: Some(uid),
            label: "Family PC",
            domain_name: "Home Cluster",
            bootstrap_nodes: &[relay],
        })
        .unwrap();

        let inspect_body = json!({ "uri": pass.uri }).to_string();
        let (insp_res, _) = dispatch_local_array_http(
            &store,
            &ctx,
            "POST",
            "/api/v1/array/pass/inspect",
            Some(&inspect_body),
        );
        assert_eq!(insp_res.status, 200);
        assert_eq!(insp_res.body["ok"], true);
        assert_eq!(insp_res.body["data"]["valid"], true);
        assert_eq!(insp_res.body["data"]["display_name"], "Home Cluster");
        assert_eq!(insp_res.body["data"]["label"], "Family PC");
        assert_eq!(insp_res.body["data"]["scope"], "full_tenant");
        assert_eq!(insp_res.body["data"]["quota_bytes"], 512 * 1024 * 1024);

        // 3. Non-loopback POST /api/v1/array/join MUST be rejected with 403 LOOPBACK_ONLY
        let remote_ctx = ArrayHttpContext {
            is_loopback: false,
            ..ctx
        };
        let (blocked_join, _) = dispatch_local_array_http(
            &store,
            &remote_ctx,
            "POST",
            "/api/v1/array/join",
            Some(&inspect_body),
        );
        assert_eq!(blocked_join.status, 403);
        assert_eq!(blocked_join.body["error_code"], "LOOPBACK_ONLY");

        // Non-loopback /api/v1/admin/domain/* also returns 403 LOOPBACK_ONLY
        let (blocked_admin, _) = dispatch_local_array_http(
            &store,
            &remote_ctx,
            "POST",
            "/api/v1/admin/domain/init",
            Some("{}"),
        );
        assert_eq!(blocked_admin.status, 403);
        assert_eq!(blocked_admin.body["error_code"], "LOOPBACK_ONLY");

        // 4. Loopback POST /api/v1/array/join persists state with DPAPI-protected pass URI
        let (join_res, join_eff) = dispatch_local_array_http(
            &store,
            &ctx,
            "POST",
            "/api/v1/array/join",
            Some(&inspect_body),
        );
        assert_eq!(join_res.status, 200);
        assert_eq!(join_res.body["data"]["joined"], true);
        assert_eq!(join_res.body["data"]["array_summary"]["domain_id"], pass.domain_id);
        assert_eq!(join_eff.len(), 2);

        // Inspect raw sqlite column for pending_pass_uri_protected -> never plaintext
        let raw_pass_col: String = store
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT pending_pass_uri_protected FROM array_state WHERE id = 1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(!raw_pass_col.contains("catlink://a1#"));
        #[cfg(target_os = "windows")]
        assert!(raw_pass_col.starts_with("dpapi:"));

        // GET /api/v1/array/status reflects joined status
        let (st_joined, _) =
            dispatch_local_array_http(&store, &ctx, "GET", "/api/v1/array/status", None);
        assert_eq!(st_joined.status, 200);
        assert_eq!(st_joined.body["data"]["joined"], true);
        assert_eq!(st_joined.body["data"]["display_name"], "Home Cluster");
        assert_eq!(st_joined.body["data"]["nodes"][0]["connected"], true);

        // 5. Apply verified TenantKickNotice -> clears membership and blocks old pass resurrection
        let kick = sign_tenant_kick_notice_value(
            &root_seed,
            &json!({
                "domain_id": pass.domain_id,
                "target_uid": uid,
                "rejoin_epoch": 1,
                "kicked_at_ms": now_ms,
                "purge_cloud_data": true
            }),
        )
        .unwrap();
        store
            .apply_verified_tenant_kick_notice(&kick, &root_pk, Some(uid), now_ms + 100)
            .unwrap();
        assert!(!store.load_array_state().unwrap().joined);

        let (old_pass_res, _) = dispatch_local_array_http(
            &store,
            &ctx,
            "POST",
            "/api/v1/array/join",
            Some(&inspect_body),
        );
        assert_eq!(old_pass_res.status, 403);
        assert_eq!(old_pass_res.body["error_code"], "TENANT_PASS_PREDATES_KICK");

        // 6. Leave route preserves history and clears membership
        let (leave_res, leave_eff) = dispatch_local_array_http(
            &store,
            &ctx,
            "POST",
            "/api/v1/array/leave",
            Some(r#"{"confirm":true,"purge_cloud_data":true}"#),
        );
        assert_eq!(leave_res.status, 200);
        assert_eq!(leave_res.body["data"]["local_history_preserved"], true);
        assert_eq!(leave_eff.len(), 1);

        store.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn r1_counterexamples_cover_unanchored_grant_stale_role_revocation_deadlock_jcs_and_frame_guards() {
        let (store, dir) = temp_array_store("r1_counterexamples");
        let root_seed = [0x11u8; 32];
        let root_pk = ed25519_pk_from_seed(&root_seed);
        let domain_id = derive_domain_id(&root_pk);
        let node_seed = [0x33u8; 32];
        let node_pk = ed25519_pk_from_seed(&node_seed);
        let rogue_seed = [0x44u8; 32];
        let op_seed = [0x22u8; 32];
        let op_pk = ed25519_pk_from_seed(&op_seed);
        let op_pk_hex = hex::encode(op_pk);
        let now_sec = 1_797_336_500u32;
        let now_ms = (now_sec as i64) * 1000;
        let uid = "u_d387d82e37c076211137";

        // 1. B P1-1: Self-signed TenantGrantCert without a locally verified DomainTopology MUST be rejected!
        let self_signed_grant = sign_tenant_grant_cert_value(
            &rogue_seed,
            &json!({
                "grant_id": "tg_111122223333444455556666",
                "domain_id": domain_id,
                "domain_root_pk": hex::encode(root_pk),
                "uid": uid,
                "pass_id": "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8",
                "scope": "full_tenant",
                "allow_remote_relay": false,
                "quota_bytes": 268435456,
                "rejoin_epoch": 0,
                "issued_at_ms": now_ms - 5_000,
                "exp_ms": now_ms + 86_400_000,
                "issuer_node_id": "rogue-node"
            }),
        )
        .unwrap();
        assert_eq!(
            store
                .save_verified_tenant_grant_cert(&self_signed_grant, now_ms)
                .unwrap_err()
                .code,
            "SIGNATURE_INVALID"
        );
        assert!(store.load_tenant_grant_cert().unwrap().is_none());

        // Even with a verified topology that has empty nodes (no allowed_node_pks), MUST still reject
        let empty_nodes_topo = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Empty Nodes",
                "epoch": 1,
                "updated_at_ms": now_ms - 10_000,
                "expires_at_ms": now_ms + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": []
            }),
        )
        .unwrap();
        store
            .save_verified_domain_topology(&empty_nodes_topo, Some(&root_pk), now_ms)
            .unwrap();
        assert_eq!(
            store
                .save_verified_tenant_grant_cert(&self_signed_grant, now_ms)
                .unwrap_err()
                .code,
            "SIGNATURE_INVALID"
        );

        // Save valid topology with node-sh-1 -> compromised or unknown node still rejected; valid node accepted
        let topo2 = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Anchored Array",
                "epoch": 2,
                "updated_at_ms": now_ms,
                "expires_at_ms": now_ms + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": [{
                    "node_id": "node-sh-1",
                    "endpoints": [{"host": "198.51.100.10", "port": 443, "servername": "catrelay-v1.internal", "high_bandwidth": true}],
                    "cert_sha256": "aa".repeat(32),
                    "node_ed25519_pk": hex::encode(node_pk),
                    "prev_node_ed25519_pk": null,
                    "state": "ACTIVE",
                    "priority": 100
                }]
            }),
        )
        .unwrap();
        store
            .save_verified_domain_topology(&topo2, Some(&root_pk), now_ms)
            .unwrap();
        assert_eq!(
            store
                .save_verified_tenant_grant_cert(&self_signed_grant, now_ms)
                .unwrap_err()
                .code,
            "SIGNATURE_INVALID"
        );

        // 2. B P1-2: Expired operator cert MUST NOT fall back to cached `state.admin_role`
        let op_cert = sign_delegation_cert(
            &root_seed,
            Some("dlg_aabbccddeeff0011"),
            &op_pk_hex,
            "domain_operator",
            "Desktop Op",
            &["*".to_string()],
            &["issue_pass", "kick_tenant"],
            now_sec - 120,
            now_sec + 300,
        )
        .unwrap();
        store
            .save_verified_domain_operator_cert(&op_cert, &root_pk, now_ms)
            .unwrap();
        let mut stale_state = StoredArrayState::default();
        stale_state.joined = true;
        stale_state.domain_id = domain_id.clone();
        stale_state.domain_root_pk = hex::encode(root_pk);
        stale_state.display_name = "Anchored Array".to_string();
        stale_state.admin_role = "domain_operator".to_string();
        stale_state.admin_permissions = vec!["issue_pass".to_string(), "kick_tenant".to_string()];
        store.save_array_state(&stale_state).unwrap();

        let active_ctx = ArrayHttpContext {
            account_uid: Some(uid),
            device_ed25519_pk: Some(&op_pk_hex),
            connected_relays: &["node-sh-1".to_string()],
            stored_relays: &[],
            is_loopback: true,
            is_domain_root: false,
            now_ms,
        };
        let active_status = build_logical_array_status_payload(&store, &active_ctx).unwrap();
        assert_eq!(active_status["admin_role"], "domain_operator");

        // Advance time past exp_sec -> MUST return admin_role="none" and empty permissions (never fallback to state.admin_role!)
        let expired_ctx = ArrayHttpContext {
            now_ms: ((now_sec + 301) as i64) * 1000,
            ..active_ctx
        };
        let expired_status = build_logical_array_status_payload(&store, &expired_ctx).unwrap();
        assert_eq!(expired_status["admin_role"], "none");
        assert_eq!(expired_status["admin_permissions"], json!([]));

        // 3. Topology revoking local operator cert: compares BEFORE overwriting, physically deletes cert & resets admin_role with ZERO deadlock
        let topo3_revoking = sign_domain_topology_value(
            &root_seed,
            &json!({
                "display_name": "Anchored Array",
                "epoch": 3,
                "updated_at_ms": now_ms + 5_000,
                "expires_at_ms": now_ms + 86_400_000,
                "default_routing_policy": "home_first_failover",
                "default_tenant_quota_bytes": 268435456,
                "guest_pool_quota_bytes": 536870912,
                "nodes": [{
                    "node_id": "node-sh-1",
                    "endpoints": [{"host": "198.51.100.10", "port": 443, "servername": "catrelay-v1.internal", "high_bandwidth": true}],
                    "cert_sha256": "aa".repeat(32),
                    "node_ed25519_pk": hex::encode(node_pk),
                    "prev_node_ed25519_pk": null,
                    "state": "ACTIVE",
                    "priority": 100
                }],
                "revoked_delegations": ["dlg_aabbccddeeff0011"]
            }),
        )
        .unwrap();
        let outcome = store
            .save_verified_domain_topology_with_effects(&topo3_revoking, Some(&root_pk), now_ms + 5_000)
            .unwrap();
        assert_eq!(
            outcome.revoked_local_delegation_id.as_deref(),
            Some("dlg_aabbccddeeff0011")
        );
        assert!(
            store.load_domain_operator_cert(&domain_id).unwrap().is_none(),
            "revoked operator cert must be physically deleted from sqlite"
        );
        assert_eq!(store.load_array_state().unwrap().admin_role, "none");
        let after_rev_status = build_logical_array_status_payload(&store, &active_ctx).unwrap();
        assert_eq!(after_rev_status["admin_role"], "none");
        assert_eq!(after_rev_status["admin_permissions"], json!([]));

        // 4. B P1-5: JCS-Lite production parsers reject duplicate keys and floating-point numbers
        let dup_topo_raw = format!(r#"{{"v":1,"domain_id":"{domain_id}","epoch":4,"epoch":99}}"#);
        assert_eq!(
            store
                .save_verified_domain_topology_json(&dup_topo_raw, Some(&root_pk), now_ms)
                .unwrap_err()
                .code,
            "DOMAIN_FIELD_INVALID"
        );
        let float_grant_raw = r#"{"v":1,"quota_bytes":1.5}"#;
        assert_eq!(
            store
                .save_verified_tenant_grant_cert_json(float_grant_raw, now_ms)
                .unwrap_err()
                .code,
            "DOMAIN_FIELD_INVALID"
        );
        let dup_kick_raw = r#"{"v":1,"target_uid":"u_11111111111111111111","target_uid":"u_22222222222222222222"}"#;
        assert_eq!(
            store
                .apply_verified_tenant_kick_notice_json(dup_kick_raw, &root_pk, Some(uid), now_ms)
                .unwrap_err()
                .code,
            "DOMAIN_FIELD_INVALID"
        );

        // 5. P0-4 & A P1-4 & A P1-6: Empty target_uid / delegation_id extractors return None;
        //    0x63 parses both `payload` and `data`; proxy envelope preserves HTTP 403/503; Chinese error text!
        let empty_kick_ev = parse_domain_event_frame_jcs(
            r#"{"event":"tenant_kicked","domain_id":"dom_10ba682c8ad13513","payload":{"target_uid":"  "},"created_at_ms":1}"#,
        )
        .unwrap();
        assert!(empty_kick_ev.extract_kick_target_uid().is_none());

        let legacy_data_ev = parse_domain_event_frame_jcs(
            r#"{"event":"delegation_revoked","domain_id":"dom_10ba682c8ad13513","data":{"delegation_id":"dlg_1234567890abcdef"}}"#,
        )
        .unwrap();
        assert_eq!(
            legacy_data_ev.extract_revoked_delegation_id(),
            Some("dlg_1234567890abcdef")
        );
        let empty_dlg_ev = parse_domain_event_frame_jcs(
            r#"{"event":"delegation_revoked","domain_id":"dom_10ba682c8ad13513","payload":{"delegation_id":""}}"#,
        )
        .unwrap();
        assert!(empty_dlg_ev.extract_revoked_delegation_id().is_none());

        let (admin_resp, _) =
            dispatch_local_array_http(&store, &active_ctx, "GET", "/api/v1/admin/domain/overview", None);
        assert_eq!(admin_resp.status, 503);
        let err_msg = admin_resp.body["error_message"].as_str().unwrap();
        assert!(
            !err_msg.contains("standalone desktop mode"),
            "error message must be localized Chinese, got: {err_msg}"
        );
        let proxy_env: Value = serde_json::from_str(&admin_resp.to_proxy_envelope_json_string()).unwrap();
        assert_eq!(proxy_env["http_status"], 503);
        assert_eq!(proxy_env["body"]["error_code"], "DOMAIN_NOT_INITIALIZED");

        store.close();
        let _ = fs::remove_dir_all(&dir);
    }
}
