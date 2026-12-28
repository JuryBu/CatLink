export type DeliveryStage = 1 | 2 | 3 | 4 | 5;

export type OriginKind =
  | "human_owner"
  | "human_peer"
  | "agent_peer"
  | "agent_in_room"
  | "external_event"
  | string;

export type NotifyMode = "notify" | "quiet" | "assistant" | "mute";

export type PresencePhase =
  | "idle"
  | "queued"
  | "thinking"
  | "typing"
  | "done_no_reply"
  | "offline";

export interface EntityPresenceState {
  phase: PresencePhase;
  text?: string;
  updated_at_ms: number;
  last_msg_id?: string;
  custom_note?: boolean;
}

export interface StateTrackEntry {
  msg_id: string;
  target_entity: string;
  from_peer: string;
  reporter_peer: string;
  stage: DeliveryStage;
  stage_name: string;
  ack_seq: number;
  result: "processing" | "done" | "failed" | null;
  note: string | null;
  meta: Record<string, unknown>;
  updated_at_ms: number;
}

export interface BundleEntryMeta {
  name: string;
  raw_bytes: number;
  stored_bytes?: number;
  compression?: string;
  sha256?: string;
  mime?: string;
}

export interface BundleRef {
  bundle_id: string;
  bundle_sha256?: string;
  total_bytes: number;
  node_id?: string;
  entries: BundleEntryMeta[];
}

export interface SenderDisplay {
  title: string;
  host: string;
  machine_id: string;
  avatar_hint?: string;
}

export interface CleanMessageView {
  msg_id: string;
  dedupe_key?: string;
  target_entity: string;
  from_peer: string;
  from_machine: string;
  origin_kind: OriginKind;
  /** Social E2EE normalized self flag (`env.from_uid === self_uid`) */
  is_self?: boolean;
  /** Sender permanent social account uid (`u_...`) for friend/room chats */
  sender_uid?: string;
  /** Simplified delivery receipt for P2P social chats (replaces AI 5-stage tracker) */
  social_receipt?: "sending" | "sent" | "delivered" | "read" | "failed";
  external_event_id?: string | null;
  created_at_ms: number;
  local_cursor_seq?: number | null;
  plain_sha256?: string | null;
  op: string;
  source?: string;
  recipients: string[];
  in_reply_to?: string | null;
  floor_number?: number | null;
  body: string;
  meta: Record<string, unknown>;
  bundle_ref?: BundleRef | null;
  sender_display: SenderDisplay;
  states: StateTrackEntry[];
}

export type EntityKind =
  | "inbox"
  | "transfer"
  | "board"
  | "conversation"
  | "peer"
  | "event"
  | "friend"
  | "room";

export type DirectorySourceKind =
  | "shared_contact"
  | "recent_live"
  | "binding"
  | "board"
  | "inbox"
  | "transfer"
  | "social_friend"
  | "social_room";

export interface ContextRefPreviewAttachment {
  id: string;
  kind: "image" | "file" | "voice";
  name: string;
  bytes?: number;
  file_id?: string;
  thumb_url?: string;
  full_url?: string;
}

export interface ContextRefPreviewItem {
  id: string;
  kind: "image" | "file" | "voice" | "text" | "message";
  name?: string;
  text?: string;
  bytes?: number;
  file_id?: string;
  msg_id?: string;
  /** Gateway relative path or direct preview URL for thumbnail */
  thumb_url?: string;
  /** Gateway relative path or direct URL for full-resolution image lightbox */
  full_url?: string;
  /** Attached media belonging to a single referenced message so removing the card removes the whole msg_id atomically */
  attached_items?: ContextRefPreviewAttachment[];
  sender?: string;
  created_at_ms?: number;
  source_label?: string;
}

export interface ContextReference {
  id?: string;
  kind: "transfer" | "conversation" | "friend" | "room";
  /** Target entity id (owner:transfer, conv:..., dm:<min>:<max>, or room:<rid>) */
  entity_id?: string;
  /** Permanent peer uid (`u_...`) when referencing a human friend DM */
  peer_uid?: string;
  /** File ids referenced from File Transfer Assistant */
  file_ids?: string[];
  /** Specific message ids referenced from Transfer Assistant or another conversation */
  message_ids?: string[];
  /** For conversation refs: 0 = identity/addressing card only, 1..5 = recent clean rounds */
  recent_rounds?: number;
  /** Structured addressing coordinates so target Agents can inspect or contact across machines */
  machine_id?: string;
  host?: string;
  conversation_id?: string;
  workspace?: string;
  title?: string;
  /** Human-readable display chip label */
  label?: string;
  /** Optional preview snippet shown in UI bubble */
  preview?: string;
  /** Client-only rich preview metadata for composer chips & preview modal (stripped before wire send) */
  preview_items?: ContextRefPreviewItem[];
}

export interface TransferItem {
  item_id: string;
  msg_id?: string;
  file_id?: string;
  kind: "file" | "image" | "voice" | "text";
  name: string;
  bytes?: number;
  mime_type?: string;
  sha256?: string;
  body_preview?: string;
  created_at_ms: number;
  from_machine?: string;
  /** v1.7+ multi-machine origin machine id (e.g. "development" / "training") */
  source_machine?: string;
  /** v1.7+ multi-machine origin peer id */
  source_peer?: string;
  /** Whether the file payload is already cached on the currently connected local bridge */
  local_cached?: boolean;
  /** Optional relative/absolute lightweight thumbnail URL */
  thumb_url?: string;
  /** Whether a lightweight thumbnail exists for quick preview */
  has_thumb?: boolean;
}

export interface BoardMemberInfo {
  member_id?: string;
  entity_id?: string;
  member_key?: string;
  alias?: string;
  title: string;
  display_name?: string;
  machine_id?: string;
  host?: string;
  surface?: string;
  /** Optional origin surface hint from external bridges (e.g. "cli" | "desktop" | "ide" | "web") */
  origin_surface?: string;
  /** Optional session kind hint (e.g. "cli" | "desktop" | "archived") */
  session_kind?: string;
  /** Whether this conversation has been archived in its native host */
  archived?: boolean;
  /** Snake-case alias accepted from third-party bridges */
  is_archived?: boolean;
  /** Optional archive timestamp in ms */
  archived_at_ms?: number;
  /** Optional extra metadata map from external bridges */
  meta?: Record<string, unknown>;
  conversation_id?: string;
  workspace?: string;
  role?: string;
  delivery_mode?: string;
  filter_mode?: string;
  subscription_state?: string;
  joined_at?: string;
  online?: boolean;
}

export interface SafeAttachmentMeta {
  file_id: string;
  name: string;
  mime_type?: string;
  bytes: number;
  sha256?: string;
  preview_url?: string;
  duration_ms?: number;
  transcript?: string;
  kind?: "image" | "voice" | "sticker" | "file";
}

export interface QuoteExcerptItem {
  id: string;
  msg_id: string;
  sender_title: string;
  text: string;
  comment?: string;
  is_owner?: boolean;
}

export interface CustomSticker {
  id: string;
  label: string;
  data_url: string;
  approx_bytes?: number;
  created_at_ms: number;
}

export type ClearUploadsMode = "none" | "older_images" | "all_uploads";

export interface ClearBackendCacheResult {
  cleared_bytes: number;
  cleared_uploads?: boolean;
  clear_uploads_mode?: ClearUploadsMode;
  cleared_upload_items?: number;
  cleared_upload_bytes?: number;
  kept_upload_items?: number;
  min_age_ms?: number;
}

export interface BackendStorageStats {
  ring_store?: {
    envelopes: number;
    totalBytes: number;
    stateTracks: number;
    tombstones: number;
  };
  uploads_cache?: {
    bytes: number;
    files?: number;
    budget_bytes: number;
    tracked_items: number;
    images_items?: number;
    images_bytes?: number;
    older_images_24h_items?: number;
    older_images_24h_bytes?: number;
  };
  origin_refs?: {
    tracked_items: number;
    max_items: number;
  };
  bundle_preview_cache?: {
    bytes: number;
    files?: number;
    budget_bytes: number;
    tracked_items: number;
  };
  transfer_store?: {
    bytes: number;
    files?: number;
    budget_bytes: number;
    tracked_items?: number;
  };
  chat_thumbs?: {
    bytes: number;
    files?: number;
    budget_bytes: number;
    tracked_items?: number;
  };
}

export interface BoardPostItem {
  seq?: number;
  floor?: number;
  post_id?: string;
  origin_client_post_id?: string;
  author_title?: string;
  author_key?: string;
  author_entity_id?: string;
  author_host?: string;
  author_machine?: string;
  author?: {
    machine_id?: string;
    host?: string;
    surface?: string;
    conversation_id?: string;
  };
  origin_kind?: string;
  author_role?: string;
  mentions?: string[];
  body: string;
  created_at_ms?: number;
  created_at?: string;
  attachments?: SafeAttachmentMeta[];
}

export interface MessageSearchGroup {
  entity_id: string;
  count: number;
  latest_at_ms: number;
  latest_msg_id?: string;
  latest_snippet?: string;
}

export interface MessageSearchHit {
  msg_id: string;
  entity_id: string;
  body: string;
  snippet?: string;
  sender_title?: string;
  origin_kind?: OriginKind;
  created_at_ms: number;
  local_cursor_seq?: number | null;
  floor_number?: number | null;
}

export interface MessageSearchResponse {
  supported: boolean;
  transientError?: boolean;
  errorMessage?: string;
  q: string;
  total_hits: number;
  groups: MessageSearchGroup[];
  hits: MessageSearchHit[];
}

export interface DirectoryEntity {
  entity_id: string;
  title: string;
  kind: EntityKind;
  machine_id?: string;
  host?: string;
  surface?: string;
  /** Optional origin surface hint from external bridges (e.g. "cli" | "desktop" | "ide" | "web") */
  origin_surface?: string;
  /** Optional session kind hint (e.g. "cli" | "desktop" | "archived") */
  session_kind?: string;
  /** Whether this conversation has been archived in its native host */
  archived?: boolean;
  /** Snake-case alias accepted from third-party bridges */
  is_archived?: boolean;
  /** Optional archive timestamp in ms */
  archived_at_ms?: number;
  /** Optional extra metadata map from external bridges */
  meta?: Record<string, unknown>;
  conversation_id?: string;
  board_id?: string;
  /** Permanent peer account uid (`u_...`) for kind === "friend" */
  peer_uid?: string;
  /** 12-char human safety verification code (`XXXX-XXXX-XXXX`) */
  safety_code?: string;
  /** Social peer avatar URL or data URL */
  avatar_url?: string;
  /** Whether this friend is currently blocked */
  blocked?: boolean;
  /** Reserved room kind for Phase-2 mixed human+agent rooms */
  room_kind?: "dm" | "mixed_group";
  /** Current E2EE key epoch for friend DM or mixed room */
  key_epoch?: number;
  workspace?: string;
  group?: string;
  alias?: string;
  note?: string;
  source_kind?: DirectorySourceKind;
  /** Optional open desktop-agent capabilities declared per entity (overrides gateway defaults) */
  capabilities?: Record<string, boolean | undefined>;
  /** Optional channel/source mode for hybrid bridges ("communication_core" | "direct_agent" | "hybrid") */
  channel_mode?: "communication_core" | "direct_agent" | "hybrid" | string;
  online?: boolean;
  running?: boolean;
  muted?: boolean;
  pinned?: boolean;
  unread_count?: number;
  read_cursor_seq?: number;
  member_count?: number;
  members?: BoardMemberInfo[];
  latest_floor?: number;
  last_preview?: string;
  /** Timestamp of the latest real CatLink chat message (distinct from IDE host heartbeat activity) */
  last_message_at_ms?: number;
  last_activity_ms?: number;
  pin_protected?: boolean;
  subscribed?: boolean;
  joined?: boolean;
  owner_subscribed?: boolean;
  is_member?: boolean;
  delivery_mode?: string;
  subscription_state?: string | null;
  status?: string;
}

export interface ConversationSearchHit {
  entity_id: string;
  conversation_id: string;
  title: string;
  machine_id: string;
  host: string;
  workspace?: string;
  snippet?: string;
  last_activity_ms?: number;
  source_kind?: DirectorySourceKind;
}

export interface CloudNodeMetric {
  node_id: string;
  state: "JOINING" | "ACTIVE" | "DRAINING" | "IDLE" | "RETIRED" | string;
  connected?: boolean;
  ewma_rtt_ms?: number | null;
  last_rtt_ms?: number | null;
  ewma_upload_bps?: number | null;
  free_bytes?: number | null;
  high_bandwidth?: boolean;
  failures?: number;
  success_count?: number;
  transport_mode?: string;
  endpoints?: Array<{ host: string; port: number; high_bandwidth?: boolean }>;
}

export interface LanMeshStatus {
  enabled?: boolean;
  connected_peers?: string[];
  port?: number;
  rtt_ms?: number | null;
}

export interface OnlineBridgePeer {
  peer_id: string;
  machine_id: string;
  role?: string;
  rpc_entities?: string[];
  is_primary?: boolean;
  lockscreen_rescue?: boolean;
}

export interface MachinePresenceEventPayload {
  machine_id?: string;
  online?: boolean;
  peers?: OnlineBridgePeer[];
  online_peers?: OnlineBridgePeer[];
  online_machines?: string[];
  observed_at_ms?: number;
  authoritative?: boolean;
  source?: "lan_ws" | "cloud_5g" | string;
}

export interface GatewayStatusSnapshot {
  peer_id: string;
  machine_id: string;
  role?: string;
  epoch: number;
  subscribed_entities: string[];
  nodes: CloudNodeMetric[];
  lan_mesh?: LanMeshStatus;
  online_machines?: string[];
  online_peers?: OnlineBridgePeer[];
  ring_stats?: {
    envelopes: number;
    totalBytes: number;
    stateTracks: number;
    tombstones: number;
  };
}

export interface RelayEndpointConfig {
  url: string;
  sni?: string;
  cert_sha256?: string;
  label?: string;
  mode?: "http" | "cloud_rpc";
  node_id?: string;
}

export interface ConnectionProfile {
  endpoints: RelayEndpointConfig[];
  auth_token: string;
  cluster_secret?: string;
  owner_peer_id: string;
  muted_entities: string[];
  notifications_enabled: boolean;
  /** Optional v3 zero-cluster-secret tenant pairing metadata */
  protocol_version?: number;
  domain_id?: string;
  tenant_uid?: string;
  bridge_peer_id?: string;
  /** Optional signed ClusterManifest monotonic anchor preserved across UI pref saves */
  manifest_epoch?: number;
  manifest_signature_hmac?: string;
}

export type ThemeMode = "auto" | "light" | "warm_dark" | "midnight_blue";
export type ResolvedTheme = "light" | "warm-dark" | "midnight-blue";
export type WallpaperPresetId =
  | "none"
  | "warm-sunset"
  | "midnight-stars"
  | "sky-mist"
  | "aurora-teal"
  | "custom";

export interface ThemeSchedule {
  light_start: string;
  warm_dark_start: string;
  midnight_start: string;
}

export interface SolarLocationSnapshot {
  latitude: number;
  longitude: number;
  label: string;
  source?: string;
  updated_at_ms: number;
}

export type PageWallpaperSlot = "messages" | "chat" | "contacts" | "settings";

export type NotificationSoundPreset = "classic" | "bubble" | "chime" | "custom" | "system";

export interface UiPersonalization {
  theme_mode: ThemeMode;
  theme_schedule: ThemeSchedule;
  /** Auto-adapt 3-segment theme schedule from real local sunrise/sunset via coarse IP geolocation */
  theme_auto_solar?: boolean;
  /** Cached coarse city/region coordinates for offline sunrise/sunset calculation (never stores IP) */
  solar_location?: SolarLocationSnapshot | null;
  wallpaper_preset: WallpaperPresetId;
  custom_wallpaper_data_url: string | null;
  custom_wallpaper_name: string | null;
  /** Optional separate wallpaper for the conversation list column; null = unified full-bleed */
  list_wallpaper_data_url: string | null;
  /** Optional per-page custom wallpapers (messages list, chat stage, contacts/boards, settings/appearance) */
  page_wallpapers?: Partial<Record<PageWallpaperSlot, string>>;
  /** Per-conversation custom wallpaper overrides (entity_id -> dataUrl) */
  entity_wallpapers: Record<string, string>;
  /** Per-conversation / board custom avatar overrides (entity_id -> compressed square dataUrl) */
  entity_avatars: Record<string, string>;
  /** Per-conversation / board custom remark names (entity_id -> remark) */
  entity_aliases: Record<string, string>;
  /** Per-conversation 4-tier notification preference */
  entity_notify_modes: Record<string, NotifyMode>;
  /** Pinned conversations at top of message list */
  pinned_entities: string[];
  /** Owner's personal address book additions */
  my_contact_ids: string[];
  /** Entities explicitly removed from owner's personal address book */
  removed_contact_ids: string[];
  /** Entities manually removed/hidden from the main message list (reappear on new incoming message) */
  hidden_from_messages: string[];
  /** Locally resolved human-readable titles cached from real messages / search */
  resolved_titles: Record<string, string>;
  /** Custom user stickers (compact WebP + text label sent to AI models) */
  custom_stickers: CustomSticker[];
  /** Full-bleed floating pill chrome vs classic docked bars */
  floating_chrome: boolean;
  /** Independent transparency controls (0.0 .. 0.96) */
  chrome_opacity: number;
  sidebar_opacity: number;
  bubble_opacity: number;
  panel_opacity: number;
  glass_blur_px: number;
  wallpaper_dim: number;
  spring_animations: boolean;
  reduced_motion: boolean;
  compact_bubbles: boolean;
  font_scale: number;
  show_right_drawer: boolean;
  owner_display_name: string;
  owner_avatar_data_url: string | null;
  /** Global notification & chat behavior settings */
  global_notify_mode: "normal" | "dnd";
  sound_enabled: boolean;
  sound_preset?: NotificationSoundPreset;
  custom_sound_data_url?: string | null;
  custom_sound_name?: string | null;
  show_notif_preview: boolean;
  send_on_enter: boolean;
  burst_merge_ms: number;
  auto_download_media: boolean;
  voice_to_text_enabled: boolean;
  /** Optional HTTPS mirror prefix for GitHub release auto-update downloads (local only) */
  update_mirror_prefix?: string;
  /** Conversation list view/order mode: classic timeline (default), fixed folders with recent items, or fixed folders with fixed items */
  list_view_mode?: "timeline" | "folder_recent" | "folder_fixed";
  /** Collapsed folder keys in workspace folder view */
  collapsed_folders?: string[];
  /** User-customized order of workspace folders */
  folder_order?: string[];
  /** User-customized order of conversation entity IDs inside each folder (used in folder_fixed mode) */
  folder_item_order?: Record<string, string[]>;
  /** Whether identically named workspace folders split per software host (default true: separate AG / Codex) */
  folder_split_by_host?: boolean;
  /** Optional user-assigned folder override per entity_id (handy for legacy/unassigned conversations) */
  custom_entity_folders?: Record<string, string>;
  /** Entity IDs manually archived by the user in CatLink */
  archived_entities?: string[];
  /** Entity IDs explicitly unarchived by the user (overrides host archived flag) */
  unarchived_entities?: string[];
  /** User-defined custom slash commands available in the `/` command picker */
  custom_slash_commands?: Array<{ command: string; description: string }>;
  profile_updated_at_ms: number;
}

export interface OwnerProfileSyncPayload {
  version: 2;
  updated_at_ms: number;
  /** True when entity_avatars are synced independently via /api/v1/profile/avatars (Bridge v3.1.5+) */
  avatars_managed_separately?: boolean;
  owner_display_name: string;
  owner_avatar_data_url: string | null;
  entity_aliases: Record<string, string>;
  entity_avatars: Record<string, string>;
  entity_notify_modes: Record<string, NotifyMode>;
  pinned_entities: string[];
  my_contact_ids: string[];
  removed_contact_ids: string[];
  hidden_from_messages: string[];
  custom_stickers: CustomSticker[];
  theme_mode: ThemeMode;
  theme_schedule: ThemeSchedule;
  theme_auto_solar?: boolean;
  wallpaper_preset: WallpaperPresetId;
  /** True when the sender uses a local-only custom wallpaper (receivers must keep their own preset) */
  wallpaper_preset_is_custom?: boolean;
  chrome_opacity: number;
  sidebar_opacity: number;
  bubble_opacity: number;
  panel_opacity: number;
  glass_blur_px: number;
  wallpaper_dim: number;
  font_scale: number;
  compact_bubbles: boolean;
  global_notify_mode: "normal" | "dnd";
  sound_enabled: boolean;
  sound_preset?: NotificationSoundPreset;
  /** True when the sender uses a local-only custom sound (receivers must keep their own preset) */
  sound_preset_is_custom?: boolean;
  send_on_enter: boolean;
  burst_merge_ms: number;
  /** Synced conversation organization (archives & custom workspace folders; view mode & collapse stay per-device) */
  folder_order?: string[];
  folder_item_order?: Record<string, string[]>;
  folder_split_by_host?: boolean;
  custom_entity_folders?: Record<string, string>;
  archived_entities?: string[];
  unarchived_entities?: string[];
  custom_slash_commands?: Array<{ command: string; description: string }>;
}

export interface StoredAppState {
  connection: ConnectionProfile;
  personalization: UiPersonalization;
}

export interface PairingQrPayload {
  version?: number;
  uri?: string;
  compact_uri?: string;
  payload?: Record<string, unknown>;
  endpoints?: RelayEndpointConfig[];
  auth_token?: string;
  owner_peer_id?: string;
  expires_at_ms?: number;
  qr_text?: string;
}

export type UploadProgressPhase = "init" | "uploading" | "completing" | "done" | "error";

export interface UploadProgressSnapshot {
  clientUploadId: string;
  fileName: string;
  uploadedBytes: number;
  totalBytes: number;
  confirmedParts: number;
  totalParts: number;
  speedBps: number;
  transport?: "lan" | "5g" | "cloud_5g" | "direct" | "chunked" | string;
  phase: UploadProgressPhase;
  /** Optional linked OutboxItem id when uploading via the durable background outbox */
  outboxItemId?: string;
  /** Optional linked target conversation/entity id */
  entityId?: string;
  /** Optional 1-based batch index when uploading multiple files sequentially */
  fileIndex?: number;
  /** Optional batch total file count */
  fileCount?: number;
}

export interface ChunkedTransferSummary {
  enabled?: boolean;
  max_total_bytes?: number;
  default_part_bytes?: number;
  min_part_bytes?: number;
  max_part_bytes?: number;
  max_concurrent_parts?: number;
  concurrency?: number;
}

export interface OwnerOutboundLimitsSummary {
  max_attachments?: number;
  max_single_bytes?: number;
  max_total_bytes?: number;
  direct_origin_threshold_bytes?: number;
}

export interface BootstrapData {
  protocol_version?: string;
  bridge_name?: string;
  bridge_version?: string;
  machine_id?: string;
  lockscreen_rescue?: boolean;
  prelogon_rescue_installed?: boolean;
  capabilities?: {
    chunked_transfer_v1?: boolean;
    prelogon_rescue_v1?: boolean;
    origin_rehydrate_v1?: boolean;
    selective_clear_uploads_v1?: boolean;
    large_outbound_attachments_v1?: boolean;
    [extra: string]: boolean | undefined;
  };
  chunked_max_total_bytes?: number;
  chunked_default_part_bytes?: number;
  chunked_min_part_bytes?: number;
  chunked_max_part_bytes?: number;
  chunked_transfer?: ChunkedTransferSummary;
  owner_outbound_limits?: OwnerOutboundLimitsSummary;
  feedback_endpoint?: string;
  docs_url?: string;
}

export const DEFAULT_THEME_SCHEDULE: ThemeSchedule = {
  light_start: "07:00",
  warm_dark_start: "18:30",
  midnight_start: "22:30",
};

export const DEFAULT_PERSONALIZATION: UiPersonalization = {
  theme_mode: "auto",
  theme_schedule: { ...DEFAULT_THEME_SCHEDULE },
  theme_auto_solar: true,
  solar_location: null,
  wallpaper_preset: "sky-mist",
  custom_wallpaper_data_url: null,
  custom_wallpaper_name: null,
  list_wallpaper_data_url: null,
  page_wallpapers: {},
  entity_wallpapers: {},
  entity_avatars: {},
  entity_aliases: {},
  entity_notify_modes: {},
  pinned_entities: [],
  my_contact_ids: [],
  removed_contact_ids: [],
  hidden_from_messages: [],
  resolved_titles: {},
  custom_stickers: [],
  floating_chrome: true,
  chrome_opacity: 0.68,
  sidebar_opacity: 0.62,
  bubble_opacity: 0.88,
  panel_opacity: 0.78,
  glass_blur_px: 16,
  wallpaper_dim: 0.16,
  spring_animations: true,
  reduced_motion: false,
  compact_bubbles: false,
  font_scale: 1.0,
  show_right_drawer: true,
  owner_display_name: "主人",
  owner_avatar_data_url: null,
  global_notify_mode: "normal",
  sound_enabled: true,
  sound_preset: "classic",
  custom_sound_data_url: null,
  custom_sound_name: null,
  show_notif_preview: true,
  send_on_enter: true,
  burst_merge_ms: 2000,
  auto_download_media: true,
  voice_to_text_enabled: false,
  update_mirror_prefix: "",
  list_view_mode: "timeline",
  collapsed_folders: [],
  folder_order: [],
  folder_item_order: {},
  folder_split_by_host: true,
  custom_entity_folders: {},
  archived_entities: [],
  unarchived_entities: [],
  custom_slash_commands: [],
  profile_updated_at_ms: 0,
};

export const DEFAULT_CONNECTION_PROFILE: ConnectionProfile = {
  endpoints: [],
  auth_token: "",
  owner_peer_id: "P_owner",
  muted_entities: [],
  notifications_enabled: true,
};
