import type { DirectoryEntity } from "../api/types.ts";

export interface SocialRelayNodeInfo {
  node_id: string;
  host: string;
  port: number;
  cert_sha256: string;
  sni?: string;
}

export interface SocialDeviceInfo {
  device_id: string;
  label: string;
  platform: "android" | "windows" | "macos" | "linux" | "bridge" | string;
  device_ed25519_pk?: string;
  issued_at_ms: number;
  last_seen_ms?: number;
  online?: boolean;
  revoked?: boolean;
  is_current?: boolean;
}

export interface SocialPrivacySettings {
  allow_direct_add: boolean;
  show_online_presence: boolean;
  send_read_receipts: boolean;
  min_card_ver?: number;
}

export interface SocialIdentityProfile {
  initialized: boolean;
  uid: string;
  safety_code: string;
  device_id: string;
  display_name: string;
  avatar_webp_b64?: string | null;
  avatar_url?: string | null;
  ed25519_pk?: string;
  x25519_pk?: string;
  role?: "owner" | "friend" | string;
  social_connected: boolean;
  connected_relays?: string[];
  settings: SocialPrivacySettings;
  devices: SocialDeviceInfo[];
}

export interface SocialFriendCardPayload {
  uri: string;
  uid: string;
  safety_code: string;
  display_name: string;
  card_ver: number;
  cid_hex?: string;
  expires_at_ms: number;
  reusable: boolean;
  has_admission: boolean;
  relays_count: number;
  char_length: number;
}

export interface SocialMigrationQrPayload {
  uri: string;
  confirm_code: string;
  expires_at_ms: number;
  device_enroll_token_prefix?: string;
}

export interface SocialRecoveryCodePayload {
  recovery_code: string;
  uid: string;
  safety_code: string;
  word_groups: string[];
}

export interface SocialQuotaSummary {
  user_used_bytes: number;
  user_quota_bytes: number;
  max_bundle_plain_bytes: number;
  max_bundle_wire_bytes?: number;
  retention_ms: number;
  global_social_used_bytes?: number;
  global_social_quota_bytes?: number;
}

export interface SocialFriendRecord {
  entity_id: string;
  peer_uid: string;
  display_name: string;
  alias?: string;
  safety_code?: string;
  avatar_url?: string;
  online: boolean;
  blocked: boolean;
  muted?: boolean;
  pinned?: boolean;
  unread_count: number;
  last_message_at_ms?: number;
  last_preview?: string;
  key_epoch?: number;
  status?: "active" | "left" | "blocked" | string;
}

export interface SocialAddFriendResult {
  entity_id: string;
  peer_uid: string;
  friend: SocialFriendRecord;
  already_added?: boolean;
}

export interface ParsedFriendCardPreview {
  valid: boolean;
  error?: string;
  version: number;
  reusable: boolean;
  has_admission: boolean;
  uid: string;
  safety_code: string;
  ed25519_pk_hex: string;
  x25519_pk_hex: string;
  card_ver: number;
  cid_hex: string;
  expires_at_ms: number;
  expired: boolean;
  display_name: string;
  relays: SocialRelayNodeInfo[];
  admission?: {
    tid_hex: string;
    issuer_node_id: string;
    expires_at_ms: number;
    max_uses: number;
  };
}

export interface ParsedMigrationPreview {
  valid: boolean;
  error?: string;
  version: number;
  expires_at_ms: number;
  expired: boolean;
  confirm_code?: string;
}

export type CatLinkUriClassification =
  | { kind: "friend_card"; raw: string; preview?: ParsedFriendCardPreview }
  | { kind: "device_migration"; raw: string; preview?: ParsedMigrationPreview }
  | { kind: "array_pass"; raw: string }
  | { kind: "gateway_pairing"; raw: string }
  | { kind: "recovery_code"; raw: string; normalized: string }
  | { kind: "unknown"; raw: string };

export function friendRecordToDirectoryEntity(friend: SocialFriendRecord): DirectoryEntity {
  return {
    entity_id: friend.entity_id,
    title: friend.display_name || `好友 · ${friend.peer_uid.replace(/^u_/, "").slice(0, 6).toUpperCase()}`,
    alias: friend.alias,
    kind: "friend",
    source_kind: "social_friend",
    peer_uid: friend.peer_uid,
    safety_code: friend.safety_code,
    avatar_url: friend.avatar_url,
    online: friend.online,
    blocked: friend.blocked,
    muted: friend.muted,
    pinned: friend.pinned,
    unread_count: friend.unread_count,
    last_message_at_ms: friend.last_message_at_ms,
    last_activity_ms: friend.last_message_at_ms,
    last_preview: friend.last_preview,
    room_kind: "dm",
    key_epoch: friend.key_epoch ?? 1,
    status: friend.status || (friend.blocked ? "blocked" : "active"),
  };
}
