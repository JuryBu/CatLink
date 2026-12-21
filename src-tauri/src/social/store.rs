use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::crypto::{
    bucket_for, canonical_dm_id, compute_item_digest, derive_account_identity, hex_to_array,
    protect_secret_bytes, unprotect_secret_bytes, xor_in_place, CardRelayEndpoint,
    DerivedAccountIdentity, DeviceCert,
};

pub const SOCIAL_RETENTION_MS: i64 = 14 * 24 * 3600 * 1000;

#[derive(Clone, Debug)]
pub struct StoredAccount {
    pub uid: String,
    pub master_seed: [u8; 32],
    pub ed25519_pk: String,
    pub x25519_pk: String,
    pub safety_code: String,
    pub device_id: String,
    pub device_ed25519_seed: [u8; 32],
    pub device_ed25519_pk: String,
    pub device_cert: DeviceCert,
    pub display_name: String,
    pub avatar_webp_b64: Option<String>,
    pub profile_ver: u32,
    pub role: String,
    pub allow_direct_add: bool,
    pub show_online_presence: bool,
    pub send_read_receipts: bool,
    pub min_card_ver: u32,
    pub card_ver: u32,
    pub account_cert_json: Option<String>,
    pub pending_admission_card_b64: Option<String>,
    pub pending_enroll_token: Option<String>,
    pub pending_recovery_enroll: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl StoredAccount {
    pub fn identity(&self) -> DerivedAccountIdentity {
        derive_account_identity(&self.master_seed)
    }

    pub fn peer_id(&self) -> String {
        format!("{}:{}", self.uid, self.device_id)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredFriend {
    pub entity_id: String,
    pub peer_uid: String,
    pub peer_ed25519_pk: String,
    pub peer_x25519_pk: String,
    pub safety_code: String,
    pub display_name: String,
    pub alias: Option<String>,
    pub avatar_webp_b64: Option<String>,
    pub profile_ver: u32,
    pub blocked: bool,
    pub muted: bool,
    pub pinned: bool,
    pub status: String, // "active" | "left" | "blocked"
    pub key_epoch: u64,
    pub dm_epoch_keys: BTreeMap<u64, String>,
    pub dm_grant_cert_json: Option<String>,
    pub read_until_ts_ms: i64,
    pub read_msg_id: Option<String>,
    pub peer_read_until_ts_ms: i64,
    pub unread_count: u32,
    pub last_message_at_ms: Option<i64>,
    pub last_preview: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredDevice {
    pub uid: String,
    pub device_id: String,
    pub device_ed25519_pk: String,
    pub label: String,
    pub platform: String,
    pub issued_at_ms: i64,
    pub last_seen_ms: i64,
    pub online: bool,
    pub revoked: bool,
    pub cert_json: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredRevokedDevice {
    pub uid: String,
    pub device_id: String,
    pub revoked_at_ms: i64,
    pub owner_sig_hex: Option<String>,
    pub recorded_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredMessage {
    pub msg_id: String,
    pub dedupe_key: String,
    pub entity_id: String,
    pub from_uid: String,
    pub from_peer: String,
    pub from_machine: String,
    pub origin_kind: String,
    pub is_self: bool,
    pub op: String,
    pub body: String,
    pub in_reply_to: Option<String>,
    pub reply_preview_json: Option<String>,
    pub sticker_json: Option<String>,
    pub attachments_json: Option<String>,
    pub meta_json: String,
    pub plain_sha256: String,
    pub key_epoch: u64,
    pub social_receipt: String,
    pub recalled: bool,
    pub created_at_ms: i64,
    pub local_seq: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredPendingEnvelope {
    pub msg_id: String,
    pub entity_id: String,
    pub from_uid: String,
    pub from_peer: String,
    pub key_epoch: u64,
    pub envelope_json: String,
    pub reason: String,
    pub retry_count: u32,
    pub created_at_ms: i64,
    pub last_attempt_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredRelay {
    pub node_id: String,
    pub host: String,
    pub port: u16,
    pub cert_sha256: String,
    pub sni: String,
    pub state: String,
    pub priority: u32,
    pub topology_epoch: u64,
    pub topology_ed25519_pk: Option<String>,
    pub updated_at_ms: i64,
}

impl StoredRelay {
    pub fn to_card_endpoint(&self) -> CardRelayEndpoint {
        CardRelayEndpoint {
            node_id: self.node_id.clone(),
            host: self.host.clone(),
            port: self.port,
            cert_sha256: self.cert_sha256.clone(),
            sni: self.sni.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredMediaCache {
    pub bundle_id: String,
    pub node_id: Option<String>,
    pub local_path: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    pub plain_sha256: String,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug)]
pub struct StoredMediaDescriptor {
    pub bundle_id: String,
    pub node_id: Option<String>,
    pub file_key: [u8; 32],
    pub base_nonce_hex: String,
    pub bundle_sha256: String,
    pub plain_sha256: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LocalRangeBucketSummary {
    pub bucket_id: i64,
    pub count: u64,
    pub xor_hex: String,
}

#[derive(Clone, Debug)]
pub struct LocalRangeSyncSummary {
    pub total_count: u64,
    pub total_xor_hex: String,
    pub buckets: Vec<LocalRangeBucketSummary>,
    pub existing_msg_ids: BTreeSet<String>,
    pub tombstones: Vec<(String, String, i64)>, // (kind, target_id, deleted_at_ms)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredSearchHit {
    pub msg_id: String,
    pub entity_id: String,
    pub body: String,
    pub sender_title: String,
    pub origin_kind: String,
    pub created_at_ms: i64,
    pub local_seq: i64,
}

pub struct SocialStore {
    db_path: PathBuf,
    conn: Mutex<Option<Connection>>,
}

fn escape_like_pattern(q: &str) -> String {
    let mut out = String::with_capacity(q.len() + 8);
    for ch in q.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

impl SocialStore {
    pub fn open(db_path: impl AsRef<Path>) -> Result<Self, String> {
        let db_path = db_path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create social db dir {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("failed to open social sqlite {}: {e}", db_path.display()))?;
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            "#,
        )
        .map_err(|e| format!("failed to configure social sqlite pragmas: {e}"))?;

        Self::init_schema(&conn)?;
        Ok(Self {
            db_path,
            conn: Mutex::new(Some(conn)),
        })
    }

    #[allow(dead_code)]
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn init_schema(conn: &Connection) -> Result<(), String> {
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS social_account (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                uid TEXT NOT NULL,
                master_seed_protected TEXT NOT NULL,
                ed25519_pk TEXT NOT NULL,
                x25519_pk TEXT NOT NULL,
                safety_code TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_ed25519_seed_protected TEXT NOT NULL,
                device_ed25519_pk TEXT NOT NULL,
                device_cert_json TEXT NOT NULL,
                display_name TEXT NOT NULL,
                avatar_webp_b64 TEXT,
                profile_ver INTEGER NOT NULL DEFAULT 1,
                role TEXT NOT NULL DEFAULT 'friend',
                allow_direct_add INTEGER NOT NULL DEFAULT 1,
                show_online_presence INTEGER NOT NULL DEFAULT 1,
                send_read_receipts INTEGER NOT NULL DEFAULT 1,
                min_card_ver INTEGER NOT NULL DEFAULT 1,
                card_ver INTEGER NOT NULL DEFAULT 1,
                account_cert_json TEXT,
                pending_admission_card_b64 TEXT,
                pending_enroll_token TEXT,
                pending_recovery_enroll INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS social_friends (
                entity_id TEXT PRIMARY KEY,
                peer_uid TEXT NOT NULL UNIQUE,
                peer_ed25519_pk TEXT NOT NULL,
                peer_x25519_pk TEXT NOT NULL,
                safety_code TEXT NOT NULL,
                display_name TEXT NOT NULL,
                alias TEXT,
                avatar_webp_b64 TEXT,
                profile_ver INTEGER NOT NULL DEFAULT 0,
                blocked INTEGER NOT NULL DEFAULT 0,
                muted INTEGER NOT NULL DEFAULT 0,
                pinned INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'active',
                key_epoch INTEGER NOT NULL DEFAULT 1,
                dm_epoch_keys_json TEXT NOT NULL DEFAULT '{}',
                dm_grant_cert_json TEXT,
                read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
                read_msg_id TEXT,
                peer_read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
                unread_count INTEGER NOT NULL DEFAULT 0,
                last_message_at_ms INTEGER,
                last_preview TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_social_friends_status ON social_friends(status, blocked);

            CREATE TABLE IF NOT EXISTS social_devices (
                uid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_ed25519_pk TEXT NOT NULL,
                label TEXT NOT NULL DEFAULT '',
                platform TEXT NOT NULL DEFAULT '',
                issued_at_ms INTEGER NOT NULL DEFAULT 0,
                last_seen_ms INTEGER NOT NULL DEFAULT 0,
                online INTEGER NOT NULL DEFAULT 0,
                revoked INTEGER NOT NULL DEFAULT 0,
                cert_json TEXT,
                updated_at_ms INTEGER NOT NULL,
                PRIMARY KEY (uid, device_id)
            );
            CREATE INDEX IF NOT EXISTS idx_social_devices_uid ON social_devices(uid);

            CREATE TABLE IF NOT EXISTS social_revoked_devices (
                uid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                revoked_at_ms INTEGER NOT NULL,
                owner_sig_hex TEXT,
                recorded_at_ms INTEGER NOT NULL,
                PRIMARY KEY (uid, device_id)
            );

            CREATE TABLE IF NOT EXISTS social_messages (
                local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
                msg_id TEXT NOT NULL UNIQUE,
                dedupe_key TEXT NOT NULL DEFAULT '',
                entity_id TEXT NOT NULL,
                from_uid TEXT NOT NULL,
                from_peer TEXT NOT NULL,
                from_machine TEXT NOT NULL DEFAULT '',
                origin_kind TEXT NOT NULL DEFAULT 'human_peer',
                is_self INTEGER NOT NULL DEFAULT 0,
                op TEXT NOT NULL DEFAULT 'dm_msg',
                body TEXT NOT NULL DEFAULT '',
                in_reply_to TEXT,
                reply_preview_json TEXT,
                sticker_json TEXT,
                attachments_json TEXT,
                meta_json TEXT NOT NULL DEFAULT '{}',
                plain_sha256 TEXT NOT NULL DEFAULT '',
                key_epoch INTEGER NOT NULL DEFAULT 1,
                social_receipt TEXT NOT NULL DEFAULT 'sent',
                recalled INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_social_messages_entity_ts
                ON social_messages(entity_id, created_at_ms DESC, local_seq DESC);
            CREATE INDEX IF NOT EXISTS idx_social_messages_dedupe
                ON social_messages(entity_id, from_uid, dedupe_key);
            CREATE INDEX IF NOT EXISTS idx_social_messages_body
                ON social_messages(body);

            CREATE TABLE IF NOT EXISTS social_pending_envelopes (
                msg_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                from_uid TEXT NOT NULL,
                from_peer TEXT NOT NULL,
                key_epoch INTEGER NOT NULL DEFAULT 1,
                envelope_json TEXT NOT NULL,
                reason TEXT NOT NULL,
                retry_count INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL,
                last_attempt_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_social_pending_entity
                ON social_pending_envelopes(entity_id, created_at_ms ASC);

            CREATE TABLE IF NOT EXISTS social_relays (
                node_id TEXT PRIMARY KEY,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                cert_sha256 TEXT NOT NULL,
                sni TEXT NOT NULL DEFAULT 'catrelay-v1.internal',
                state TEXT NOT NULL DEFAULT 'ACTIVE',
                priority INTEGER NOT NULL DEFAULT 100,
                topology_epoch INTEGER NOT NULL DEFAULT 0,
                topology_ed25519_pk TEXT,
                updated_at_ms INTEGER NOT NULL,
                source TEXT NOT NULL DEFAULT 'home'
            );

            CREATE TABLE IF NOT EXISTS social_tombstones (
                entity_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                target_id TEXT NOT NULL,
                deleted_at_ms INTEGER NOT NULL,
                PRIMARY KEY (entity_id, kind, target_id)
            );

            CREATE TABLE IF NOT EXISTS social_media_cache (
                bundle_id TEXT PRIMARY KEY,
                node_id TEXT,
                local_path TEXT NOT NULL,
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                plain_sha256 TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS social_media_descriptors (
                bundle_id TEXT PRIMARY KEY,
                node_id TEXT,
                file_key_protected TEXT NOT NULL,
                base_nonce_hex TEXT NOT NULL,
                bundle_sha256 TEXT NOT NULL,
                plain_sha256 TEXT NOT NULL,
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS social_envelope_digests (
                msg_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                plain_sha256 TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                recorded_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_social_env_digests_entity_ts
                ON social_envelope_digests(entity_id, created_at_ms DESC);
            "#,
        )
        .map_err(|e| format!("failed to initialize social sqlite schema: {e}"))?;
        // Idempotent migration: tag home vs external friend_card relays so authoritative home
        // topology pruning never deletes external federated friend relays.
        let _ = conn.execute(
            "ALTER TABLE social_relays ADD COLUMN source TEXT NOT NULL DEFAULT 'home'",
            [],
        );
        Ok(())
    }

    fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| "social store mutex poisoned".to_string())?;
        let Some(ref conn) = *guard else {
            return Err("social store already closed".to_string());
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

    // ---- Account ----

    pub fn load_account(&self) -> Result<Option<StoredAccount>, String> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    r#"
                    SELECT
                        uid, master_seed_protected, ed25519_pk, x25519_pk, safety_code,
                        device_id, device_ed25519_seed_protected, device_ed25519_pk, device_cert_json,
                        display_name, avatar_webp_b64, profile_ver, role,
                        allow_direct_add, show_online_presence, send_read_receipts,
                        min_card_ver, card_ver, account_cert_json,
                        pending_admission_card_b64, pending_enroll_token, pending_recovery_enroll,
                        created_at_ms, updated_at_ms
                    FROM social_account WHERE id = 1
                    "#,
                    [],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, String>(9)?,
                            r.get::<_, Option<String>>(10)?,
                            r.get::<_, u32>(11)?,
                            r.get::<_, String>(12)?,
                            r.get::<_, i64>(13)? != 0,
                            r.get::<_, i64>(14)? != 0,
                            r.get::<_, i64>(15)? != 0,
                            r.get::<_, u32>(16)?,
                            r.get::<_, u32>(17)?,
                            r.get::<_, Option<String>>(18)?,
                            r.get::<_, Option<String>>(19)?,
                            r.get::<_, Option<String>>(20)?,
                            r.get::<_, i64>(21)? != 0,
                            r.get::<_, i64>(22)?,
                            r.get::<_, i64>(23)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("load social_account failed: {e}"))?;

            let Some(row) = row else {
                return Ok(None);
            };
            let master_bytes = unprotect_secret_bytes(&row.1)?;
            if master_bytes.len() != 32 {
                return Err("stored master_seed length invalid".to_string());
            }
            let mut master_seed = [0u8; 32];
            master_seed.copy_from_slice(&master_bytes);

            let dev_bytes = unprotect_secret_bytes(&row.6)?;
            if dev_bytes.len() != 32 {
                return Err("stored device_ed25519_seed length invalid".to_string());
            }
            let mut device_ed25519_seed = [0u8; 32];
            device_ed25519_seed.copy_from_slice(&dev_bytes);

            let device_cert: DeviceCert = serde_json::from_str(&row.8)
                .map_err(|e| format!("corrupt stored device_cert_json: {e}"))?;

            Ok(Some(StoredAccount {
                uid: row.0,
                master_seed,
                ed25519_pk: row.2,
                x25519_pk: row.3,
                safety_code: row.4,
                device_id: row.5,
                device_ed25519_seed,
                device_ed25519_pk: row.7,
                device_cert,
                display_name: row.9,
                avatar_webp_b64: row.10,
                profile_ver: row.11,
                role: row.12,
                allow_direct_add: row.13,
                show_online_presence: row.14,
                send_read_receipts: row.15,
                min_card_ver: row.16,
                card_ver: row.17,
                account_cert_json: row.18,
                pending_admission_card_b64: row.19,
                pending_enroll_token: row.20,
                pending_recovery_enroll: row.21,
                created_at_ms: row.22,
                updated_at_ms: row.23,
            }))
        })
    }

    pub fn save_account(&self, acct: &StoredAccount) -> Result<(), String> {
        let master_prot = protect_secret_bytes(&acct.master_seed)?;
        let dev_prot = protect_secret_bytes(&acct.device_ed25519_seed)?;
        let cert_json = serde_json::to_string(&acct.device_cert)
            .map_err(|e| format!("serialize device_cert failed: {e}"))?;
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO social_account (
                    id, uid, master_seed_protected, ed25519_pk, x25519_pk, safety_code,
                    device_id, device_ed25519_seed_protected, device_ed25519_pk, device_cert_json,
                    display_name, avatar_webp_b64, profile_ver, role,
                    allow_direct_add, show_online_presence, send_read_receipts,
                    min_card_ver, card_ver, account_cert_json,
                    pending_admission_card_b64, pending_enroll_token, pending_recovery_enroll,
                    created_at_ms, updated_at_ms
                ) VALUES (
                    1, ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9,
                    ?10, ?11, ?12, ?13,
                    ?14, ?15, ?16,
                    ?17, ?18, ?19,
                    ?20, ?21, ?22,
                    ?23, ?24
                )
                ON CONFLICT(id) DO UPDATE SET
                    uid = excluded.uid,
                    master_seed_protected = excluded.master_seed_protected,
                    ed25519_pk = excluded.ed25519_pk,
                    x25519_pk = excluded.x25519_pk,
                    safety_code = excluded.safety_code,
                    device_id = excluded.device_id,
                    device_ed25519_seed_protected = excluded.device_ed25519_seed_protected,
                    device_ed25519_pk = excluded.device_ed25519_pk,
                    device_cert_json = excluded.device_cert_json,
                    display_name = excluded.display_name,
                    avatar_webp_b64 = excluded.avatar_webp_b64,
                    profile_ver = excluded.profile_ver,
                    role = excluded.role,
                    allow_direct_add = excluded.allow_direct_add,
                    show_online_presence = excluded.show_online_presence,
                    send_read_receipts = excluded.send_read_receipts,
                    min_card_ver = excluded.min_card_ver,
                    card_ver = excluded.card_ver,
                    account_cert_json = excluded.account_cert_json,
                    pending_admission_card_b64 = excluded.pending_admission_card_b64,
                    pending_enroll_token = excluded.pending_enroll_token,
                    pending_recovery_enroll = excluded.pending_recovery_enroll,
                    created_at_ms = excluded.created_at_ms,
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    acct.uid,
                    master_prot,
                    acct.ed25519_pk,
                    acct.x25519_pk,
                    acct.safety_code,
                    acct.device_id,
                    dev_prot,
                    acct.device_ed25519_pk,
                    cert_json,
                    acct.display_name,
                    acct.avatar_webp_b64,
                    acct.profile_ver,
                    acct.role,
                    if acct.allow_direct_add { 1i64 } else { 0i64 },
                    if acct.show_online_presence { 1i64 } else { 0i64 },
                    if acct.send_read_receipts { 1i64 } else { 0i64 },
                    acct.min_card_ver,
                    acct.card_ver,
                    acct.account_cert_json,
                    acct.pending_admission_card_b64,
                    acct.pending_enroll_token,
                    if acct.pending_recovery_enroll { 1i64 } else { 0i64 },
                    acct.created_at_ms,
                    acct.updated_at_ms,
                ],
            )
            .map_err(|e| format!("save social_account failed: {e}"))?;
            Ok(())
        })
    }

    pub fn update_account_auth_artifacts(
        &self,
        role: Option<&str>,
        account_cert_json: Option<&str>,
        clear_pending_onboarding: bool,
        now_ms: i64,
    ) -> Result<(), String> {
        self.with_conn(|conn| {
            if let Some(r) = role {
                conn.execute(
                    "UPDATE social_account SET role = ?1, updated_at_ms = ?2 WHERE id = 1",
                    params![r, now_ms],
                )
                .map_err(|e| format!("update account role failed: {e}"))?;
            }
            if let Some(cert) = account_cert_json {
                conn.execute(
                    "UPDATE social_account SET account_cert_json = ?1, updated_at_ms = ?2 WHERE id = 1",
                    params![cert, now_ms],
                )
                .map_err(|e| format!("update account_cert failed: {e}"))?;
            }
            if clear_pending_onboarding {
                conn.execute(
                    r#"
                    UPDATE social_account
                    SET pending_admission_card_b64 = NULL,
                        pending_enroll_token = NULL,
                        pending_recovery_enroll = 0,
                        updated_at_ms = ?1
                    WHERE id = 1
                    "#,
                    params![now_ms],
                )
                .map_err(|e| format!("clear pending onboarding failed: {e}"))?;
            }
            Ok(())
        })
    }

    // ---- Friends ----

    fn encode_dm_epoch_keys(keys: &BTreeMap<u64, String>) -> Result<String, String> {
        let json_bytes = serde_json::to_vec(keys)
            .map_err(|e| format!("serialize dm_epoch_keys failed: {e}"))?;
        protect_secret_bytes(&json_bytes)
    }

    fn decode_dm_epoch_keys(raw: &str) -> Result<BTreeMap<u64, String>, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "{}" {
            return Ok(BTreeMap::new());
        }
        #[cfg(not(target_os = "windows"))]
        if trimmed.starts_with('{') {
            return serde_json::from_str::<BTreeMap<u64, String>>(trimmed)
                .map_err(|e| format!("decode legacy dm_epoch_keys failed: {e}"));
        }
        let plain = unprotect_secret_bytes(trimmed)?;
        serde_json::from_slice::<BTreeMap<u64, String>>(&plain)
            .map_err(|e| format!("decode protected dm_epoch_keys failed: {e}"))
    }

    fn map_friend_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredFriend> {
        let keys_raw: String = r.get(14)?;
        let dm_epoch_keys = Self::decode_dm_epoch_keys(&keys_raw).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                14,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?;
        Ok(StoredFriend {
            entity_id: r.get(0)?,
            peer_uid: r.get(1)?,
            peer_ed25519_pk: r.get(2)?,
            peer_x25519_pk: r.get(3)?,
            safety_code: r.get(4)?,
            display_name: r.get(5)?,
            alias: r.get(6)?,
            avatar_webp_b64: r.get(7)?,
            profile_ver: r.get(8)?,
            blocked: r.get::<_, i64>(9)? != 0,
            muted: r.get::<_, i64>(10)? != 0,
            pinned: r.get::<_, i64>(11)? != 0,
            status: r.get(12)?,
            key_epoch: r.get::<_, i64>(13)?.max(1) as u64,
            dm_epoch_keys,
            dm_grant_cert_json: r.get(15)?,
            read_until_ts_ms: r.get(16)?,
            read_msg_id: r.get(17)?,
            peer_read_until_ts_ms: r.get(18)?,
            unread_count: r.get::<_, i64>(19)?.max(0) as u32,
            last_message_at_ms: r.get(20)?,
            last_preview: r.get(21)?,
            created_at_ms: r.get(22)?,
            updated_at_ms: r.get(23)?,
        })
    }

    pub fn upsert_friend(&self, self_uid: &str, friend: &StoredFriend) -> Result<(), String> {
        let expected_id = canonical_dm_id(self_uid, &friend.peer_uid)?;
        if friend.entity_id != expected_id {
            return Err(format!(
                "non-canonical friend entity_id '{}', expected '{}'",
                friend.entity_id, expected_id
            ));
        }
        let keys_protected = Self::encode_dm_epoch_keys(&friend.dm_epoch_keys)?;
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO social_friends (
                    entity_id, peer_uid, peer_ed25519_pk, peer_x25519_pk, safety_code,
                    display_name, alias, avatar_webp_b64, profile_ver,
                    blocked, muted, pinned, status, key_epoch, dm_epoch_keys_json,
                    dm_grant_cert_json, read_until_ts_ms, read_msg_id, peer_read_until_ts_ms,
                    unread_count, last_message_at_ms, last_preview, created_at_ms, updated_at_ms
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9,
                    ?10, ?11, ?12, ?13, ?14, ?15,
                    ?16, ?17, ?18, ?19,
                    ?20, ?21, ?22, ?23, ?24
                )
                ON CONFLICT(entity_id) DO UPDATE SET
                    peer_ed25519_pk = CASE WHEN excluded.peer_ed25519_pk != '' THEN excluded.peer_ed25519_pk ELSE social_friends.peer_ed25519_pk END,
                    peer_x25519_pk = CASE WHEN excluded.peer_x25519_pk != '' THEN excluded.peer_x25519_pk ELSE social_friends.peer_x25519_pk END,
                    safety_code = CASE WHEN excluded.safety_code != '' THEN excluded.safety_code ELSE social_friends.safety_code END,
                    display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE social_friends.display_name END,
                    alias = COALESCE(excluded.alias, social_friends.alias),
                    avatar_webp_b64 = COALESCE(excluded.avatar_webp_b64, social_friends.avatar_webp_b64),
                    profile_ver = MAX(social_friends.profile_ver, excluded.profile_ver),
                    blocked = excluded.blocked,
                    muted = excluded.muted,
                    pinned = excluded.pinned,
                    status = excluded.status,
                    key_epoch = MAX(social_friends.key_epoch, excluded.key_epoch),
                    dm_epoch_keys_json = excluded.dm_epoch_keys_json,
                    dm_grant_cert_json = COALESCE(excluded.dm_grant_cert_json, social_friends.dm_grant_cert_json),
                    read_until_ts_ms = MAX(social_friends.read_until_ts_ms, excluded.read_until_ts_ms),
                    read_msg_id = COALESCE(excluded.read_msg_id, social_friends.read_msg_id),
                    peer_read_until_ts_ms = MAX(social_friends.peer_read_until_ts_ms, excluded.peer_read_until_ts_ms),
                    unread_count = excluded.unread_count,
                    last_message_at_ms = COALESCE(excluded.last_message_at_ms, social_friends.last_message_at_ms),
                    last_preview = COALESCE(excluded.last_preview, social_friends.last_preview),
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    friend.entity_id,
                    friend.peer_uid,
                    friend.peer_ed25519_pk,
                    friend.peer_x25519_pk,
                    friend.safety_code,
                    friend.display_name,
                    friend.alias,
                    friend.avatar_webp_b64,
                    friend.profile_ver,
                    if friend.blocked { 1i64 } else { 0i64 },
                    if friend.muted { 1i64 } else { 0i64 },
                    if friend.pinned { 1i64 } else { 0i64 },
                    friend.status,
                    friend.key_epoch as i64,
                    keys_protected,
                    friend.dm_grant_cert_json,
                    friend.read_until_ts_ms,
                    friend.read_msg_id,
                    friend.peer_read_until_ts_ms,
                    friend.unread_count as i64,
                    friend.last_message_at_ms,
                    friend.last_preview,
                    friend.created_at_ms,
                    friend.updated_at_ms,
                ],
            )
            .map_err(|e| format!("upsert social_friends failed: {e}"))?;
            Ok(())
        })
    }

    pub fn list_friends(&self, include_blocked: bool) -> Result<Vec<StoredFriend>, String> {
        self.with_conn(|conn| {
            let sql = if include_blocked {
                r#"
                SELECT
                    entity_id, peer_uid, peer_ed25519_pk, peer_x25519_pk, safety_code,
                    display_name, alias, avatar_webp_b64, profile_ver,
                    blocked, muted, pinned, status, key_epoch, dm_epoch_keys_json,
                    dm_grant_cert_json, read_until_ts_ms, read_msg_id, peer_read_until_ts_ms,
                    unread_count, last_message_at_ms, last_preview, created_at_ms, updated_at_ms
                FROM social_friends
                WHERE status != 'left'
                ORDER BY pinned DESC, COALESCE(last_message_at_ms, updated_at_ms) DESC
                "#
            } else {
                r#"
                SELECT
                    entity_id, peer_uid, peer_ed25519_pk, peer_x25519_pk, safety_code,
                    display_name, alias, avatar_webp_b64, profile_ver,
                    blocked, muted, pinned, status, key_epoch, dm_epoch_keys_json,
                    dm_grant_cert_json, read_until_ts_ms, read_msg_id, peer_read_until_ts_ms,
                    unread_count, last_message_at_ms, last_preview, created_at_ms, updated_at_ms
                FROM social_friends
                WHERE status != 'left' AND blocked = 0
                ORDER BY pinned DESC, COALESCE(last_message_at_ms, updated_at_ms) DESC
                "#
            };
            let mut stmt = conn
                .prepare(sql)
                .map_err(|e| format!("prepare list_friends failed: {e}"))?;
            let rows = stmt
                .query_map([], Self::map_friend_row)
                .map_err(|e| format!("query list_friends failed: {e}"))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("read friend row failed: {e}"))?);
            }
            Ok(out)
        })
    }

    pub fn get_friend_by_entity(&self, entity_id: &str) -> Result<Option<StoredFriend>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                r#"
                SELECT
                    entity_id, peer_uid, peer_ed25519_pk, peer_x25519_pk, safety_code,
                    display_name, alias, avatar_webp_b64, profile_ver,
                    blocked, muted, pinned, status, key_epoch, dm_epoch_keys_json,
                    dm_grant_cert_json, read_until_ts_ms, read_msg_id, peer_read_until_ts_ms,
                    unread_count, last_message_at_ms, last_preview, created_at_ms, updated_at_ms
                FROM social_friends WHERE entity_id = ?1
                "#,
                params![entity_id],
                Self::map_friend_row,
            )
            .optional()
            .map_err(|e| format!("get_friend_by_entity failed: {e}"))
        })
    }

    pub fn get_friend_by_uid(&self, peer_uid: &str) -> Result<Option<StoredFriend>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                r#"
                SELECT
                    entity_id, peer_uid, peer_ed25519_pk, peer_x25519_pk, safety_code,
                    display_name, alias, avatar_webp_b64, profile_ver,
                    blocked, muted, pinned, status, key_epoch, dm_epoch_keys_json,
                    dm_grant_cert_json, read_until_ts_ms, read_msg_id, peer_read_until_ts_ms,
                    unread_count, last_message_at_ms, last_preview, created_at_ms, updated_at_ms
                FROM social_friends WHERE peer_uid = ?1
                "#,
                params![peer_uid],
                Self::map_friend_row,
            )
            .optional()
            .map_err(|e| format!("get_friend_by_uid failed: {e}"))
        })
    }

    pub fn update_friend_alias(
        &self,
        peer_uid: &str,
        alias: Option<&str>,
        now_ms: i64,
    ) -> Result<StoredFriend, String> {
        let clean = alias
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.with_conn(|conn| {
            let n = conn
                .execute(
                    "UPDATE social_friends SET alias = ?1, updated_at_ms = ?2 WHERE peer_uid = ?3",
                    params![clean, now_ms, peer_uid],
                )
                .map_err(|e| format!("update_friend_alias failed: {e}"))?;
            if n == 0 {
                return Err(format!("friend not found: {peer_uid}"));
            }
            Ok(())
        })?;
        self.get_friend_by_uid(peer_uid)?
            .ok_or_else(|| format!("friend not found after update: {peer_uid}"))
    }

    pub fn set_friend_blocked(
        &self,
        peer_uid: &str,
        blocked: bool,
        now_ms: i64,
    ) -> Result<Option<StoredFriend>, String> {
        self.with_conn(|conn| {
            let next_status = if blocked { "blocked" } else { "active" };
            conn.execute(
                "UPDATE social_friends SET blocked = ?1, status = CASE WHEN status = 'left' THEN 'left' ELSE ?2 END, updated_at_ms = ?3 WHERE peer_uid = ?4",
                params![if blocked { 1i64 } else { 0i64 }, next_status, now_ms, peer_uid],
            )
            .map_err(|e| format!("set_friend_blocked failed: {e}"))?;
            Ok(())
        })?;
        self.get_friend_by_uid(peer_uid)
    }

    pub fn set_friend_removed(
        &self,
        peer_uid: &str,
        now_ms: i64,
    ) -> Result<Option<StoredFriend>, String> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE social_friends SET status = 'left', updated_at_ms = ?1 WHERE peer_uid = ?2",
                params![now_ms, peer_uid],
            )
            .map_err(|e| format!("set_friend_removed failed: {e}"))?;
            Ok(())
        })?;
        self.get_friend_by_uid(peer_uid)
    }

    pub fn update_friend_pref(
        &self,
        entity_id: &str,
        muted: Option<bool>,
        pinned: Option<bool>,
        now_ms: i64,
    ) -> Result<Option<StoredFriend>, String> {
        self.with_conn(|conn| {
            if let Some(m) = muted {
                conn.execute(
                    "UPDATE social_friends SET muted = ?1, updated_at_ms = ?2 WHERE entity_id = ?3",
                    params![if m { 1i64 } else { 0i64 }, now_ms, entity_id],
                )
                .map_err(|e| format!("update_friend_pref(muted) failed: {e}"))?;
            }
            if let Some(p) = pinned {
                conn.execute(
                    "UPDATE social_friends SET pinned = ?1, updated_at_ms = ?2 WHERE entity_id = ?3",
                    params![if p { 1i64 } else { 0i64 }, now_ms, entity_id],
                )
                .map_err(|e| format!("update_friend_pref(pinned) failed: {e}"))?;
            }
            Ok(())
        })?;
        self.get_friend_by_entity(entity_id)
    }

    pub fn update_friend_profile_card(
        &self,
        peer_uid: &str,
        profile_ver: u32,
        display_name: Option<&str>,
        avatar_webp_b64: Option<&str>,
        now_ms: i64,
    ) -> Result<Option<StoredFriend>, String> {
        let Some(existing) = self.get_friend_by_uid(peer_uid)? else {
            return Ok(None);
        };
        if profile_ver < existing.profile_ver {
            return Ok(Some(existing));
        }
        let next_name = display_name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.display_name);
        let next_avatar = avatar_webp_b64
            .map(|s| s.to_string())
            .or(existing.avatar_webp_b64);
        self.with_conn(|conn| {
            conn.execute(
                r#"
                UPDATE social_friends
                SET display_name = ?1, avatar_webp_b64 = ?2, profile_ver = ?3, updated_at_ms = ?4
                WHERE peer_uid = ?5
                "#,
                params![next_name, next_avatar, profile_ver, now_ms, peer_uid],
            )
            .map_err(|e| format!("update_friend_profile_card failed: {e}"))?;
            Ok(())
        })?;
        self.get_friend_by_uid(peer_uid)
    }

    pub fn save_friend_epoch_key(
        &self,
        entity_id: &str,
        new_epoch: u64,
        epoch_key: &[u8; 32],
        now_ms: i64,
    ) -> Result<(), String> {
        let Some(mut friend) = self.get_friend_by_entity(entity_id)? else {
            return Err(format!("friend room not found: {entity_id}"));
        };
        friend
            .dm_epoch_keys
            .insert(new_epoch, hex::encode(epoch_key));
        let next_epoch = friend.key_epoch.max(new_epoch);
        let keys_protected = Self::encode_dm_epoch_keys(&friend.dm_epoch_keys)?;
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE social_friends SET key_epoch = ?1, dm_epoch_keys_json = ?2, updated_at_ms = ?3 WHERE entity_id = ?4",
                params![next_epoch as i64, keys_protected, now_ms, entity_id],
            )
            .map_err(|e| format!("save_friend_epoch_key failed: {e}"))?;
            Ok(())
        })
    }

    pub fn mark_friend_read(
        &self,
        entity_id: &str,
        read_until_ts_ms: i64,
        read_msg_id: Option<&str>,
        now_ms: i64,
    ) -> Result<u32, String> {
        self.with_conn(|conn| {
            let cur_ts: i64 = conn
                .query_row(
                    "SELECT read_until_ts_ms FROM social_friends WHERE entity_id = ?1",
                    params![entity_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("read current cursor failed: {e}"))?
                .unwrap_or(0);
            let effective_ts = cur_ts.max(read_until_ts_ms);
            let unread: i64 = conn
                .query_row(
                    r#"
                    SELECT COUNT(*) FROM social_messages
                    WHERE entity_id = ?1 AND is_self = 0 AND recalled = 0 AND created_at_ms > ?2
                    "#,
                    params![entity_id, effective_ts],
                    |r| r.get(0),
                )
                .map_err(|e| format!("recount unread failed: {e}"))?;
            conn.execute(
                r#"
                UPDATE social_friends
                SET read_until_ts_ms = ?1,
                    read_msg_id = COALESCE(?2, read_msg_id),
                    unread_count = ?3,
                    updated_at_ms = ?4
                WHERE entity_id = ?5
                "#,
                params![effective_ts, read_msg_id, unread, now_ms, entity_id],
            )
            .map_err(|e| format!("mark_friend_read failed: {e}"))?;
            Ok(unread.max(0) as u32)
        })
    }

    pub fn update_peer_read_receipt(
        &self,
        entity_id: &str,
        peer_read_until_ts_ms: i64,
        now_ms: i64,
    ) -> Result<usize, String> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE social_friends SET peer_read_until_ts_ms = MAX(peer_read_until_ts_ms, ?1), updated_at_ms = ?2 WHERE entity_id = ?3",
                params![peer_read_until_ts_ms, now_ms, entity_id],
            )
            .map_err(|e| format!("update peer_read_until_ts_ms failed: {e}"))?;
            let changed = conn
                .execute(
                    r#"
                    UPDATE social_messages
                    SET social_receipt = 'read', updated_at_ms = ?1
                    WHERE entity_id = ?2
                      AND is_self = 1
                      AND created_at_ms <= ?3
                      AND social_receipt IN ('sending', 'sent', 'delivered')
                    "#,
                    params![now_ms, entity_id, peer_read_until_ts_ms],
                )
                .map_err(|e| format!("update messages read receipt failed: {e}"))?;
            Ok(changed)
        })
    }

    // ---- Devices & Revocations ----

    pub fn upsert_device(&self, dev: &StoredDevice) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO social_devices (
                    uid, device_id, device_ed25519_pk, label, platform,
                    issued_at_ms, last_seen_ms, online, revoked, cert_json, updated_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                ON CONFLICT(uid, device_id) DO UPDATE SET
                    device_ed25519_pk = CASE WHEN excluded.device_ed25519_pk != '' THEN excluded.device_ed25519_pk ELSE social_devices.device_ed25519_pk END,
                    label = CASE WHEN excluded.label != '' THEN excluded.label ELSE social_devices.label END,
                    platform = CASE WHEN excluded.platform != '' THEN excluded.platform ELSE social_devices.platform END,
                    issued_at_ms = MAX(social_devices.issued_at_ms, excluded.issued_at_ms),
                    last_seen_ms = MAX(social_devices.last_seen_ms, excluded.last_seen_ms),
                    online = excluded.online,
                    revoked = MAX(social_devices.revoked, excluded.revoked),
                    cert_json = COALESCE(excluded.cert_json, social_devices.cert_json),
                    updated_at_ms = excluded.updated_at_ms
                "#,
                params![
                    dev.uid,
                    dev.device_id,
                    dev.device_ed25519_pk,
                    dev.label,
                    dev.platform,
                    dev.issued_at_ms,
                    dev.last_seen_ms,
                    if dev.online { 1i64 } else { 0i64 },
                    if dev.revoked { 1i64 } else { 0i64 },
                    dev.cert_json,
                    dev.updated_at_ms,
                ],
            )
            .map_err(|e| format!("upsert_device failed: {e}"))?;
            Ok(())
        })
    }

    pub fn list_devices(&self, uid: &str) -> Result<Vec<StoredDevice>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT uid, device_id, device_ed25519_pk, label, platform,
                           issued_at_ms, last_seen_ms, online, revoked, cert_json, updated_at_ms
                    FROM social_devices WHERE uid = ?1
                    ORDER BY revoked ASC, last_seen_ms DESC
                    "#,
                )
                .map_err(|e| format!("prepare list_devices failed: {e}"))?;
            let rows = stmt
                .query_map(params![uid], |r| {
                    Ok(StoredDevice {
                        uid: r.get(0)?,
                        device_id: r.get(1)?,
                        device_ed25519_pk: r.get(2)?,
                        label: r.get(3)?,
                        platform: r.get(4)?,
                        issued_at_ms: r.get(5)?,
                        last_seen_ms: r.get(6)?,
                        online: r.get::<_, i64>(7)? != 0,
                        revoked: r.get::<_, i64>(8)? != 0,
                        cert_json: r.get(9)?,
                        updated_at_ms: r.get(10)?,
                    })
                })
                .map_err(|e| format!("query list_devices failed: {e}"))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("read device row failed: {e}"))?);
            }
            Ok(out)
        })
    }

    pub fn get_device(&self, uid: &str, device_id: &str) -> Result<Option<StoredDevice>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                r#"
                SELECT uid, device_id, device_ed25519_pk, label, platform,
                       issued_at_ms, last_seen_ms, online, revoked, cert_json, updated_at_ms
                FROM social_devices WHERE uid = ?1 AND device_id = ?2
                "#,
                params![uid, device_id],
                |r| {
                    Ok(StoredDevice {
                        uid: r.get(0)?,
                        device_id: r.get(1)?,
                        device_ed25519_pk: r.get(2)?,
                        label: r.get(3)?,
                        platform: r.get(4)?,
                        issued_at_ms: r.get(5)?,
                        last_seen_ms: r.get(6)?,
                        online: r.get::<_, i64>(7)? != 0,
                        revoked: r.get::<_, i64>(8)? != 0,
                        cert_json: r.get(9)?,
                        updated_at_ms: r.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("get_device failed: {e}"))
        })
    }

    pub fn record_revoked_device(&self, rev: &StoredRevokedDevice) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO social_revoked_devices (uid, device_id, revoked_at_ms, owner_sig_hex, recorded_at_ms)
                VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(uid, device_id) DO UPDATE SET
                    revoked_at_ms = MIN(social_revoked_devices.revoked_at_ms, excluded.revoked_at_ms),
                    owner_sig_hex = COALESCE(excluded.owner_sig_hex, social_revoked_devices.owner_sig_hex),
                    recorded_at_ms = excluded.recorded_at_ms
                "#,
                params![
                    rev.uid,
                    rev.device_id,
                    rev.revoked_at_ms,
                    rev.owner_sig_hex,
                    rev.recorded_at_ms,
                ],
            )
            .map_err(|e| format!("record_revoked_device failed: {e}"))?;
            let _ = conn.execute(
                "UPDATE social_devices SET revoked = 1, online = 0, updated_at_ms = ?1 WHERE uid = ?2 AND device_id = ?3",
                params![rev.recorded_at_ms, rev.uid, rev.device_id],
            );
            Ok(())
        })
    }

    pub fn is_device_revoked(&self, uid: &str, device_id: &str) -> Result<bool, String> {
        self.with_conn(|conn| {
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM social_revoked_devices WHERE uid = ?1 AND device_id = ?2",
                    params![uid, device_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("is_device_revoked failed: {e}"))?;
            Ok(exists.is_some())
        })
    }

    // ---- Messages & Search ----

    fn map_message_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredMessage> {
        Ok(StoredMessage {
            local_seq: r.get(0)?,
            msg_id: r.get(1)?,
            dedupe_key: r.get(2)?,
            entity_id: r.get(3)?,
            from_uid: r.get(4)?,
            from_peer: r.get(5)?,
            from_machine: r.get(6)?,
            origin_kind: r.get(7)?,
            is_self: r.get::<_, i64>(8)? != 0,
            op: r.get(9)?,
            body: r.get(10)?,
            in_reply_to: r.get(11)?,
            reply_preview_json: r.get(12)?,
            sticker_json: r.get(13)?,
            attachments_json: r.get(14)?,
            meta_json: r.get(15)?,
            plain_sha256: r.get(16)?,
            key_epoch: r.get::<_, i64>(17)?.max(1) as u64,
            social_receipt: r.get(18)?,
            recalled: r.get::<_, i64>(19)? != 0,
            created_at_ms: r.get(20)?,
            updated_at_ms: r.get(21)?,
        })
    }

    pub fn insert_message(&self, msg: &StoredMessage) -> Result<(bool, StoredMessage), String> {
        self.with_conn(|conn| {
            // Check duplicate by msg_id or (entity_id, from_uid, dedupe_key)
            if let Some(existing) = conn
                .query_row(
                    r#"
                    SELECT local_seq, msg_id, dedupe_key, entity_id, from_uid, from_peer,
                           from_machine, origin_kind, is_self, op, body, in_reply_to,
                           reply_preview_json, sticker_json, attachments_json, meta_json,
                           plain_sha256, key_epoch, social_receipt, recalled, created_at_ms, updated_at_ms
                    FROM social_messages WHERE msg_id = ?1
                    "#,
                    params![msg.msg_id],
                    Self::map_message_row,
                )
                .optional()
                .map_err(|e| format!("check duplicate msg_id failed: {e}"))?
            {
                return Ok((false, existing));
            }
            if !msg.dedupe_key.is_empty() {
                if let Some(existing) = conn
                    .query_row(
                        r#"
                        SELECT local_seq, msg_id, dedupe_key, entity_id, from_uid, from_peer,
                               from_machine, origin_kind, is_self, op, body, in_reply_to,
                               reply_preview_json, sticker_json, attachments_json, meta_json,
                               plain_sha256, key_epoch, social_receipt, recalled, created_at_ms, updated_at_ms
                        FROM social_messages
                        WHERE entity_id = ?1 AND from_uid = ?2 AND dedupe_key = ?3
                        LIMIT 1
                        "#,
                        params![msg.entity_id, msg.from_uid, msg.dedupe_key],
                        Self::map_message_row,
                    )
                    .optional()
                    .map_err(|e| format!("check dedupe_key failed: {e}"))?
                {
                    return Ok((false, existing));
                }
            }

            conn.execute(
                r#"
                INSERT INTO social_messages (
                    msg_id, dedupe_key, entity_id, from_uid, from_peer, from_machine,
                    origin_kind, is_self, op, body, in_reply_to, reply_preview_json,
                    sticker_json, attachments_json, meta_json, plain_sha256, key_epoch,
                    social_receipt, recalled, created_at_ms, updated_at_ms
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9, ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16, ?17,
                    ?18, ?19, ?20, ?21
                )
                "#,
                params![
                    msg.msg_id,
                    msg.dedupe_key,
                    msg.entity_id,
                    msg.from_uid,
                    msg.from_peer,
                    msg.from_machine,
                    msg.origin_kind,
                    if msg.is_self { 1i64 } else { 0i64 },
                    msg.op,
                    msg.body,
                    msg.in_reply_to,
                    msg.reply_preview_json,
                    msg.sticker_json,
                    msg.attachments_json,
                    msg.meta_json,
                    msg.plain_sha256,
                    msg.key_epoch as i64,
                    msg.social_receipt,
                    if msg.recalled { 1i64 } else { 0i64 },
                    msg.created_at_ms,
                    msg.updated_at_ms,
                ],
            )
            .map_err(|e| format!("insert social_messages failed: {e}"))?;
            let seq = conn.last_insert_rowid();

            // Update friend summary & unread counter
            let preview_text = if !msg.body.trim().is_empty() {
                msg.body.chars().take(80).collect::<String>()
            } else if msg.sticker_json.is_some() {
                "[表情]".to_string()
            } else if msg.attachments_json.is_some() {
                "[附件]".to_string()
            } else {
                String::new()
            };
            let friend_read_ts: Option<i64> = conn
                .query_row(
                    "SELECT read_until_ts_ms FROM social_friends WHERE entity_id = ?1",
                    params![msg.entity_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("lookup friend read_until failed: {e}"))?;
            if let Some(read_ts) = friend_read_ts {
                let inc_unread = if !msg.is_self && !msg.recalled && msg.created_at_ms > read_ts {
                    1i64
                } else {
                    0i64
                };
                conn.execute(
                    r#"
                    UPDATE social_friends
                    SET last_message_at_ms = CASE
                            WHEN last_message_at_ms IS NULL OR ?1 >= last_message_at_ms THEN ?1
                            ELSE last_message_at_ms
                        END,
                        last_preview = CASE
                            WHEN last_message_at_ms IS NULL OR ?1 >= last_message_at_ms THEN ?2
                            ELSE last_preview
                        END,
                        unread_count = unread_count + ?3,
                        updated_at_ms = MAX(updated_at_ms, ?4)
                    WHERE entity_id = ?5
                    "#,
                    params![
                        msg.created_at_ms,
                        preview_text,
                        inc_unread,
                        msg.updated_at_ms,
                        msg.entity_id
                    ],
                )
                .map_err(|e| format!("update friend last preview failed: {e}"))?;
            }

            let mut saved = msg.clone();
            saved.local_seq = seq;
            Ok((true, saved))
        })
    }

    pub fn update_message_receipt(
        &self,
        msg_id: &str,
        receipt: &str,
        now_ms: i64,
    ) -> Result<bool, String> {
        self.with_conn(|conn| {
            let n = conn
                .execute(
                    r#"
                    UPDATE social_messages
                    SET social_receipt = ?1, updated_at_ms = ?2
                    WHERE msg_id = ?3
                      AND (
                        ?1 = 'failed'
                        OR (?1 = 'sent' AND social_receipt = 'sending')
                        OR (?1 = 'delivered' AND social_receipt IN ('sending', 'sent'))
                        OR (?1 = 'read' AND social_receipt IN ('sending', 'sent', 'delivered'))
                      )
                    "#,
                    params![receipt, now_ms, msg_id],
                )
                .map_err(|e| format!("update_message_receipt failed: {e}"))?;
            Ok(n > 0)
        })
    }

    pub fn recall_message(
        &self,
        entity_id: &str,
        msg_id: &str,
        requester_uid: &str,
        now_ms: i64,
    ) -> Result<bool, String> {
        self.with_conn(|conn| {
            let n = conn
                .execute(
                    r#"
                    UPDATE social_messages
                    SET recalled = 1, body = '', attachments_json = NULL, sticker_json = NULL, meta_json = '{}', updated_at_ms = ?1
                    WHERE entity_id = ?2 AND msg_id = ?3 AND from_uid = ?4
                    "#,
                    params![now_ms, entity_id, msg_id, requester_uid],
                )
                .map_err(|e| format!("recall_message failed: {e}"))?;
            if n > 0 {
                let _ = conn.execute(
                    "DELETE FROM social_envelope_digests WHERE msg_id = ?1",
                    params![msg_id],
                );
                let _ = conn.execute(
                    r#"
                    INSERT OR REPLACE INTO social_tombstones (entity_id, kind, target_id, deleted_at_ms)
                    VALUES (?1, 'message', ?2, ?3)
                    "#,
                    params![entity_id, msg_id, now_ms],
                );
            }
            Ok(n > 0)
        })
    }

    /// Apply a remote RangeSync message tombstone using the original message's verified author
    /// (supporting both own and peer recalls within authorized active entities).
    pub fn apply_remote_message_tombstone(
        &self,
        allowed_entities: &[String],
        msg_id: &str,
        expected_author_uid: Option<&str>,
        deleted_at_ms: i64,
        now_ms: i64,
    ) -> Result<Option<(String, String)>, String> {
        self.with_conn(|conn| {
            let row: Option<(String, String, i64)> = conn
                .query_row(
                    "SELECT entity_id, from_uid, recalled FROM social_messages WHERE msg_id = ?1",
                    params![msg_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("lookup tombstone target message failed: {e}"))?;
            let Some((entity_id, original_author_uid, already_recalled)) = row else {
                return Ok(None);
            };
            if !allowed_entities.iter().any(|e| e == &entity_id) {
                return Ok(None);
            }
            if let Some(exp_author) = expected_author_uid.filter(|s| !s.trim().is_empty()) {
                if original_author_uid != exp_author.trim() {
                    return Ok(None);
                }
            } else {
                // Verify the message's stored author is an actual participant of this DM entity
                let self_uid: Option<String> = conn
                    .query_row("SELECT uid FROM social_account WHERE id = 1", [], |r| r.get(0))
                    .optional()
                    .map_err(|e| format!("lookup self uid failed: {e}"))?;
                let peer_uid: Option<String> = conn
                    .query_row(
                        "SELECT peer_uid FROM social_friends WHERE entity_id = ?1",
                        params![entity_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("lookup friend peer_uid failed: {e}"))?;
                let is_participant = self_uid.as_deref() == Some(original_author_uid.as_str())
                    || peer_uid.as_deref() == Some(original_author_uid.as_str());
                if !is_participant {
                    return Ok(None);
                }
            }

            let effective_deleted_ts = if deleted_at_ms > 0 {
                deleted_at_ms
            } else {
                now_ms
            };
            let _ = conn.execute(
                "DELETE FROM social_envelope_digests WHERE msg_id = ?1",
                params![msg_id],
            );
            let _ = conn.execute(
                r#"
                INSERT OR REPLACE INTO social_tombstones (entity_id, kind, target_id, deleted_at_ms)
                VALUES (?1, 'message', ?2, ?3)
                "#,
                params![entity_id, msg_id, effective_deleted_ts],
            );

            if already_recalled != 0 {
                return Ok(None);
            }
            let n = conn
                .execute(
                    r#"
                    UPDATE social_messages
                    SET recalled = 1, body = '', attachments_json = NULL, sticker_json = NULL, meta_json = '{}', updated_at_ms = ?1
                    WHERE entity_id = ?2 AND msg_id = ?3 AND from_uid = ?4
                    "#,
                    params![now_ms, entity_id, msg_id, original_author_uid],
                )
                .map_err(|e| format!("apply_remote_message_tombstone update failed: {e}"))?;
            if n > 0 {
                Ok(Some((entity_id, msg_id.to_string())))
            } else {
                Ok(None)
            }
        })
    }

    pub fn fetch_messages(
        &self,
        entity_id: &str,
        limit: usize,
        before_ts: Option<i64>,
    ) -> Result<Vec<StoredMessage>, String> {
        let lim = limit.clamp(1, 500) as i64;
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Some(bts) = before_ts {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT local_seq, msg_id, dedupe_key, entity_id, from_uid, from_peer,
                               from_machine, origin_kind, is_self, op, body, in_reply_to,
                               reply_preview_json, sticker_json, attachments_json, meta_json,
                               plain_sha256, key_epoch, social_receipt, recalled, created_at_ms, updated_at_ms
                        FROM social_messages
                        WHERE entity_id = ?1 AND created_at_ms < ?2
                        ORDER BY created_at_ms DESC, local_seq DESC
                        LIMIT ?3
                        "#,
                    )
                    .map_err(|e| format!("prepare fetch_messages(before_ts) failed: {e}"))?;
                let rows = stmt
                    .query_map(params![entity_id, bts, lim], Self::map_message_row)
                    .map_err(|e| format!("query fetch_messages failed: {e}"))?;
                for row in rows {
                    out.push(row.map_err(|e| format!("read msg row failed: {e}"))?);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT local_seq, msg_id, dedupe_key, entity_id, from_uid, from_peer,
                               from_machine, origin_kind, is_self, op, body, in_reply_to,
                               reply_preview_json, sticker_json, attachments_json, meta_json,
                               plain_sha256, key_epoch, social_receipt, recalled, created_at_ms, updated_at_ms
                        FROM social_messages
                        WHERE entity_id = ?1
                        ORDER BY created_at_ms DESC, local_seq DESC
                        LIMIT ?2
                        "#,
                    )
                    .map_err(|e| format!("prepare fetch_messages failed: {e}"))?;
                let rows = stmt
                    .query_map(params![entity_id, lim], Self::map_message_row)
                    .map_err(|e| format!("query fetch_messages failed: {e}"))?;
                for row in rows {
                    out.push(row.map_err(|e| format!("read msg row failed: {e}"))?);
                }
            }
            out.reverse();
            Ok(out)
        })
    }

    pub fn search_messages(
        &self,
        query: &str,
        entity_id: Option<&str>,
        limit: usize,
        self_display_name: &str,
    ) -> Result<Vec<StoredSearchHit>, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let like_pat = format!("%{}%", escape_like_pattern(q));
        let lim = limit.clamp(1, 200) as i64;
        self.with_conn(|conn| {
            let mut hits = Vec::new();
            let map_hit = |r: &rusqlite::Row<'_>| -> rusqlite::Result<StoredSearchHit> {
                let is_self = r.get::<_, i64>(4)? != 0;
                let friend_alias: Option<String> = r.get(7)?;
                let friend_name: Option<String> = r.get(8)?;
                let sender_title = if is_self {
                    self_display_name.to_string()
                } else {
                    friend_alias
                        .filter(|s| !s.trim().is_empty())
                        .or(friend_name.filter(|s| !s.trim().is_empty()))
                        .unwrap_or_else(|| "好友".to_string())
                };
                Ok(StoredSearchHit {
                    msg_id: r.get(0)?,
                    entity_id: r.get(1)?,
                    body: r.get(2)?,
                    origin_kind: r.get(3)?,
                    created_at_ms: r.get(5)?,
                    local_seq: r.get(6)?,
                    sender_title,
                })
            };

            if let Some(eid) = entity_id {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT m.msg_id, m.entity_id, m.body, m.origin_kind, m.is_self,
                               m.created_at_ms, m.local_seq, f.alias, f.display_name
                        FROM social_messages m
                        LEFT JOIN social_friends f ON f.entity_id = m.entity_id
                        WHERE m.entity_id = ?1
                          AND m.recalled = 0
                          AND m.body LIKE ?2 ESCAPE '\'
                        ORDER BY m.created_at_ms DESC, m.local_seq DESC
                        LIMIT ?3
                        "#,
                    )
                    .map_err(|e| format!("prepare search_messages(entity) failed: {e}"))?;
                let rows = stmt
                    .query_map(params![eid, like_pat, lim], map_hit)
                    .map_err(|e| format!("query search_messages failed: {e}"))?;
                for row in rows {
                    hits.push(row.map_err(|e| format!("read search hit failed: {e}"))?);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT m.msg_id, m.entity_id, m.body, m.origin_kind, m.is_self,
                               m.created_at_ms, m.local_seq, f.alias, f.display_name
                        FROM social_messages m
                        LEFT JOIN social_friends f ON f.entity_id = m.entity_id
                        WHERE m.recalled = 0
                          AND m.body LIKE ?1 ESCAPE '\'
                        ORDER BY m.created_at_ms DESC, m.local_seq DESC
                        LIMIT ?2
                        "#,
                    )
                    .map_err(|e| format!("prepare search_messages failed: {e}"))?;
                let rows = stmt
                    .query_map(params![like_pat, lim], map_hit)
                    .map_err(|e| format!("query search_messages failed: {e}"))?;
                for row in rows {
                    hits.push(row.map_err(|e| format!("read search hit failed: {e}"))?);
                }
            }
            Ok(hits)
        })
    }

    // ---- Pending Envelopes (Out-of-order / Missing Cert / Missing Epoch Key) ----

    pub fn save_pending_envelope(&self, env: &StoredPendingEnvelope) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT INTO social_pending_envelopes (
                    msg_id, entity_id, from_uid, from_peer, key_epoch,
                    envelope_json, reason, retry_count, created_at_ms, last_attempt_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                ON CONFLICT(msg_id) DO UPDATE SET
                    reason = excluded.reason,
                    retry_count = social_pending_envelopes.retry_count + 1,
                    last_attempt_ms = excluded.last_attempt_ms
                "#,
                params![
                    env.msg_id,
                    env.entity_id,
                    env.from_uid,
                    env.from_peer,
                    env.key_epoch as i64,
                    env.envelope_json,
                    env.reason,
                    env.retry_count,
                    env.created_at_ms,
                    env.last_attempt_ms,
                ],
            )
            .map_err(|e| format!("save_pending_envelope failed: {e}"))?;
            Ok(())
        })
    }

    pub fn list_pending_envelopes(
        &self,
        entity_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<StoredPendingEnvelope>, String> {
        let lim = limit.clamp(1, 500) as i64;
        self.with_conn(|conn| {
            let mut out = Vec::new();
            let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<StoredPendingEnvelope> {
                Ok(StoredPendingEnvelope {
                    msg_id: r.get(0)?,
                    entity_id: r.get(1)?,
                    from_uid: r.get(2)?,
                    from_peer: r.get(3)?,
                    key_epoch: r.get::<_, i64>(4)?.max(1) as u64,
                    envelope_json: r.get(5)?,
                    reason: r.get(6)?,
                    retry_count: r.get(7)?,
                    created_at_ms: r.get(8)?,
                    last_attempt_ms: r.get(9)?,
                })
            };
            if let Some(eid) = entity_id {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT msg_id, entity_id, from_uid, from_peer, key_epoch,
                               envelope_json, reason, retry_count, created_at_ms, last_attempt_ms
                        FROM social_pending_envelopes
                        WHERE entity_id = ?1
                        ORDER BY created_at_ms ASC
                        LIMIT ?2
                        "#,
                    )
                    .map_err(|e| format!("prepare list_pending_envelopes(entity) failed: {e}"))?;
                let rows = stmt
                    .query_map(params![eid, lim], map_row)
                    .map_err(|e| format!("query list_pending_envelopes failed: {e}"))?;
                for row in rows {
                    out.push(row.map_err(|e| format!("read pending row failed: {e}"))?);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT msg_id, entity_id, from_uid, from_peer, key_epoch,
                               envelope_json, reason, retry_count, created_at_ms, last_attempt_ms
                        FROM social_pending_envelopes
                        ORDER BY created_at_ms ASC
                        LIMIT ?1
                        "#,
                    )
                    .map_err(|e| format!("prepare list_pending_envelopes failed: {e}"))?;
                let rows = stmt
                    .query_map(params![lim], map_row)
                    .map_err(|e| format!("query list_pending_envelopes failed: {e}"))?;
                for row in rows {
                    out.push(row.map_err(|e| format!("read pending row failed: {e}"))?);
                }
            }
            Ok(out)
        })
    }

    pub fn delete_pending_envelope(&self, msg_id: &str) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                "DELETE FROM social_pending_envelopes WHERE msg_id = ?1",
                params![msg_id],
            )
            .map_err(|e| format!("delete_pending_envelope failed: {e}"))?;
            Ok(())
        })
    }

    // ---- Relays ----

    pub fn upsert_relays(&self, relays: &[StoredRelay]) -> Result<(), String> {
        self.with_conn(|conn| {
            for r in relays {
                // Validate cert_sha256 is 32-byte hex
                let _ = hex_to_array::<32>(&r.cert_sha256, "relay.cert_sha256")?;
                conn.execute(
                    r#"
                    INSERT INTO social_relays (
                        node_id, host, port, cert_sha256, sni, state, priority,
                        topology_epoch, topology_ed25519_pk, updated_at_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                    ON CONFLICT(node_id) DO UPDATE SET
                        host = excluded.host,
                        port = excluded.port,
                        cert_sha256 = excluded.cert_sha256,
                        sni = excluded.sni,
                        state = excluded.state,
                        priority = excluded.priority,
                        topology_epoch = MAX(social_relays.topology_epoch, excluded.topology_epoch),
                        topology_ed25519_pk = COALESCE(excluded.topology_ed25519_pk, social_relays.topology_ed25519_pk),
                        updated_at_ms = excluded.updated_at_ms
                    "#,
                    params![
                        r.node_id,
                        r.host,
                        r.port as i64,
                        r.cert_sha256.to_ascii_lowercase(),
                        r.sni,
                        r.state,
                        r.priority as i64,
                        r.topology_epoch as i64,
                        r.topology_ed25519_pk,
                        r.updated_at_ms,
                    ],
                )
                .map_err(|e| format!("upsert_relays failed: {e}"))?;
            }
            Ok(())
        })
    }

    pub fn upsert_friend_card_relays(&self, relays: &[StoredRelay]) -> Result<(), String> {
        self.with_conn(|conn| {
            for r in relays {
                if r.node_id.trim().is_empty()
                    || r.host.trim().is_empty()
                    || r.port == 0
                    || hex_to_array::<32>(&r.cert_sha256, "relay.cert_sha256").is_err()
                {
                    continue;
                }
                conn.execute(
                    r#"
                    INSERT INTO social_relays (
                        node_id, host, port, cert_sha256, sni, state, priority,
                        topology_epoch, topology_ed25519_pk, updated_at_ms, source
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'friend_card')
                    ON CONFLICT(node_id) DO UPDATE SET
                        host = CASE WHEN social_relays.source = 'home' THEN social_relays.host ELSE excluded.host END,
                        port = CASE WHEN social_relays.source = 'home' THEN social_relays.port ELSE excluded.port END,
                        cert_sha256 = CASE WHEN social_relays.source = 'home' THEN social_relays.cert_sha256 ELSE excluded.cert_sha256 END,
                        sni = CASE WHEN social_relays.source = 'home' THEN social_relays.sni ELSE excluded.sni END,
                        updated_at_ms = excluded.updated_at_ms
                    "#,
                    params![
                        r.node_id,
                        r.host,
                        r.port as i64,
                        r.cert_sha256.to_ascii_lowercase(),
                        r.sni,
                        r.state,
                        r.priority as i64,
                        r.topology_epoch as i64,
                        r.topology_ed25519_pk,
                        r.updated_at_ms,
                    ],
                )
                .map_err(|e| format!("upsert_friend_card_relays failed: {e}"))?;
            }
            Ok(())
        })
    }

    /// Atomically replaces the authoritative home relay set in `social_relays` when a verified
    /// full topology (`DomainTopology` or `PublicTopology`) arrives, pruning home nodes removed
    /// from the topology while preserving external `friend_card` relays and skipping single bad entries.
    pub fn replace_relays(&self, relays: &[StoredRelay]) -> Result<(), String> {
        let mut valid: Vec<&StoredRelay> = Vec::with_capacity(relays.len());
        let mut kept_ids: Vec<String> = Vec::with_capacity(relays.len());
        let mut seen_ids = BTreeSet::new();
        for r in relays {
            let nid = r.node_id.trim();
            if nid.is_empty()
                || r.host.trim().is_empty()
                || r.port == 0
                || hex_to_array::<32>(&r.cert_sha256, "relay.cert_sha256").is_err()
            {
                continue;
            }
            if seen_ids.insert(nid.to_string()) {
                kept_ids.push(nid.to_string());
                valid.push(r);
            }
        }
        let has_usable = valid.iter().any(|r| {
            r.state.eq_ignore_ascii_case("ACTIVE") || r.state.eq_ignore_ascii_case("DRAINING")
        });
        if !has_usable || kept_ids.is_empty() {
            return Ok(());
        }
        self.with_conn(|conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("replace_relays begin tx failed: {e}"))?;
            for r in &valid {
                tx.execute(
                    r#"
                    INSERT INTO social_relays (
                        node_id, host, port, cert_sha256, sni, state, priority,
                        topology_epoch, topology_ed25519_pk, updated_at_ms, source
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'home')
                    ON CONFLICT(node_id) DO UPDATE SET
                        host = excluded.host,
                        port = excluded.port,
                        cert_sha256 = excluded.cert_sha256,
                        sni = excluded.sni,
                        state = excluded.state,
                        priority = excluded.priority,
                        topology_epoch = MAX(social_relays.topology_epoch, excluded.topology_epoch),
                        topology_ed25519_pk = COALESCE(excluded.topology_ed25519_pk, social_relays.topology_ed25519_pk),
                        updated_at_ms = excluded.updated_at_ms,
                        source = 'home'
                    "#,
                    params![
                        r.node_id,
                        r.host,
                        r.port as i64,
                        r.cert_sha256.to_ascii_lowercase(),
                        r.sni,
                        r.state,
                        r.priority as i64,
                        r.topology_epoch as i64,
                        r.topology_ed25519_pk,
                        r.updated_at_ms,
                    ],
                )
                .map_err(|e| format!("replace_relays upsert failed: {e}"))?;
            }
            let placeholders = (1..=kept_ids.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let del_sql = format!(
                "DELETE FROM social_relays WHERE source != 'friend_card' AND node_id NOT IN ({placeholders})"
            );
            let mut stmt = tx
                .prepare(&del_sql)
                .map_err(|e| format!("replace_relays prepare prune failed: {e}"))?;
            stmt.execute(rusqlite::params_from_iter(kept_ids.iter()))
                .map_err(|e| format!("replace_relays prune failed: {e}"))?;
            drop(stmt);
            tx.commit()
                .map_err(|e| format!("replace_relays commit failed: {e}"))?;
            Ok(())
        })
    }

    pub fn delete_relays(&self, node_ids: &[String]) -> Result<(), String> {
        let cleaned: Vec<String> = node_ids
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Ok(());
        }
        self.with_conn(|conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("delete_relays begin tx failed: {e}"))?;
            for nid in &cleaned {
                tx.execute("DELETE FROM social_relays WHERE node_id = ?1", params![nid])
                    .map_err(|e| format!("delete_relays failed: {e}"))?;
            }
            tx.commit()
                .map_err(|e| format!("delete_relays commit failed: {e}"))?;
            Ok(())
        })
    }

    pub fn list_relays(&self) -> Result<Vec<StoredRelay>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT node_id, host, port, cert_sha256, sni, state, priority,
                           topology_epoch, topology_ed25519_pk, updated_at_ms
                    FROM social_relays
                    ORDER BY priority DESC, node_id ASC
                    "#,
                )
                .map_err(|e| format!("prepare list_relays failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(StoredRelay {
                        node_id: r.get(0)?,
                        host: r.get(1)?,
                        port: r.get::<_, i64>(2)?.clamp(1, 65535) as u16,
                        cert_sha256: r.get(3)?,
                        sni: r.get(4)?,
                        state: r.get(5)?,
                        priority: r.get::<_, i64>(6)?.max(0) as u32,
                        topology_epoch: r.get::<_, i64>(7)?.max(0) as u64,
                        topology_ed25519_pk: r.get(8)?,
                        updated_at_ms: r.get(9)?,
                    })
                })
                .map_err(|e| format!("query list_relays failed: {e}"))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("read relay row failed: {e}"))?);
            }
            Ok(out)
        })
    }

    // ---- Media Cache ----

    pub fn save_media_cache(&self, item: &StoredMediaCache) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT OR REPLACE INTO social_media_cache
                    (bundle_id, node_id, local_path, name, mime, bytes, plain_sha256, created_at_ms)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                "#,
                params![
                    item.bundle_id,
                    item.node_id,
                    item.local_path,
                    item.name,
                    item.mime,
                    item.bytes as i64,
                    item.plain_sha256,
                    item.created_at_ms,
                ],
            )
            .map_err(|e| format!("save_media_cache failed: {e}"))?;
            Ok(())
        })
    }

    pub fn get_media_cache(&self, bundle_id: &str) -> Result<Option<StoredMediaCache>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                r#"
                SELECT bundle_id, node_id, local_path, name, mime, bytes, plain_sha256, created_at_ms
                FROM social_media_cache WHERE bundle_id = ?1
                "#,
                params![bundle_id],
                |r| {
                    Ok(StoredMediaCache {
                        bundle_id: r.get(0)?,
                        node_id: r.get(1)?,
                        local_path: r.get(2)?,
                        name: r.get(3)?,
                        mime: r.get(4)?,
                        bytes: r.get::<_, i64>(5)?.max(0) as u64,
                        plain_sha256: r.get(6)?,
                        created_at_ms: r.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("get_media_cache failed: {e}"))
        })
    }

    pub fn save_media_descriptor(&self, desc: &StoredMediaDescriptor) -> Result<(), String> {
        let _ = hex_to_array::<12>(&desc.base_nonce_hex, "base_nonce_hex")?;
        let _ = hex_to_array::<32>(&desc.bundle_sha256, "bundle_sha256")?;
        let _ = hex_to_array::<32>(&desc.plain_sha256, "plain_sha256")?;
        let key_protected = protect_secret_bytes(&desc.file_key)?;
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT OR REPLACE INTO social_media_descriptors (
                    bundle_id, node_id, file_key_protected, base_nonce_hex,
                    bundle_sha256, plain_sha256, name, mime, bytes, created_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                "#,
                params![
                    desc.bundle_id,
                    desc.node_id,
                    key_protected,
                    desc.base_nonce_hex.trim().to_ascii_lowercase(),
                    desc.bundle_sha256.trim().to_ascii_lowercase(),
                    desc.plain_sha256.trim().to_ascii_lowercase(),
                    desc.name,
                    desc.mime,
                    desc.bytes as i64,
                    desc.created_at_ms,
                ],
            )
            .map_err(|e| format!("save_media_descriptor failed: {e}"))?;
            Ok(())
        })
    }

    pub fn get_media_descriptor(
        &self,
        bundle_id: &str,
    ) -> Result<Option<StoredMediaDescriptor>, String> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    r#"
                    SELECT bundle_id, node_id, file_key_protected, base_nonce_hex,
                           bundle_sha256, plain_sha256, name, mime, bytes, created_at_ms
                    FROM social_media_descriptors WHERE bundle_id = ?1
                    "#,
                    params![bundle_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, i64>(8)?.max(0) as u64,
                            r.get::<_, i64>(9)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("get_media_descriptor failed: {e}"))?;
            let Some(row) = row else {
                return Ok(None);
            };
            let key_bytes = unprotect_secret_bytes(&row.2)?;
            if key_bytes.len() != 32 {
                return Err("stored media file_key length invalid".to_string());
            }
            let mut file_key = [0u8; 32];
            file_key.copy_from_slice(&key_bytes);
            Ok(Some(StoredMediaDescriptor {
                bundle_id: row.0,
                node_id: row.1,
                file_key,
                base_nonce_hex: row.3,
                bundle_sha256: row.4,
                plain_sha256: row.5,
                name: row.6,
                mime: row.7,
                bytes: row.8,
                created_at_ms: row.9,
            }))
        })
    }

    /// Record a verified, decrypted envelope digest for RangeSync (including u:<uid> account sync
    /// and DM control frames such as read receipts, profile cards, recalls, and typing).
    pub fn record_verified_envelope_digest(
        &self,
        entity_id: &str,
        msg_id: &str,
        plain_sha256: &str,
        created_at_ms: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        if entity_id.trim().is_empty() || msg_id.trim().is_empty() || plain_sha256.trim().is_empty() {
            return Ok(());
        }
        self.with_conn(|conn| {
            conn.execute(
                r#"
                INSERT OR IGNORE INTO social_envelope_digests
                    (msg_id, entity_id, plain_sha256, created_at_ms, recorded_at_ms)
                VALUES (?1, ?2, ?3, ?4, ?5)
                "#,
                params![msg_id, entity_id, plain_sha256, created_at_ms, now_ms],
            )
            .map_err(|e| format!("record_verified_envelope_digest failed: {e}"))?;
            Ok(())
        })
    }

    // ---- 14d RangeSync Summary ----

    pub fn build_range_sync_summary(
        &self,
        entities: &[String],
        retention_ms: i64,
        now_ms: i64,
    ) -> Result<LocalRangeSyncSummary, String> {
        let min_ts = now_ms.saturating_sub(retention_ms);
        let entity_set: BTreeSet<&str> = entities.iter().map(|s| s.as_str()).collect();
        self.with_conn(|conn| {
            let mut total_xor = [0u8; 32];
            let mut total_count = 0u64;
            let mut bucket_map: BTreeMap<i64, ([u8; 32], u64)> = BTreeMap::new();
            let mut existing_msg_ids = BTreeSet::new();

            // Collect tombstoned/recalled message IDs so they are never double-counted from digests
            let mut recalled_ids = BTreeSet::new();
            let mut tombstones = Vec::new();
            {
                let mut t_stmt = conn
                    .prepare(
                        "SELECT entity_id, kind, target_id, deleted_at_ms FROM social_tombstones WHERE deleted_at_ms >= ?1",
                    )
                    .map_err(|e| format!("prepare tombstones failed: {e}"))?;
                let t_rows = t_stmt
                    .query_map(params![min_ts], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .map_err(|e| format!("query tombstones failed: {e}"))?;
                for row in t_rows {
                    let (ent, kind, target_id, ts) =
                        row.map_err(|e| format!("read tombstone failed: {e}"))?;
                    if kind == "message" || kind == "msg" {
                        recalled_ids.insert(target_id.clone());
                    }
                    if entity_set.is_empty() || entity_set.contains(ent.as_str()) {
                        tombstones.push((kind, target_id, ts));
                    }
                }
            }
            {
                let mut r_stmt = conn
                    .prepare("SELECT msg_id FROM social_messages WHERE recalled = 1 AND created_at_ms >= ?1")
                    .map_err(|e| format!("prepare recalled ids failed: {e}"))?;
                let r_rows = r_stmt
                    .query_map(params![min_ts], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("query recalled ids failed: {e}"))?;
                for row in r_rows {
                    recalled_ids.insert(row.map_err(|e| format!("read recalled id failed: {e}"))?);
                }
            }

            let mut add_item = |mid: String, psha: &str, ts: i64| {
                if recalled_ids.contains(&mid) || !existing_msg_ids.insert(mid.clone()) {
                    return;
                }
                let d = compute_item_digest(&mid, psha);
                let b = bucket_for(ts);
                let entry = bucket_map.entry(b).or_insert(([0u8; 32], 0));
                xor_in_place(&mut entry.0, &d);
                entry.1 += 1;
                xor_in_place(&mut total_xor, &d);
                total_count += 1;
            };

            {
                let mut stmt = conn
                    .prepare(
                        r#"
                        SELECT entity_id, msg_id, plain_sha256, created_at_ms
                        FROM social_messages
                        WHERE recalled = 0 AND created_at_ms >= ?1 AND plain_sha256 != ''
                        "#,
                    )
                    .map_err(|e| format!("prepare range sync summary failed: {e}"))?;
                let rows = stmt
                    .query_map(params![min_ts], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .map_err(|e| format!("query range sync summary failed: {e}"))?;
                for row in rows {
                    let (ent, mid, psha, ts) =
                        row.map_err(|e| format!("read range sync row failed: {e}"))?;
                    if !entity_set.is_empty() && !entity_set.contains(ent.as_str()) {
                        continue;
                    }
                    add_item(mid, &psha, ts);
                }
            }

            {
                let mut d_stmt = conn
                    .prepare(
                        r#"
                        SELECT entity_id, msg_id, plain_sha256, created_at_ms
                        FROM social_envelope_digests
                        WHERE created_at_ms >= ?1 AND plain_sha256 != ''
                        "#,
                    )
                    .map_err(|e| format!("prepare envelope digest summary failed: {e}"))?;
                let d_rows = d_stmt
                    .query_map(params![min_ts], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .map_err(|e| format!("query envelope digest summary failed: {e}"))?;
                for row in d_rows {
                    let (ent, mid, psha, ts) =
                        row.map_err(|e| format!("read envelope digest row failed: {e}"))?;
                    if !entity_set.is_empty() && !entity_set.contains(ent.as_str()) {
                        continue;
                    }
                    add_item(mid, &psha, ts);
                }
            }

            let buckets = bucket_map
                .into_iter()
                .map(|(bid, (xor_b, cnt))| LocalRangeBucketSummary {
                    bucket_id: bid,
                    count: cnt,
                    xor_hex: hex::encode(xor_b),
                })
                .collect();

            Ok(LocalRangeSyncSummary {
                total_count,
                total_xor_hex: hex::encode(total_xor),
                buckets,
                existing_msg_ids,
                tombstones,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::crypto::{ed25519_pk_from_seed, random_bytes, sign_device_cert};
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DB_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_db_path(label: &str) -> PathBuf {
        let seq = TEST_DB_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir()
            .join(format!("catlink-social-test-{}-{}-{seq}", label, std::process::id()))
            .join("catlink_social.db")
    }

    #[test]
    fn sqlite_wal_store_full_lifecycle_search_and_pending_redecrypt() {
        let path = temp_db_path("lifecycle");
        let dir = path.parent().unwrap().to_path_buf();
        let _ = fs::remove_dir_all(&dir);

        let store = SocialStore::open(&path).expect("open sqlite store");

        // 1. Account creation & reload with DPAPI protection
        let seed_a = random_bytes::<32>();
        let id_a = derive_account_identity(&seed_a);
        let dev_seed = random_bytes::<32>();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);
        let cert = sign_device_cert(&id_a, "d_1122334455667788", &dev_pk, "DevPC", "windows", 1_797_300_000_000).unwrap();
        let acct = StoredAccount {
            uid: id_a.uid.clone(),
            master_seed: seed_a,
            ed25519_pk: hex::encode(id_a.ed25519_pk),
            x25519_pk: hex::encode(id_a.x25519_pk),
            safety_code: id_a.safety_code.clone(),
            device_id: "d_1122334455667788".to_string(),
            device_ed25519_seed: dev_seed,
            device_ed25519_pk: hex::encode(dev_pk),
            device_cert: cert,
            display_name: "星尘".to_string(),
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
            pending_enroll_token: None,
            pending_recovery_enroll: false,
            created_at_ms: 1_797_300_000_000,
            updated_at_ms: 1_797_300_000_000,
        };
        store.save_account(&acct).unwrap();
        let loaded = store.load_account().unwrap().expect("account exists");
        assert_eq!(loaded.uid, acct.uid);
        assert_eq!(loaded.master_seed, seed_a);
        assert_eq!(loaded.device_ed25519_seed, dev_seed);

        // 2. Friend canonical dm:<min>:<max> enforcement + reject non-canonical
        let id_b = derive_account_identity(&random_bytes::<32>());
        let dm_id = canonical_dm_id(&id_a.uid, &id_b.uid).unwrap();
        let bad_friend = StoredFriend {
            entity_id: format!("dm:{}", id_b.uid), // two-part forbidden!
            peer_uid: id_b.uid.clone(),
            peer_ed25519_pk: hex::encode(id_b.ed25519_pk),
            peer_x25519_pk: hex::encode(id_b.x25519_pk),
            safety_code: id_b.safety_code.clone(),
            display_name: "小明".to_string(),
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
            created_at_ms: 1_797_300_001_000,
            updated_at_ms: 1_797_300_001_000,
        };
        assert!(store.upsert_friend(&id_a.uid, &bad_friend).is_err());

        let mut friend = bad_friend;
        friend.entity_id = dm_id.clone();
        store.upsert_friend(&id_a.uid, &friend).unwrap();
        let updated_alias = store.update_friend_alias(&id_b.uid, Some("阿明"), 1_797_300_002_000).unwrap();
        assert_eq!(updated_alias.alias.as_deref(), Some("阿明"));

        // 3. Messages insert, dedupe, unread count, read receipt, search with LIKE escape
        let m1 = StoredMessage {
            msg_id: "msg_001".to_string(),
            dedupe_key: "dk_001".to_string(),
            entity_id: dm_id.clone(),
            from_uid: id_b.uid.clone(),
            from_peer: format!("{}:d_peer", id_b.uid),
            from_machine: "android".to_string(),
            origin_kind: "human_peer".to_string(),
            is_self: false,
            op: "dm_msg".to_string(),
            body: "晚上一起看 100% 原画质番剧呀！".to_string(),
            in_reply_to: None,
            reply_preview_json: None,
            sticker_json: None,
            attachments_json: None,
            meta_json: "{}".to_string(),
            plain_sha256: "a".repeat(64),
            key_epoch: 1,
            social_receipt: "delivered".to_string(),
            recalled: false,
            created_at_ms: 1_797_300_010_000,
            local_seq: 0,
            updated_at_ms: 1_797_300_010_000,
        };
        let (ins1, _) = store.insert_message(&m1).unwrap();
        assert!(ins1);
        let (ins1_dup, _) = store.insert_message(&m1).unwrap();
        assert!(!ins1_dup);

        let m2 = StoredMessage {
            msg_id: "msg_002".to_string(),
            dedupe_key: "dk_002".to_string(),
            entity_id: dm_id.clone(),
            from_uid: id_a.uid.clone(),
            from_peer: acct.peer_id(),
            from_machine: "windows".to_string(),
            origin_kind: "human_owner".to_string(),
            is_self: true,
            op: "dm_msg".to_string(),
            body: "好耶！这就上线".to_string(),
            in_reply_to: Some("msg_001".to_string()),
            reply_preview_json: None,
            sticker_json: None,
            attachments_json: None,
            meta_json: "{}".to_string(),
            plain_sha256: "b".repeat(64),
            key_epoch: 1,
            social_receipt: "sent".to_string(),
            recalled: false,
            created_at_ms: 1_797_300_020_000,
            local_seq: 0,
            updated_at_ms: 1_797_300_020_000,
        };
        let (ins2, _) = store.insert_message(&m2).unwrap();
        assert!(ins2);

        let f_after = store.get_friend_by_entity(&dm_id).unwrap().unwrap();
        assert_eq!(f_after.unread_count, 1);
        assert_eq!(f_after.last_preview.as_deref(), Some("好耶！这就上线"));

        // Search including literal '%' character (tests LIKE escaping)
        let hits = store.search_messages("100%", Some(&dm_id), 20, "星尘").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].msg_id, "msg_001");
        assert_eq!(hits[0].sender_title, "阿明");

        // Mark read clears unread
        let rem_unread = store.mark_friend_read(&dm_id, 1_797_300_015_000, Some("msg_001"), 1_797_300_030_000).unwrap();
        assert_eq!(rem_unread, 0);

        // Peer read receipt marks self message as 'read'
        let read_changed = store.update_peer_read_receipt(&dm_id, 1_797_300_025_000, 1_797_300_035_000).unwrap();
        assert_eq!(read_changed, 1);
        let fetched = store.fetch_messages(&dm_id, 20, None).unwrap();
        assert_eq!(fetched.len(), 2);
        assert_eq!(fetched[1].social_receipt, "read");

        // 4. Pending envelope save, list, retry count bump, delete
        let pend = StoredPendingEnvelope {
            msg_id: "msg_pending_99".to_string(),
            entity_id: dm_id.clone(),
            from_uid: id_b.uid.clone(),
            from_peer: format!("{}:d_new", id_b.uid),
            key_epoch: 2,
            envelope_json: r#"{"msg_id":"msg_pending_99"}"#.to_string(),
            reason: "MISSING_EPOCH_KEY".to_string(),
            retry_count: 0,
            created_at_ms: 1_797_300_040_000,
            last_attempt_ms: 1_797_300_040_000,
        };
        store.save_pending_envelope(&pend).unwrap();
        store.save_pending_envelope(&pend).unwrap();
        let pend_list = store.list_pending_envelopes(Some(&dm_id), 10).unwrap();
        assert_eq!(pend_list.len(), 1);
        assert_eq!(pend_list[0].retry_count, 1);
        store.delete_pending_envelope("msg_pending_99").unwrap();
        assert!(store.list_pending_envelopes(Some(&dm_id), 10).unwrap().is_empty());

        // 5. Revoked devices & relays & RangeSync summary
        store
            .record_revoked_device(&StoredRevokedDevice {
                uid: id_b.uid.clone(),
                device_id: "d_stolen".to_string(),
                revoked_at_ms: 1_797_300_050_000,
                owner_sig_hex: Some("cc".repeat(64)),
                recorded_at_ms: 1_797_300_051_000,
            })
            .unwrap();
        assert!(store.is_device_revoked(&id_b.uid, "d_stolen").unwrap());
        assert!(!store.is_device_revoked(&id_b.uid, "d_valid").unwrap());

        store
            .upsert_relays(&[StoredRelay {
                node_id: "aliyun-sh-1".to_string(),
                host: "198.51.100.10".to_string(),
                port: 443,
                cert_sha256: "11".repeat(32),
                sni: "catrelay-v1.internal".to_string(),
                state: "ACTIVE".to_string(),
                priority: 100,
                topology_epoch: 1,
                topology_ed25519_pk: None,
                updated_at_ms: 1_797_300_060_000,
            }])
            .unwrap();
        assert_eq!(store.list_relays().unwrap().len(), 1);

        let rs = store
            .build_range_sync_summary(&[dm_id.clone()], SOCIAL_RETENTION_MS, 1_797_300_070_000)
            .unwrap();
        assert_eq!(rs.total_count, 2);
        assert_eq!(rs.buckets.len(), 1);
        assert!(rs.existing_msg_ids.contains("msg_001"));
        assert!(rs.existing_msg_ids.contains("msg_002"));

        // 6. Deterministic close & reopen persistence check
        store.close();
        let reopened = SocialStore::open(&path).expect("reopen sqlite store");
        assert_eq!(reopened.load_account().unwrap().unwrap().uid, id_a.uid);
        assert_eq!(reopened.list_friends(true).unwrap().len(), 1);
        reopened.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dpapi_protects_dm_epoch_keys_and_range_sync_covers_digests_and_peer_tombstones() {
        let path = temp_db_path("security_and_sync");
        let dir = path.parent().unwrap().to_path_buf();
        let _ = fs::remove_dir_all(&dir);
        let store = SocialStore::open(&path).expect("open sqlite store");

        let seed_a = random_bytes::<32>();
        let id_a = derive_account_identity(&seed_a);
        let dev_seed = random_bytes::<32>();
        let dev_pk = ed25519_pk_from_seed(&dev_seed);
        let cert = sign_device_cert(&id_a, "d_self01", &dev_pk, "PC", "windows", 1_797_300_000_000).unwrap();
        let acct = StoredAccount {
            uid: id_a.uid.clone(),
            master_seed: seed_a,
            ed25519_pk: hex::encode(id_a.ed25519_pk),
            x25519_pk: hex::encode(id_a.x25519_pk),
            safety_code: id_a.safety_code.clone(),
            device_id: "d_self01".to_string(),
            device_ed25519_seed: dev_seed,
            device_ed25519_pk: hex::encode(dev_pk),
            device_cert: cert,
            display_name: "星尘".to_string(),
            avatar_webp_b64: None,
            profile_ver: 1,
            role: "owner".to_string(),
            allow_direct_add: true,
            show_online_presence: true,
            send_read_receipts: true,
            min_card_ver: 1,
            card_ver: 1,
            account_cert_json: None,
            pending_admission_card_b64: None,
            pending_enroll_token: None,
            pending_recovery_enroll: false,
            created_at_ms: 1_797_300_000_000,
            updated_at_ms: 1_797_300_000_000,
        };
        store.save_account(&acct).unwrap();

        let id_b = derive_account_identity(&random_bytes::<32>());
        let dm_id = canonical_dm_id(&id_a.uid, &id_b.uid).unwrap();
        let epoch2_key = random_bytes::<32>();
        let epoch2_hex = hex::encode(epoch2_key);
        let mut keys = BTreeMap::new();
        keys.insert(2u64, epoch2_hex.clone());
        store
            .upsert_friend(
                &id_a.uid,
                &StoredFriend {
                    entity_id: dm_id.clone(),
                    peer_uid: id_b.uid.clone(),
                    peer_ed25519_pk: hex::encode(id_b.ed25519_pk),
                    peer_x25519_pk: hex::encode(id_b.x25519_pk),
                    safety_code: id_b.safety_code.clone(),
                    display_name: "小明".to_string(),
                    alias: None,
                    avatar_webp_b64: None,
                    profile_ver: 1,
                    blocked: false,
                    muted: false,
                    pinned: false,
                    status: "active".to_string(),
                    key_epoch: 2,
                    dm_epoch_keys: keys,
                    dm_grant_cert_json: None,
                    read_until_ts_ms: 0,
                    read_msg_id: None,
                    peer_read_until_ts_ms: 0,
                    unread_count: 0,
                    last_message_at_ms: None,
                    last_preview: None,
                    created_at_ms: 1_797_300_000_000,
                    updated_at_ms: 1_797_300_000_000,
                },
            )
            .unwrap();

        // Inspect raw sqlite column to verify dm_epoch_keys_json is encrypted at rest
        let raw_col: String = store
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT dm_epoch_keys_json FROM social_friends WHERE entity_id = ?1",
                    params![dm_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(!raw_col.contains(&epoch2_hex), "epoch key must not be plaintext in sqlite");
        #[cfg(target_os = "windows")]
        assert!(raw_col.starts_with("dpapi:"));

        // Roundtrip read back
        let loaded_friend = store.get_friend_by_entity(&dm_id).unwrap().unwrap();
        assert_eq!(loaded_friend.dm_epoch_keys.get(&2).map(String::as_str), Some(epoch2_hex.as_str()));

        // Verified envelope digests cover u:<uid> & DM control frames without double-counting dm_msg
        let ts = 1_797_300_100_000;
        let peer_msg = StoredMessage {
            msg_id: "msg_peer_recall_1".to_string(),
            dedupe_key: "dk_p1".to_string(),
            entity_id: dm_id.clone(),
            from_uid: id_b.uid.clone(),
            from_peer: format!("{}:d_peer01", id_b.uid),
            from_machine: "".to_string(),
            origin_kind: "human_peer".to_string(),
            is_self: false,
            op: "dm_msg".to_string(),
            body: "这条消息待会会被好友撤回".to_string(),
            in_reply_to: None,
            reply_preview_json: None,
            sticker_json: None,
            attachments_json: None,
            meta_json: "{}".to_string(),
            plain_sha256: "1".repeat(64),
            key_epoch: 2,
            social_receipt: "delivered".to_string(),
            recalled: false,
            created_at_ms: ts,
            local_seq: 0,
            updated_at_ms: ts,
        };
        store.insert_message(&peer_msg).unwrap();
        // Record both the dm_msg digest (must deduplicate!) and an account_sync + control digest
        store
            .record_verified_envelope_digest(&dm_id, "msg_peer_recall_1", &"1".repeat(64), ts, ts)
            .unwrap();
        store
            .record_verified_envelope_digest(&format!("u:{}", id_a.uid), "sync_env_1", &"2".repeat(64), ts + 1000, ts + 1000)
            .unwrap();
        store
            .record_verified_envelope_digest(&dm_id, "rr_ctrl_1", &"3".repeat(64), ts + 2000, ts + 2000)
            .unwrap();

        let entities = vec![format!("u:{}", id_a.uid), dm_id.clone()];
        let summary_before = store
            .build_range_sync_summary(&entities, SOCIAL_RETENTION_MS, ts + 5000)
            .unwrap();
        assert_eq!(summary_before.total_count, 3);
        assert!(summary_before.existing_msg_ids.contains("msg_peer_recall_1"));
        assert!(summary_before.existing_msg_ids.contains("sync_env_1"));
        assert!(summary_before.existing_msg_ids.contains("rr_ctrl_1"));

        // Apply remote tombstone for peer's message -> must mark recalled even though author != self_uid!
        let recalled = store
            .apply_remote_message_tombstone(&entities, "msg_peer_recall_1", None, ts + 3000, ts + 4000)
            .unwrap();
        assert_eq!(recalled, Some((dm_id.clone(), "msg_peer_recall_1".to_string())));
        let msgs = store.fetch_messages(&dm_id, 10, None).unwrap();
        assert!(msgs[0].recalled);
        assert!(msgs[0].body.is_empty());

        // After recall, RangeSync summary excludes the tombstoned message but retains sync/control digests
        let summary_after = store
            .build_range_sync_summary(&entities, SOCIAL_RETENTION_MS, ts + 5000)
            .unwrap();
        assert_eq!(summary_after.total_count, 2);
        assert!(!summary_after.existing_msg_ids.contains("msg_peer_recall_1"));
        assert!(summary_after.existing_msg_ids.contains("sync_env_1"));
        assert!(summary_after.existing_msg_ids.contains("rr_ctrl_1"));

        store.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_relays_prunes_retired_and_removed_nodes_atomically() {
        let path = temp_db_path("replace_relays_prune");
        let dir = path.parent().unwrap().to_path_buf();
        let _ = fs::remove_dir_all(&dir);
        let store = SocialStore::open(&path).expect("open sqlite store");

        let mk = |node_id: &str, host: &str, cert_ch: &str, state: &str, epoch: u64| StoredRelay {
            node_id: node_id.to_string(),
            host: host.to_string(),
            port: 443,
            cert_sha256: cert_ch.repeat(64),
            sni: "catrelay-v1.internal".to_string(),
            state: state.to_string(),
            priority: 100,
            topology_epoch: epoch,
            topology_ed25519_pk: None,
            updated_at_ms: 1_797_300_000_000 + epoch as i64 * 1000,
        };

        // Initial 2 nodes: sh-1 + hz-1
        store
            .replace_relays(&[
                mk("node-sh-1", "198.51.100.1", "a", "ACTIVE", 1),
                mk("node-hz-1", "198.51.100.2", "b", "ACTIVE", 1),
            ])
            .unwrap();
        assert_eq!(store.list_relays().unwrap().len(), 2);

        // Hot-add hz-2 while draining hz-1
        store
            .replace_relays(&[
                mk("node-sh-1", "198.51.100.1", "a", "ACTIVE", 2),
                mk("node-hz-1", "198.51.100.2", "b", "DRAINING", 2),
                mk("node-hz-2", "198.51.100.3", "c", "ACTIVE", 2),
            ])
            .unwrap();
        assert_eq!(store.list_relays().unwrap().len(), 3);

        // Also add an external federated friend_card relay; authoritative home replace_relays
        // must prune removed home nodes (hz-1) while keeping friend_card relays intact and
        // tolerating a malformed retired entry without rolling back the whole transaction.
        store
            .upsert_friend_card_relays(&[mk("ext-friend-1", "203.0.113.5", "d", "ACTIVE", 0)])
            .unwrap();

        let mut malformed_retired = mk("broken-retired", "198.51.100.99", "z", "RETIRED", 3);
        malformed_retired.cert_sha256 = "not-valid-hex".to_string();

        // Retire & remove hz-1 completely from authoritative topology
        store
            .replace_relays(&[
                mk("node-sh-1", "198.51.100.1", "a", "ACTIVE", 3),
                mk("node-hz-2", "198.51.100.3", "c", "ACTIVE", 3),
                malformed_retired,
            ])
            .unwrap();

        // Reopen DB to verify hz-1 never resurrects after restart and ext-friend-1 survives
        store.close();
        let reopened = SocialStore::open(&path).expect("reopen sqlite store");
        let after = reopened.list_relays().unwrap();
        let ids: Vec<&str> = after.iter().map(|r| r.node_id.as_str()).collect();
        assert_eq!(ids, vec!["ext-friend-1", "node-hz-2", "node-sh-1"]);
        reopened.close();
        let _ = fs::remove_dir_all(&dir);
    }
}
