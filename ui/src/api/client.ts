import {
  detectPlatform,
  emitAndroidAttachmentCachedFromNative,
  emitAndroidAttachmentProgressFromNative,
  emitAndroidIpGeoFromNative,
  emitAndroidVoicePermissionFromNative,
  forceReconnectAndroidNative,
  getAndroidConnectionState,
  getAndroidLocalBridgeUrl,
} from "./platform";
import { appendDiagLog } from "../utils/diagLog";
import {
  shouldSuppressDuplicateConnEmit,
  type ConnEmitSnapshot,
} from "../utils/foregroundSync";
import { resolveAndroidSocialInvokeResult } from "../social/socialClient";
import {
  TRANSFER_ENTITY_ID,
  hostFilterToApiValue,
  isGenericOrRawTitle,
  looksLikeRawConversationId as isRawId,
  parseEntityCoordinates,
} from "../utils/entityHelpers";
import type {
  BackendStorageStats,
  BoardMemberInfo,
  BoardPostItem,
  BundleRef,
  ChunkedTransferSummary,
  CleanMessageView,
  ClearBackendCacheResult,
  ClearUploadsMode,
  ConnectionProfile,
  ContextReference,
  ConversationSearchHit,
  DirectoryEntity,
  DirectorySourceKind,
  GatewayStatusSnapshot,
  MessageSearchGroup,
  MessageSearchHit,
  MessageSearchResponse,
  OwnerOutboundLimitsSummary,
  OwnerProfileSyncPayload,
  PairingQrPayload,
  StateTrackEntry,
  TransferItem,
  UploadProgressSnapshot,
} from "./types";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  ChunkedUploadHttpError,
  DEFAULT_CHUNKED_TRANSFER_CONFIG,
  LEGACY_SINGLE_UPLOAD_MAX_BYTES,
  generateClientUploadId,
  isLegacyUnsupportedChunkedError,
  resolveChunkedTransferConfig,
  uploadFileChunked,
  type ChunkedTransferConfig,
} from "../utils/chunkedUpload";
import {
  formatRemotePrivacyWarning,
  isUnsupportedWarmupStatus,
  mapTransportForGateway,
  normalizeRemoteDeviceCard,
  normalizeRemotePrepareResponse,
  normalizeRemotePrivacyMode,
  normalizeRemoteWarmupResponse,
} from "../utils/remotePrefs";
import type {
  FetchRemoteDevicesOptions,
  FetchRemoteDevicesResult,
} from "../utils/remoteDeviceList";
import { normalizeTransferItem } from "../utils/multiMachineSync";
import {
  normalizeCapabilitiesMap,
  type GatewayBootstrapPayload,
  type GatewayCapabilities,
  type SlashCommandItem,
} from "../utils/agentProtocol";
import { cleanNativeConversationTitle } from "../utils/nativeAgentFormat";
import {
  isTerminalSessionClosedError,
  isTerminalUnsupportedError,
} from "../utils/remoteTerminal";
import type {
  RemoteClipboardPayload,
  RemoteDeviceCard,
  RemotePrepareRequest,
  RemotePrepareResponse,
  RemotePrivacyPrefMode,
  RemotePrivacyToggleResult,
  RemoteTerminalOpenRequest,
  RemoteTerminalOpenResponse,
  RemoteTerminalOutputChunk,
  RemoteTerminalPollResponse,
  RemoteWarmupResult,
} from "./remoteTypes";
import {
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "../utils/messagePreview";

const SAFE_TARGET_MACHINE_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function sanitizeTargetMachineHeader(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_TARGET_MACHINE_RE.test(trimmed) ? trimmed : undefined;
}

export class GatewayHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

function createAbortError(message = "操作已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Computes bounded single-shot upload timeout so small uploads fail fast when a local desktop
 * gateway or remote peer is frozen instead of sitting at 0% for 90+ seconds.
 */
export function computeSingleUploadTimeoutMs(
  fileBytes: number,
  isDesktopLocalLoopback: boolean
): number {
  const safeBytes = Math.max(0, Number.isFinite(fileBytes) ? fileBytes : 0);
  const MiB = 1024 * 1024;
  if (isDesktopLocalLoopback) {
    if (safeBytes <= 4 * MiB) return 20_000;
    if (safeBytes <= 16 * MiB) return 45_000;
    const extraSteps = Math.ceil((safeBytes - 16 * MiB) / (10 * MiB));
    return Math.min(180_000, 45_000 + extraSteps * 20_000);
  }
  if (safeBytes <= 2 * MiB) return 35_000;
  if (safeBytes <= 16 * MiB) return 75_000;
  const extraSteps = Math.ceil((safeBytes - 16 * MiB) / (10 * MiB));
  return Math.min(240_000, 75_000 + extraSteps * 25_000);
}

export interface GatewayEnvelope<T> {
  ok: boolean;
  data?: T;
  error_code?: string;
  error_message?: string;
}

export interface GatewayRealtimeEvent {
  type:
    | "hello"
    | "message"
    | "message_delta"
    | "message_upsert"
    | "agent_block_upsert"
    | "conversation_run_state"
    | "interactive_prompt"
    | "owner_notification"
    | "state_update"
    | "presence_update"
    | "profile_sync"
    | "topology_updated"
    | "drain_notice"
    | "peer_presence"
    | "machine_presence"
    | "range_sync_complete"
    | "read_sync"
    | "conversation_pref_updated"
    | "directory_updated"
    | "pong"
    | "subscribed"
    | "native_status"
    | "open_entity"
    | "open_pairing_uri"
    | "bridge_ready"
    | "ime_changed"
    | "ip_geo_result"
    | "voice_permission_result"
    | "transfer_item_deleted"
    | "remote_devices_updated"
    | "social_friend_updated"
    | "social_friend_removed"
    | "social_device_revoked"
    | "social_presence_updated"
    | "social_room_updated"
    | "upload_progress"
    | "outbox_bg_task_update"
    | string;
  data?: unknown;
}

interface RawDirectoryResponse {
  owner_peer_id?: string;
  local_machine_id?: string;
  sections?: {
    inbox?: Array<Record<string, unknown>>;
    transfer?: Array<Record<string, unknown>>;
    friends?: Array<Record<string, unknown>>;
    rooms?: Array<Record<string, unknown>>;
    boards?: Array<Record<string, unknown>>;
    conversations?: Array<Record<string, unknown>>;
    recent?: Array<Record<string, unknown>>;
    archived?: Array<Record<string, unknown>>;
    cli?: Array<Record<string, unknown>>;
    devices?: Array<Record<string, unknown>>;
  };
  ring_summaries?: Array<Record<string, unknown>>;
  entities?: DirectoryEntity[];
}

export function looksLikeRawConversationId(title: string, convId?: string): boolean {
  return isRawId(title, convId);
}

function inferSourceKind(
  raw: Record<string, unknown>,
  fallbackKind: DirectoryEntity["kind"]
): DirectorySourceKind {
  const explicit = raw.source_kind ?? raw.source;
  if (
    explicit === "shared_contact" ||
    explicit === "recent_live" ||
    explicit === "binding" ||
    explicit === "board" ||
    explicit === "inbox" ||
    explicit === "transfer"
  ) {
    return explicit;
  }
  if (fallbackKind === "inbox") return "inbox";
  if (fallbackKind === "transfer") return "transfer";
  if (fallbackKind === "board") return "board";
  if (raw.alias || raw.group || raw.note) return "shared_contact";
  if (raw.running === true || raw.online === true || raw.workspace) return "recent_live";
  return "binding";
}

import {
  deriveLastMessagePreview,
  type RawLastMessageSummary,
} from "../utils/messagePreview";

export { deriveLastMessagePreview };

function normalizeDirectoryItem(
  raw: Record<string, unknown>,
  fallbackKind: DirectoryEntity["kind"]
): DirectoryEntity {
  const lastMsg = raw.last_message as RawLastMessageSummary | null | undefined;
  const entityId = String(
    raw.entity_id ??
      (raw.board_id ? `board:${raw.machine_id ?? "development"}:${raw.board_id}` : raw.conversation_id ?? "")
  );
  const parsedCoords = parseEntityCoordinates({
    entity_id: entityId,
    machine_id: raw.machine_id ? String(raw.machine_id) : undefined,
    host: raw.host ? String(raw.host) : undefined,
    conversation_id: raw.conversation_id ? String(raw.conversation_id) : undefined,
    board_id: raw.board_id ? String(raw.board_id) : undefined,
  });
  const convId = parsedCoords.conversation_id;
  let title = String(raw.title ?? raw.name ?? entityId);
  if (
    isGenericOrRawTitle(title, convId) &&
    lastMsg?.sender_display?.title &&
    !isGenericOrRawTitle(lastMsg.sender_display.title, convId)
  ) {
    title = lastMsg.sender_display.title;
  }
  const cleanedTitle = cleanNativeConversationTitle(title);
  if (cleanedTitle) {
    title = cleanedTitle;
  }

  const rawMembers = Array.isArray(raw.members) ? (raw.members as BoardMemberInfo[]) : undefined;
  const rawMemberCount = raw.member_count !== undefined ? Number(raw.member_count) : undefined;
  const effectiveMemberCount =
    rawMemberCount !== undefined && rawMemberCount > 0
      ? rawMemberCount
      : rawMembers && rawMembers.length > 0
        ? rawMembers.length
        : rawMemberCount;

  return {
    entity_id: entityId,
    title,
    kind: (raw.kind as DirectoryEntity["kind"]) || fallbackKind,
    machine_id: parsedCoords.machine_id,
    host: parsedCoords.host,
    surface: raw.surface ? String(raw.surface) : undefined,
    origin_surface: raw.origin_surface
      ? String(raw.origin_surface)
      : raw.originator
        ? String(raw.originator)
        : undefined,
    session_kind: raw.session_kind ? String(raw.session_kind) : undefined,
    archived: typeof raw.archived === "boolean" ? raw.archived : undefined,
    is_archived: typeof raw.is_archived === "boolean" ? raw.is_archived : undefined,
    archived_at_ms:
      typeof raw.archived_at_ms === "number" && Number.isFinite(raw.archived_at_ms) && raw.archived_at_ms > 0
        ? raw.archived_at_ms
        : typeof raw.archived_at === "number" && Number.isFinite(raw.archived_at) && raw.archived_at > 0
          ? raw.archived_at
          : undefined,
    meta:
      raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)
        ? (raw.meta as Record<string, unknown>)
        : undefined,
    conversation_id: convId,
    board_id: parsedCoords.board_id,
    workspace: raw.workspace
      ? String(raw.workspace)
      : raw.project_name
        ? String(raw.project_name)
        : undefined,
    group: raw.group ? String(raw.group) : undefined,
    alias: raw.alias ? String(raw.alias) : undefined,
    note: raw.note ? String(raw.note) : undefined,
    source_kind: inferSourceKind(raw, fallbackKind),
    capabilities: raw.capabilities && typeof raw.capabilities === "object"
      ? normalizeCapabilitiesMap(raw.capabilities)
      : undefined,
    channel_mode: typeof raw.channel_mode === "string" ? raw.channel_mode : undefined,
    online:
      raw.online !== undefined && raw.online !== null
        ? Boolean(raw.online)
        : raw.running === true
          ? true
          : undefined,
    running: raw.running !== undefined && raw.running !== null ? Boolean(raw.running) : undefined,
    muted: Boolean(raw.muted),
    pinned: Boolean(raw.pinned),
    unread_count: Number(raw.unread_count ?? 0) || 0,
    read_cursor_seq: Number(raw.read_cursor_seq ?? 0) || 0,
    member_count: effectiveMemberCount,
    members: rawMembers,
    latest_floor: raw.latest_floor !== undefined ? Number(raw.latest_floor) : undefined,
    subscribed: raw.subscribed !== undefined ? Boolean(raw.subscribed) : undefined,
    joined: raw.joined !== undefined ? Boolean(raw.joined) : undefined,
    owner_subscribed: raw.owner_subscribed !== undefined ? Boolean(raw.owner_subscribed) : undefined,
    is_member: typeof raw.is_member === "boolean" ? raw.is_member : undefined,
    delivery_mode: typeof raw.delivery_mode === "string" ? raw.delivery_mode : undefined,
    subscription_state:
      raw.subscription_state === null
        ? null
        : typeof raw.subscription_state === "string"
          ? raw.subscription_state
          : undefined,
    status: typeof raw.status === "string" ? raw.status : undefined,
    last_preview: deriveLastMessagePreview(lastMsg, raw.last_preview),
    last_message_at_ms:
      typeof lastMsg?.created_at_ms === "number" && Number.isFinite(lastMsg.created_at_ms) && lastMsg.created_at_ms > 0
        ? lastMsg.created_at_ms
        : typeof raw.last_message_at_ms === "number" && Number.isFinite(raw.last_message_at_ms) && raw.last_message_at_ms > 0
          ? raw.last_message_at_ms
          : typeof raw.last_created_at_ms === "number" && Number.isFinite(raw.last_created_at_ms) && raw.last_created_at_ms > 0
            ? raw.last_created_at_ms
            : undefined,
    last_activity_ms:
      typeof raw.last_activity_ms === "number"
        ? raw.last_activity_ms
        : typeof raw.last_active_at_ms === "number"
          ? raw.last_active_at_ms
          : typeof lastMsg?.created_at_ms === "number"
            ? lastMsg.created_at_ms
            : undefined,
  };
}

export class CatLinkGatewayClient {
  private profile: ConnectionProfile;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongDeadlineTimer: number | null = null;
  private backoffMs = 1500;
  private disposed = false;
  private listeners = new Set<(ev: GatewayRealtimeEvent) => void>();
  private statusListeners = new Set<(connected: boolean, detail: string) => void>();
  private boundNativeHandler: ((rawJson: string) => void) | null = null;
  private lastConnEmit: ConnEmitSnapshot | null = null;
  private bootstrapProbeCache: GatewayBootstrapPayload | null = null;
  private bootstrapUnsupported = false;
  private chunkedTransferConfig: ChunkedTransferConfig = { ...DEFAULT_CHUNKED_TRANSFER_CONFIG };

  constructor(profile: ConnectionProfile) {
    this.profile = profile;
  }

  updateProfile(profile: ConnectionProfile, options?: { forceReconnect?: boolean }): void {
    const prevBase = this.getEffectiveBaseUrl();
    const prevToken = this.profile.auth_token.trim();
    const prevEndpointsSig = JSON.stringify(this.profile.endpoints);
    this.profile = profile;
    const nextBase = this.getEffectiveBaseUrl();
    const nextToken = this.profile.auth_token.trim();
    const nextEndpointsSig = JSON.stringify(this.profile.endpoints);
    const transportChanged =
      prevBase !== nextBase || prevToken !== nextToken || prevEndpointsSig !== nextEndpointsSig;
    if (transportChanged || options?.forceReconnect) {
      this.bootstrapProbeCache = null;
      this.bootstrapUnsupported = false;
      this.chunkedTransferConfig = { ...DEFAULT_CHUNKED_TRANSFER_CONFIG };
    }
    if (options?.forceReconnect) {
      this.forceReconnect("profile_updated");
      return;
    }
    if (detectPlatform() !== "android" && transportChanged) {
      this.disconnectWs();
      if (this.hasCredentials()) {
        this.connectRealtime();
      }
    }
  }

  forceReconnect(reason = "manual"): void {
    if (this.disposed) return;
    appendDiagLog("INFO", "NET", `forceReconnect(${reason})`);
    if (detectPlatform() === "android") {
      this.emitConn(false, "正在重新建立加密连接...");
      forceReconnectAndroidNative(reason);
      window.setTimeout(() => {
        if (this.disposed) return;
        const st = getAndroidConnectionState();
        if (st && (st.connected || st.label || st.reason)) {
          this.emitConn(st.connected, st.label || st.reason);
        }
      }, 600);
      return;
    }
    this.backoffMs = 1500;
    this.disconnectWs();
    if (this.hasCredentials()) {
      this.connectRealtime();
    } else {
      this.emitConn(false, "未配置网关地址或令牌");
    }
  }

  hasCredentials(): boolean {
    return this.getEffectiveBaseUrl().length > 0 && this.profile.auth_token.trim().length > 0;
  }

  getEffectiveBaseUrl(): string {
    if (detectPlatform() === "android") {
      const bridge = getAndroidLocalBridgeUrl();
      if (bridge) return bridge.replace(/\/+$/, "");
    }
    const primary = this.profile.endpoints.find((e) => e.url.trim().length > 0);
    return primary ? primary.url.trim().replace(/\/+$/, "") : "";
  }

  onEvent(fn: (ev: GatewayRealtimeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  onConnectionChange(fn: (connected: boolean, detail: string) => void): () => void {
    this.statusListeners.add(fn);
    return () => {
      this.statusListeners.delete(fn);
    };
  }

  private emitEvent(ev: GatewayRealtimeEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // isolate subscriber error
      }
    }
  }

  private emitConn(connected: boolean, detail: string): void {
    this.lastConnEmit = { connected, detail, atMs: Date.now() };
    for (const fn of this.statusListeners) {
      try {
        fn(connected, detail);
      } catch {
        // isolate subscriber error
      }
    }
  }

  connectRealtime(): void {
    if (this.disposed) return;

    if (detectPlatform() === "android") {
      const handleNativeRaw = (rawJson: string) => {
        try {
          const parsed = JSON.parse(rawJson) as GatewayRealtimeEvent;
          if (parsed.type === "native_status") {
            const d = (parsed.data || {}) as { connected?: boolean; reason?: string; label?: string };
            const nextConnected = Boolean(d.connected);
            const label = d.label || d.reason || "";
            if (
              shouldSuppressDuplicateConnEmit(this.lastConnEmit, {
                connected: nextConnected,
                detail: label,
                atMs: Date.now(),
              })
            ) {
              return;
            }
            appendDiagLog(
              nextConnected ? "INFO" : "WARN",
              "ANDROID_LINK",
              `connected=${nextConnected} detail=${label}`
            );
            this.emitConn(nextConnected, label);
          }
          if (parsed.type === "attachment_progress") {
            emitAndroidAttachmentProgressFromNative(parsed.data);
          }
          if (parsed.type === "attachment_cached") {
            emitAndroidAttachmentCachedFromNative(parsed.data);
            return;
          }
          if (parsed.type === "ip_geo_result") {
            emitAndroidIpGeoFromNative(parsed);
            return;
          }
          if (parsed.type === "voice_permission_result") {
            emitAndroidVoicePermissionFromNative(parsed.data);
            return;
          }
          if (parsed.type === "social_invoke_result") {
            const d = (parsed.data || {}) as { req_id?: string; result?: string };
            if (d.req_id && typeof d.result === "string") {
              resolveAndroidSocialInvokeResult(d.req_id, d.result);
            }
            return;
          }
          this.emitEvent(parsed);
        } catch {
          // ignore malformed native payload
        }
      };
      this.boundNativeHandler = handleNativeRaw;
      window.__catlinkNativeEvent = handleNativeRaw;
      // Drain any early native events queued before React finished booting (e.g., notification click / deep link)
      const pending = window.__catlinkPendingEvents;
      if (Array.isArray(pending) && pending.length > 0) {
        window.__catlinkPendingEvents = [];
        for (const item of pending) {
          if (typeof item === "string") handleNativeRaw(item);
        }
      }
      // Immediately synchronize current native service connection state so Activity recreate never freezes at "初始化中..."
      const cachedState = getAndroidConnectionState();
      if (cachedState && (cachedState.connected || cachedState.label || cachedState.reason)) {
        appendDiagLog(
          "INFO",
          "ANDROID_SYNC",
          `hydrated connected=${cachedState.connected} detail=${cachedState.label || cachedState.reason}`
        );
        this.emitConn(cachedState.connected, cachedState.label || cachedState.reason);
      }
      return;
    }

    const base = this.getEffectiveBaseUrl();
    const token = this.profile.auth_token.trim();
    if (!base || !token) {
      this.emitConn(false, "未配置网关地址或令牌");
      return;
    }

    this.disconnectWs();
    const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    const wsUrl = `${wsBase}/api/v1/ws?token=${encodeURIComponent(token)}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.backoffMs = 1500;
        appendDiagLog("INFO", "WS", `connected to ${base}`);
        this.emitConn(true, "实时通道已连接");
        // Send ping every 25s and arm a dedicated 12s pong timeout so background timer throttling never false-kills healthy sockets
        this.pingTimer = window.setInterval(() => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.send(JSON.stringify({ type: "ping" }));
            if (this.pongDeadlineTimer === null) {
              this.pongDeadlineTimer = window.setTimeout(() => {
                this.pongDeadlineTimer = null;
                if (this.ws === ws) {
                  appendDiagLog("WARN", "WS", "pong timeout (>12s after ping), cycling socket");
                  try {
                    ws.close(4000, "heartbeat_timeout");
                  } catch {
                    // ignore close error
                  }
                }
              }, 12_000);
            }
          } catch {
            // ignore send error; close handler will reconnect
          }
        }, 25_000);
      };

      ws.onmessage = (msg) => {
        if (this.ws !== ws || typeof msg.data !== "string") return;
        if (this.pongDeadlineTimer !== null) {
          window.clearTimeout(this.pongDeadlineTimer);
          this.pongDeadlineTimer = null;
        }
        try {
          const parsed = JSON.parse(msg.data) as GatewayRealtimeEvent;
          if (parsed.type === "attachment_progress") {
            emitAndroidAttachmentProgressFromNative(parsed.data);
          }
          if (parsed.type === "attachment_cached") {
            emitAndroidAttachmentCachedFromNative(parsed.data);
            return;
          }
          if (parsed.type === "ip_geo_result") {
            emitAndroidIpGeoFromNative(parsed);
            return;
          }
          if (parsed.type === "voice_permission_result") {
            emitAndroidVoicePermissionFromNative(parsed.data);
            return;
          }
          if (parsed.type === "social_invoke_result") {
            const d = (parsed.data || {}) as { req_id?: string; result?: string };
            if (d.req_id && typeof d.result === "string") {
              resolveAndroidSocialInvokeResult(d.req_id, d.result);
            }
            return;
          }
          this.emitEvent(parsed);
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        appendDiagLog("WARN", "WS", "socket error detected");
        this.emitConn(false, "连接波动，正在重连...");
      };

      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.clearPing();
        if (!this.disposed) {
          appendDiagLog("WARN", "WS", `closed code=${ev.code} reason=${ev.reason || "-"} backoff=${this.backoffMs}ms`);
          this.emitConn(false, "连接断开，准备重连...");
          const delay = this.backoffMs;
          this.backoffMs = Math.min(this.backoffMs * 2, 20000);
          this.reconnectTimer = window.setTimeout(() => this.connectRealtime(), delay);
        }
      };
    } catch (err) {
      appendDiagLog("ERROR", "WS", err instanceof Error ? err.message : "WS init failed");
      this.emitConn(false, err instanceof Error ? err.message : "WS 初始化失败");
    }
  }

  private clearPing(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongDeadlineTimer !== null) {
      window.clearTimeout(this.pongDeadlineTimer);
      this.pongDeadlineTimer = null;
    }
  }

  disconnectWs(): void {
    this.clearPing();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close(1000, "client_reset");
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.boundNativeHandler) {
      if (
        typeof window !== "undefined" &&
        window.__catlinkNativeEvent === this.boundNativeHandler
      ) {
        window.__catlinkNativeEvent = undefined;
      }
      this.boundNativeHandler = null;
    }
    this.disconnectWs();
    this.lastConnEmit = null;
    this.listeners.clear();
    this.statusListeners.clear();
  }

  private async requestJson<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      timeoutMs?: number;
      skipAuth?: boolean;
      signal?: AbortSignal;
      silentStatusCodes?: number[];
      extraHeaders?: Record<string, string>;
      onResponseHeaders?: (headers: Headers) => void;
    } = {}
  ): Promise<T> {
    const base = this.getEffectiveBaseUrl();
    if (!base) {
      throw new Error("尚未配置猫猫连线网关地址");
    }
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? 15000);

    try {
      const headers: Record<string, string> = {};
      if (!options.skipAuth && this.profile.auth_token.trim()) {
        headers["Authorization"] = `Bearer ${this.profile.auth_token.trim()}`;
      }
      if (options.extraHeaders) {
        for (const [k, v] of Object.entries(options.extraHeaders)) {
          if (k && typeof v === "string" && v.trim()) {
            headers[k] = v.trim();
          }
        }
      }
      let body: string | undefined;
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json; charset=utf-8";
        body = JSON.stringify(options.body);
      }
      const resp = await fetch(`${base}${path}`, {
        method: options.method ?? "GET",
        headers,
        body,
        signal: controller.signal,
      });
      options.onResponseHeaders?.(resp.headers);
      const rawText = await resp.text();
      let json: GatewayEnvelope<T> | null = null;
      try {
        json = rawText ? (JSON.parse(rawText) as GatewayEnvelope<T>) : null;
      } catch {
        json = null;
      }
      if (!resp.ok || !json || !json.ok) {
        const msg =
          json?.error_message ||
          json?.error_code ||
          (resp.status === 401 ? "HTTP 401 UNAUTHORIZED" : `HTTP ${resp.status}`);
        if (!options.silentStatusCodes?.includes(resp.status)) {
          appendDiagLog("WARN", "HTTP", `${options.method ?? "GET"} ${path.split("?")[0]} -> ${resp.status} ${msg}`);
        }
        const errData =
          json?.data && typeof json.data === "object" && !Array.isArray(json.data)
            ? (json.data as Record<string, unknown>)
            : undefined;
        throw new GatewayHttpError(msg, resp.status, json?.error_code, errData);
      }
      return json.data !== undefined ? json.data : (json as unknown as T);
    } catch (err) {
      if (externallyAborted || options.signal?.aborted) {
        appendDiagLog("INFO", "HTTP_ABORT", `${options.method ?? "GET"} ${path.split("?")[0]} cancelled`);
        throw createAbortError();
      }
      if (timedOut || isAbortError(err)) {
        appendDiagLog("WARN", "HTTP_TIMEOUT", `${options.method ?? "GET"} ${path.split("?")[0]} timed out`);
        throw new Error("请求超时，请检查网络连接");
      }
      throw err;
    } finally {
      globalThis.clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async checkHealth(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{
    ok: boolean;
    service?: string;
    version?: string;
    bridge_version?: string;
    epoch?: number;
    capabilities?: GatewayCapabilities;
  }> {
    return this.requestJson("/api/v1/health", {
      skipAuth: true,
      timeoutMs: options?.timeoutMs ?? 5000,
      signal: options?.signal,
    });
  }

  /**
   * Probes optional open desktop-agent capabilities following the v0.6.0 fallback chain:
   * `GET /api/v1/bootstrap` (404/403/501 silently cached & ignored on legacy bridges) -> `GET /api/v1/health`.
   */
  async fetchBootstrapCapabilities(
    forceRefresh = false,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<GatewayBootstrapPayload> {
    if (!forceRefresh && this.bootstrapProbeCache) {
      return this.bootstrapProbeCache;
    }

    let bootstrapData: Record<string, unknown> | null = null;
    if (forceRefresh || !this.bootstrapUnsupported) {
      try {
        bootstrapData = await this.requestJson<Record<string, unknown>>("/api/v1/bootstrap", {
          timeoutMs: options?.timeoutMs ?? 4500,
          signal: options?.signal,
          silentStatusCodes: [403, 404, 405, 501],
        });
        this.bootstrapUnsupported = false;
      } catch (err) {
        if (isAbortError(err) || options?.signal?.aborted) {
          throw err;
        }
        const status = err instanceof GatewayHttpError ? err.status : undefined;
        if (status === 403 || status === 404 || status === 405 || status === 501) {
          this.bootstrapUnsupported = true;
        }
        bootstrapData = null;
      }
    }

    const hasBootstrapCaps =
      bootstrapData !== null &&
      typeof bootstrapData.capabilities === "object" &&
      bootstrapData.capabilities !== null;
    const hasBootstrapIdentity =
      typeof bootstrapData?.bridge_name === "string" && bootstrapData.bridge_name.trim().length > 0;

    let healthData: Record<string, unknown> | null = null;
    if (!hasBootstrapCaps || !hasBootstrapIdentity) {
      try {
        healthData = (await this.checkHealth({
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        })) as unknown as Record<string, unknown>;
      } catch (err) {
        if (isAbortError(err) || options?.signal?.aborted) {
          throw err;
        }
        healthData = null;
      }
    }

    const caps: GatewayCapabilities = {
      ...normalizeCapabilitiesMap(healthData?.capabilities),
      ...normalizeCapabilitiesMap(bootstrapData?.capabilities),
    };

    const bridgeName =
      typeof bootstrapData?.bridge_name === "string"
        ? bootstrapData.bridge_name
        : typeof healthData?.service === "string"
          ? healthData.service
          : undefined;
    const bridgeVersion =
      typeof bootstrapData?.bridge_version === "string"
        ? bootstrapData.bridge_version
        : typeof healthData?.bridge_version === "string"
          ? healthData.bridge_version
          : typeof healthData?.version === "string"
            ? healthData.version
            : undefined;

    // Infer baseline ecosystem capabilities on official CatLink bridges that predate `/api/v1/bootstrap`
    if (caps.communication_core === undefined && bridgeName && /catlink/i.test(bridgeName)) {
      caps.communication_core = true;
      if (caps.boards === undefined) caps.boards = true;
    }

    const rawAccount =
      bootstrapData?.account && typeof bootstrapData.account === "object"
        ? (bootstrapData.account as Record<string, unknown>)
        : null;
    const account =
      rawAccount && typeof rawAccount.uid === "string" && rawAccount.uid.trim()
        ? {
            uid: rawAccount.uid.trim(),
            safety_code:
              typeof rawAccount.safety_code === "string" ? rawAccount.safety_code : undefined,
            device_id:
              typeof rawAccount.device_id === "string" ? rawAccount.device_id : undefined,
            display_name:
              typeof rawAccount.display_name === "string" ? rawAccount.display_name : undefined,
            allow_direct_add:
              typeof rawAccount.allow_direct_add === "boolean"
                ? rawAccount.allow_direct_add
                : undefined,
          }
        : undefined;

    const rawChunkedSummary =
      bootstrapData?.chunked_transfer &&
      typeof bootstrapData.chunked_transfer === "object" &&
      !Array.isArray(bootstrapData.chunked_transfer)
        ? (bootstrapData.chunked_transfer as ChunkedTransferSummary)
        : undefined;
    const chunkedMaxTotalBytes =
      typeof bootstrapData?.chunked_max_total_bytes === "number" &&
      Number.isFinite(bootstrapData.chunked_max_total_bytes) &&
      bootstrapData.chunked_max_total_bytes > 0
        ? Math.floor(bootstrapData.chunked_max_total_bytes)
        : undefined;
    const chunkedDefaultPartBytes =
      typeof bootstrapData?.chunked_default_part_bytes === "number" &&
      Number.isFinite(bootstrapData.chunked_default_part_bytes) &&
      bootstrapData.chunked_default_part_bytes > 0
        ? Math.floor(bootstrapData.chunked_default_part_bytes)
        : undefined;
    const chunkedMinPartBytes =
      typeof bootstrapData?.chunked_min_part_bytes === "number" &&
      Number.isFinite(bootstrapData.chunked_min_part_bytes) &&
      bootstrapData.chunked_min_part_bytes > 0
        ? Math.floor(bootstrapData.chunked_min_part_bytes)
        : undefined;
    const chunkedMaxPartBytes =
      typeof bootstrapData?.chunked_max_part_bytes === "number" &&
      Number.isFinite(bootstrapData.chunked_max_part_bytes) &&
      bootstrapData.chunked_max_part_bytes > 0
        ? Math.floor(bootstrapData.chunked_max_part_bytes)
        : undefined;
    if (caps.chunked_transfer_v1 === undefined && rawChunkedSummary?.enabled === true) {
      caps.chunked_transfer_v1 = true;
    }

    const rawOutboundLimits =
      bootstrapData?.owner_outbound_limits &&
      typeof bootstrapData.owner_outbound_limits === "object" &&
      !Array.isArray(bootstrapData.owner_outbound_limits)
        ? (bootstrapData.owner_outbound_limits as Record<string, unknown>)
        : null;
    const positiveFloorInt = (v: unknown): number | undefined => {
      if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
      const floored = Math.floor(v);
      return floored >= 1 ? floored : undefined;
    };
    const ownerOutboundLimits: OwnerOutboundLimitsSummary | undefined = rawOutboundLimits
      ? (() => {
          const maxAtt = positiveFloorInt(rawOutboundLimits.max_attachments);
          const maxSingle = positiveFloorInt(
            rawOutboundLimits.max_single_bytes ?? rawOutboundLimits.max_file_bytes
          );
          const maxTotal = positiveFloorInt(rawOutboundLimits.max_total_bytes);
          const directThreshold = positiveFloorInt(rawOutboundLimits.direct_origin_threshold_bytes);
          return {
            ...(maxAtt !== undefined ? { max_attachments: maxAtt } : {}),
            ...(maxSingle !== undefined ? { max_single_bytes: maxSingle } : {}),
            ...(maxTotal !== undefined ? { max_total_bytes: maxTotal } : {}),
            ...(directThreshold !== undefined
              ? { direct_origin_threshold_bytes: directThreshold }
              : {}),
          };
        })()
      : undefined;

    const result: GatewayBootstrapPayload = {
      protocol_version:
        typeof bootstrapData?.protocol_version === "string" ? bootstrapData.protocol_version : undefined,
      bridge_name: bridgeName,
      bridge_version: bridgeVersion,
      machine_id: typeof bootstrapData?.machine_id === "string" ? bootstrapData.machine_id : undefined,
      ...(typeof bootstrapData?.lockscreen_rescue === "boolean"
        ? { lockscreen_rescue: bootstrapData.lockscreen_rescue }
        : {}),
      ...(typeof bootstrapData?.prelogon_rescue_installed === "boolean"
        ? { prelogon_rescue_installed: bootstrapData.prelogon_rescue_installed }
        : {}),
      account,
      capabilities: caps,
      ...(chunkedMaxTotalBytes !== undefined ? { chunked_max_total_bytes: chunkedMaxTotalBytes } : {}),
      ...(chunkedDefaultPartBytes !== undefined
        ? { chunked_default_part_bytes: chunkedDefaultPartBytes }
        : {}),
      ...(chunkedMinPartBytes !== undefined ? { chunked_min_part_bytes: chunkedMinPartBytes } : {}),
      ...(chunkedMaxPartBytes !== undefined ? { chunked_max_part_bytes: chunkedMaxPartBytes } : {}),
      ...(rawChunkedSummary ? { chunked_transfer: rawChunkedSummary } : {}),
      ...(ownerOutboundLimits && Object.keys(ownerOutboundLimits).length > 0
        ? { owner_outbound_limits: ownerOutboundLimits }
        : {}),
      feedback_endpoint:
        typeof bootstrapData?.feedback_endpoint === "string" ? bootstrapData.feedback_endpoint : undefined,
      docs_url: typeof bootstrapData?.docs_url === "string" ? bootstrapData.docs_url : undefined,
    };

    if (bootstrapData || healthData) {
      this.bootstrapProbeCache = result;
      this.setBootstrapCapabilities(result);
    }
    return result;
  }

  setBootstrapCapabilities(
    input: GatewayBootstrapPayload | GatewayCapabilities | null | undefined
  ): void {
    if (!input || typeof input !== "object") {
      this.chunkedTransferConfig = { ...DEFAULT_CHUNKED_TRANSFER_CONFIG };
      return;
    }
    const rec = input as Record<string, unknown>;
    const looksLikeBootstrap =
      "capabilities" in rec ||
      "chunked_max_total_bytes" in rec ||
      "chunked_default_part_bytes" in rec ||
      "chunked_min_part_bytes" in rec ||
      "chunked_max_part_bytes" in rec ||
      "chunked_transfer" in rec ||
      "bridge_version" in rec;
    if (looksLikeBootstrap) {
      const payload = input as GatewayBootstrapPayload;
      this.chunkedTransferConfig = resolveChunkedTransferConfig({
        enabled:
          payload.capabilities?.chunked_transfer_v1 === true ||
          payload.chunked_transfer?.enabled === true,
        probed: true,
        chunked_max_total_bytes: payload.chunked_max_total_bytes,
        chunked_default_part_bytes: payload.chunked_default_part_bytes,
        chunked_min_part_bytes: payload.chunked_min_part_bytes,
        chunked_max_part_bytes: payload.chunked_max_part_bytes,
        chunked_transfer: payload.chunked_transfer,
      });
      return;
    }
    const caps = input as GatewayCapabilities;
    this.chunkedTransferConfig = resolveChunkedTransferConfig({
      enabled: caps.chunked_transfer_v1 === true,
      probed: true,
      chunked_max_total_bytes: this.chunkedTransferConfig.maxTotalBytes,
      chunked_default_part_bytes: this.chunkedTransferConfig.defaultPartBytes,
      chunked_min_part_bytes: this.chunkedTransferConfig.minPartBytes,
      chunked_max_part_bytes: this.chunkedTransferConfig.maxPartBytes,
      chunked_transfer: {
        max_concurrent_parts: this.chunkedTransferConfig.concurrency,
        min_part_bytes: this.chunkedTransferConfig.minPartBytes,
      },
    });
  }

  getChunkedTransferConfig(): ChunkedTransferConfig {
    return { ...this.chunkedTransferConfig };
  }

  supportsChunkedTransfer(): boolean {
    return Boolean(this.chunkedTransferConfig.enabled);
  }

  private resolveUploadTransportHint(baseUrl: string): UploadProgressSnapshot["transport"] {
    if (detectPlatform() === "android") {
      const st = getAndroidConnectionState();
      if (st?.lan_connected) return "lan";
      if (st?.cloud_5g_connected) return "5g";
      return "chunked";
    }
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(baseUrl)) {
      return "lan";
    }
    return "chunked";
  }

  async fetchStatus(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<GatewayStatusSnapshot> {
    return this.requestJson<GatewayStatusSnapshot>("/api/v1/status", {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async fetchDirectory(
    refresh = false,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<DirectoryEntity[]> {
    try {
      const dir = await this.requestJson<RawDirectoryResponse>(
        `/api/v1/directory${refresh ? "?refresh=1" : ""}`,
        {
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        }
      );
      if (dir.sections || Array.isArray(dir.ring_summaries)) {
        const byId = new Map<string, DirectoryEntity>();
        const upsert = (item: DirectoryEntity) => {
          if (!item.entity_id) return;
          const prev = byId.get(item.entity_id);
          if (!prev) {
            byId.set(item.entity_id, item);
          } else {
            const prevIsRaw = isGenericOrRawTitle(prev.title, prev.conversation_id);
            const nextIsRaw = isGenericOrRawTitle(item.title, item.conversation_id);
            byId.set(item.entity_id, {
              ...prev,
              ...item,
              title: !nextIsRaw ? item.title : !prevIsRaw ? prev.title : item.title,
              workspace: item.workspace || prev.workspace,
              group: item.group || prev.group,
              alias: item.alias || prev.alias,
              note: item.note || prev.note,
              surface: item.surface || prev.surface,
              origin_surface: item.origin_surface || prev.origin_surface,
              session_kind: item.session_kind || prev.session_kind,
              archived: item.archived !== undefined ? item.archived : prev.archived,
              is_archived: item.is_archived !== undefined ? item.is_archived : prev.is_archived,
              archived_at_ms: item.archived_at_ms ?? prev.archived_at_ms,
              meta:
                prev.meta || item.meta
                  ? { ...(prev.meta || {}), ...(item.meta || {}) }
                  : undefined,
              source_kind:
                prev.source_kind === "shared_contact"
                  ? "shared_contact"
                  : item.source_kind === "recent_live"
                    ? "recent_live"
                    : prev.source_kind || item.source_kind,
              capabilities:
                prev.capabilities || item.capabilities
                  ? { ...(prev.capabilities || {}), ...(item.capabilities || {}) }
                  : undefined,
              channel_mode: item.channel_mode || prev.channel_mode,
              online: item.online !== undefined ? item.online : prev.online,
              running: item.running !== undefined ? item.running : prev.running,
              last_preview: item.last_preview || prev.last_preview,
              last_message_at_ms: Math.max(prev.last_message_at_ms ?? 0, item.last_message_at_ms ?? 0) || undefined,
              last_activity_ms: Math.max(prev.last_activity_ms ?? 0, item.last_activity_ms ?? 0) || undefined,
              unread_count: Math.max(prev.unread_count ?? 0, item.unread_count ?? 0),
              members:
                item.members && item.members.length > 0
                  ? item.members
                  : prev.members,
              member_count:
                (item.member_count ?? 0) > 0
                  ? item.member_count
                  : (prev.member_count ?? 0) > 0
                    ? prev.member_count
                    : item.members?.length ?? prev.members?.length ?? item.member_count,
              subscribed: item.subscribed !== undefined ? item.subscribed : prev.subscribed,
              joined: item.joined !== undefined ? item.joined : prev.joined,
              owner_subscribed:
                item.owner_subscribed !== undefined ? item.owner_subscribed : prev.owner_subscribed,
              is_member: item.is_member !== undefined ? item.is_member : prev.is_member,
              delivery_mode: item.delivery_mode || prev.delivery_mode,
              subscription_state:
                item.subscription_state !== undefined
                  ? item.subscription_state
                  : prev.subscription_state,
              status: item.status || prev.status,
            });
          }
        };
        for (const item of dir.sections?.inbox || []) {
          const norm = normalizeDirectoryItem(item, "inbox");
          // Keep system inbox title stable and clear of direct-chat / transfer duplicates
          const lastMsg = item.last_message as { meta?: Record<string, unknown> } | null | undefined;
          const convMeta = typeof lastMsg?.meta?.conversation_entity === "string" ? lastMsg.meta.conversation_entity : "";
          const logicalMeta = typeof lastMsg?.meta?.logical_entity === "string" ? lastMsg.meta.logical_entity : "";
          const isDuplicatedDirect = Boolean(
            convMeta === TRANSFER_ENTITY_ID ||
              logicalMeta === TRANSFER_ENTITY_ID ||
              (convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:")))
          );
          upsert({
            ...norm,
            entity_id: "owner:inbox",
            title: "主人通知收件箱",
            last_preview: isDuplicatedDirect ? undefined : norm.last_preview,
            unread_count: isDuplicatedDirect ? 0 : norm.unread_count,
          });
        }
        for (const item of dir.sections?.transfer || []) {
          const norm = normalizeDirectoryItem(item, "transfer");
          upsert({
            ...norm,
            entity_id: TRANSFER_ENTITY_ID,
            title: "文件传输助手",
            kind: "transfer",
            source_kind: "transfer",
            unread_count: 0,
          });
        }
        if (!byId.has(TRANSFER_ENTITY_ID)) {
          upsert({
            entity_id: TRANSFER_ENTITY_ID,
            title: "文件传输助手",
            kind: "transfer",
            source_kind: "transfer",
            unread_count: 0,
            note: "手机↔电脑双向极速互传文件、图片与备忘，512 MiB 独立空间",
          });
        }
        for (const item of dir.sections?.friends || []) {
          const norm = normalizeDirectoryItem(item, "friend");
          upsert({
            ...norm,
            kind: "friend",
            source_kind: "social_friend",
            peer_uid: typeof item.peer_uid === "string" ? item.peer_uid : norm.peer_uid,
            safety_code: typeof item.safety_code === "string" ? item.safety_code : norm.safety_code,
            avatar_url: typeof item.avatar_url === "string" ? item.avatar_url : norm.avatar_url,
            blocked: typeof item.blocked === "boolean" ? item.blocked : norm.blocked,
            room_kind: "dm",
            key_epoch: typeof item.key_epoch === "number" ? item.key_epoch : norm.key_epoch,
          });
        }
        for (const item of dir.sections?.rooms || []) {
          const norm = normalizeDirectoryItem(item, "room");
          upsert({
            ...norm,
            kind: "room",
            source_kind: "social_room",
            room_kind: "mixed_group",
            key_epoch: typeof item.key_epoch === "number" ? item.key_epoch : norm.key_epoch,
          });
        }
        for (const item of dir.sections?.boards || []) {
          const norm = normalizeDirectoryItem(item, "board");
          const rawMembers = Array.isArray(item.members) ? (item.members as BoardMemberInfo[]) : undefined;
          upsert(rawMembers ? { ...norm, members: rawMembers } : norm);
        }
        for (const item of dir.sections?.conversations || []) {
          upsert(normalizeDirectoryItem(item, "conversation"));
        }
        for (const item of dir.sections?.recent || []) {
          upsert(normalizeDirectoryItem({ ...item, source_kind: "recent_live" }, "conversation"));
        }
        for (const item of dir.sections?.cli || []) {
          upsert(
            normalizeDirectoryItem(
              { ...item, surface: item.surface || "cli" },
              "conversation"
            )
          );
        }
        for (const item of dir.sections?.archived || []) {
          upsert(
            normalizeDirectoryItem(
              { ...item, archived: true },
              "conversation"
            )
          );
        }
        for (const sum of dir.ring_summaries || []) {
          const rawEid = String(sum.entity_id ?? "");
          if (!rawEid) continue;
          const lastMsg = sum.last_message as RawLastMessageSummary | null | undefined;
          const derivedPreview = deriveLastMessagePreview(lastMsg);

          if (rawEid === TRANSFER_ENTITY_ID) {
            upsert({
              entity_id: TRANSFER_ENTITY_ID,
              title: "文件传输助手",
              kind: "transfer",
              source_kind: "transfer",
              unread_count: 0,
              last_preview: derivedPreview,
              last_message_at_ms:
                typeof lastMsg?.created_at_ms === "number"
                  ? lastMsg.created_at_ms
                  : typeof sum.last_created_at_ms === "number"
                    ? sum.last_created_at_ms
                    : undefined,
              last_activity_ms: typeof lastMsg?.created_at_ms === "number" ? lastMsg.created_at_ms : undefined,
            });
            continue;
          }

          // Normalize P_owner into owner:inbox and skip mirrored direct/board/transfer previews
          if (rawEid === "P_owner" || rawEid === "owner:inbox") {
            const convMeta = typeof lastMsg?.meta?.conversation_entity === "string" ? lastMsg.meta.conversation_entity : "";
            const logicalMeta = typeof lastMsg?.meta?.logical_entity === "string" ? lastMsg.meta.logical_entity : "";
            if (
              convMeta === TRANSFER_ENTITY_ID ||
              logicalMeta === TRANSFER_ENTITY_ID ||
              (convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:")))
            ) {
              continue;
            }
            if (!byId.has("owner:inbox")) {
              upsert({
                entity_id: "owner:inbox",
                title: "主人通知收件箱",
                kind: "inbox",
                source_kind: "inbox",
                last_preview: derivedPreview,
                last_message_at_ms:
                  typeof lastMsg?.created_at_ms === "number"
                    ? lastMsg.created_at_ms
                    : typeof sum.last_created_at_ms === "number"
                      ? sum.last_created_at_ms
                      : undefined,
                last_activity_ms: typeof lastMsg?.created_at_ms === "number" ? lastMsg.created_at_ms : undefined,
              });
            }
            continue;
          }

          const inferredKind: DirectoryEntity["kind"] =
            rawEid.startsWith("L_board") || rawEid.startsWith("board:") ? "board" : "conversation";
          const rawSummarySenderTitle =
            typeof lastMsg?.sender_display?.title === "string"
              ? lastMsg.sender_display.title.trim()
              : "";
          const rawSummaryTitle =
            typeof sum.title === "string" ? sum.title.trim() : "";
          const sumConvId = parseEntityCoordinates({ entity_id: rawEid }).conversation_id;
          const safeSummaryTitle =
            rawSummaryTitle && !isGenericOrRawTitle(rawSummaryTitle, sumConvId)
              ? rawSummaryTitle
              : rawSummarySenderTitle &&
                  rawSummarySenderTitle !== lastMsg?.sender_display?.machine_id &&
                  !isGenericOrRawTitle(rawSummarySenderTitle, sumConvId)
                ? rawSummarySenderTitle
                : rawSummaryTitle || rawEid;
          const normalized = normalizeDirectoryItem(
            {
              ...sum,
              entity_id: rawEid,
              title: safeSummaryTitle,
              machine_id: sum.machine_id ?? lastMsg?.sender_display?.machine_id ?? lastMsg?.from_machine,
              host: sum.host ?? lastMsg?.sender_display?.host,
            },
            inferredKind
          );
          upsert(normalized);
        }
        const list = Array.from(byId.values());
        if (list.length > 0) return list;
      }
      if (Array.isArray(dir.entities)) return dir.entities;
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) {
        throw err;
      }
      // Strictly fall back to legacy /api/v1/contacts ONLY when the gateway explicitly reports
      // /api/v1/directory is unimplemented (404 / 405 / 501). Network blips, timeouts, 5xx,
      // 401/403/429 must propagate so foreground retry logic self-heals instead of degrading
      // to anemic contact stubs without unread counts or online/running badges.
      const isLegacyUnsupported =
        err instanceof GatewayHttpError &&
        (err.status === 404 || err.status === 405 || err.status === 501);
      if (!isLegacyUnsupported) {
        throw err;
      }
    }

    const contacts = await this.requestJson<{
      peers?: Array<{ peer_id: string; label?: string; machine_id?: string; host?: string }>;
      entities?: Array<{ entity_id: string; title?: string; kind?: string; machine_id?: string; host?: string }>;
    }>("/api/v1/contacts", {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });

    const merged: DirectoryEntity[] = [];
    for (const ent of contacts.entities || []) {
      merged.push({
        entity_id: ent.entity_id,
        title: ent.title || ent.entity_id,
        kind:
          ent.kind === "group" || ent.kind === "board"
            ? "board"
            : ent.kind === "event"
              ? "event"
              : "conversation",
        machine_id: ent.machine_id,
        host: ent.host,
        source_kind: "shared_contact",
      });
    }
    for (const peer of contacts.peers || []) {
      if (!merged.some((e) => e.entity_id === peer.peer_id)) {
        merged.push({
          entity_id: peer.peer_id,
          title: peer.label || peer.peer_id,
          kind: "peer",
          machine_id: peer.machine_id,
          host: peer.host,
          source_kind: "shared_contact",
        });
      }
    }
    return merged;
  }

  /**
   * Optional v1.2 full-machine fuzzy title/content search endpoint backed by communication-core + memory-store.
   * Gracefully returns supported=false when talking to a v1.1 gateway.
   */
  async searchConversations(params: {
    q: string;
    machine_id?: string;
    host?: string;
    workspace?: string;
    limit?: number;
  }): Promise<{ supported: boolean; hits: ConversationSearchHit[]; transientError?: boolean }> {
    try {
      const qs = new URLSearchParams();
      if (params.q.trim()) {
        qs.set("q", params.q.trim());
        qs.set("search_body", "1");
      }
      if (params.machine_id && params.machine_id !== "all") qs.set("machine_id", params.machine_id);
      const apiHost = hostFilterToApiValue(params.host);
      if (apiHost) qs.set("host", apiHost);
      if (params.workspace && params.workspace !== "all") qs.set("workspace", params.workspace);
      qs.set("limit", String(params.limit ?? 30));
      const data = await this.requestJson<{ hits?: ConversationSearchHit[]; items?: ConversationSearchHit[] }>(
        `/api/v1/conversations/search?${qs.toString()}`,
        { timeoutMs: 12000 }
      );
      return {
        supported: true,
        hits: Array.isArray(data.hits) ? data.hits : Array.isArray(data.items) ? data.items : [],
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, hits: [] };
      }
      return { supported: true, hits: [], transientError: true };
    }
  }

  /**
   * Optional v1.2 encrypted cross-device owner profile sync (remarks, avatars, contacts, prefs).
   * Gracefully degrades on v1.1 gateways without throwing.
   */
  async fetchOwnerProfileSync(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    omitAvatars?: boolean;
  }): Promise<{ supported: boolean; profile: OwnerProfileSyncPayload | null; transientError?: boolean }> {
    try {
      const path = options?.omitAvatars ? "/api/v1/profile/sync?omit_avatars=1" : "/api/v1/profile/sync";
      const data = await this.requestJson<{ profile?: OwnerProfileSyncPayload } & Partial<OwnerProfileSyncPayload>>(
        path,
        {
          timeoutMs: options?.timeoutMs ?? 12000,
          signal: options?.signal,
        }
      );
      const profile = data.profile || (data.version === 2 ? (data as OwnerProfileSyncPayload) : null);
      return { supported: true, profile };
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) {
        throw err;
      }
      const isUnsupported =
        err instanceof GatewayHttpError &&
        (err.status === 404 || err.status === 405 || err.status === 501);
      if (isUnsupported) {
        return { supported: false, profile: null };
      }
      return { supported: true, profile: null, transientError: true };
    }
  }

  async pushOwnerProfileSync(
    payload: OwnerProfileSyncPayload,
    options?: { avatarsManagedSeparately?: boolean; allowedEmptyCategories?: string[] }
  ): Promise<{
    supported: boolean;
    synced: boolean;
    rejected409?: boolean;
    rejected413?: boolean;
    errorMessage?: string;
  }> {
    try {
      const bodyPayload: Record<string, unknown> = { ...payload };
      if (options?.avatarsManagedSeparately) {
        bodyPayload.avatars_managed_separately = true;
        bodyPayload.entity_avatars = {};
      }
      if (options?.allowedEmptyCategories && options.allowedEmptyCategories.length > 0) {
        bodyPayload.allowed_empty_categories = options.allowedEmptyCategories;
      }
      await this.requestJson("/api/v1/profile/sync", {
        method: "PUT",
        body: bodyPayload,
        timeoutMs: 15000,
      });
      return { supported: true, synced: true };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "");
      if (status === 409 || msg.includes("409") || msg.includes("PROFILE_DESTRUCTIVE_WIPE_REJECTED")) {
        return { supported: true, synced: false, rejected409: true, errorMessage: msg };
      }
      if (status === 413 || msg.includes("413") || msg.includes("PROFILE_TOO_LARGE")) {
        return { supported: true, synced: false, rejected413: true, errorMessage: msg };
      }
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, synced: false, errorMessage: msg };
      }
      return { supported: true, synced: false, errorMessage: msg };
    }
  }

  /**
   * Independent incremental entity avatar catalog (`profile_avatars_v1`, Bridge v3.1.5+).
   * Gracefully reports `supported: false` on older gateways (404/405/501) so the caller falls back cleanly.
   */
  async fetchProfileAvatarManifest(options?: {
    includeDeleted?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{
    supported?: boolean;
    transientError?: boolean;
    errorMessage?: string;
    max_avatars: number;
    max_avatar_bytes: number;
    max_batch_items: number;
    count: number;
    updated_at_ms: number;
    manifest: Record<string, { sha256: string; bytes: number; updated_at_ms: number; deleted: boolean }>;
  }> {
    try {
      const qs = options?.includeDeleted ? "?manifest=1&include_deleted=1" : "?manifest=1";
      const data = await this.requestJson<{
        max_avatars?: number;
        max_avatar_bytes?: number;
        max_batch_items?: number;
        count?: number;
        updated_at_ms?: number;
        manifest?: Record<string, { sha256?: string; bytes?: number; updated_at_ms?: number; deleted?: boolean }>;
      }>(`/api/v1/profile/avatars${qs}`, {
        timeoutMs: options?.timeoutMs ?? 12000,
        signal: options?.signal,
      });
      const manifest: Record<string, { sha256: string; bytes: number; updated_at_ms: number; deleted: boolean }> = {};
      if (data?.manifest && typeof data.manifest === "object" && !Array.isArray(data.manifest)) {
        for (const [eid, entry] of Object.entries(data.manifest)) {
          if (!eid || !entry || typeof entry !== "object") continue;
          manifest[eid] = {
            sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
            bytes: Number(entry.bytes || 0),
            updated_at_ms: Number(entry.updated_at_ms || 0),
            deleted: Boolean(entry.deleted),
          };
        }
      }
      return {
        supported: true,
        max_avatars: Number(data?.max_avatars || 1024),
        max_avatar_bytes: Number(data?.max_avatar_bytes || 32 * 1024),
        max_batch_items: Number(data?.max_batch_items || 32),
        count: Number(data?.count ?? Object.keys(manifest).length),
        updated_at_ms: Number(data?.updated_at_ms || 0),
        manifest,
      };
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "");
      if (status === 404 || status === 405 || status === 501) {
        return {
          supported: false,
          max_avatars: 64,
          max_avatar_bytes: 32 * 1024,
          max_batch_items: 32,
          count: 0,
          updated_at_ms: 0,
          manifest: {},
        };
      }
      return {
        supported: undefined,
        transientError: true,
        errorMessage: msg,
        max_avatars: 1024,
        max_avatar_bytes: 32 * 1024,
        max_batch_items: 32,
        count: 0,
        updated_at_ms: 0,
        manifest: {},
      };
    }
  }

  async fetchProfileAvatarsByKeys(
    keys: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{
    supported: boolean;
    transientError?: boolean;
    items: Record<string, { data_url?: string; sha256: string; bytes: number; updated_at_ms: number; deleted: boolean }>;
    missing: string[];
  }> {
    const cleanKeys = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
    if (cleanKeys.length === 0) {
      return { supported: true, items: {}, missing: [] };
    }
    try {
      const data = await this.requestJson<{
        items?: Record<string, { data_url?: string; sha256?: string; bytes?: number; updated_at_ms?: number; deleted?: boolean }>;
        missing?: string[];
      }>("/api/v1/profile/avatars/fetch", {
        method: "POST",
        body: { keys: cleanKeys },
        timeoutMs: options?.timeoutMs ?? 15000,
        signal: options?.signal,
      });
      const items: Record<
        string,
        { data_url?: string; sha256: string; bytes: number; updated_at_ms: number; deleted: boolean }
      > = {};
      if (data?.items && typeof data.items === "object" && !Array.isArray(data.items)) {
        for (const [eid, entry] of Object.entries(data.items)) {
          if (!eid || !entry || typeof entry !== "object") continue;
          items[eid] = {
            ...(typeof entry.data_url === "string" ? { data_url: entry.data_url } : {}),
            sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
            bytes: Number(entry.bytes || 0),
            updated_at_ms: Number(entry.updated_at_ms || 0),
            deleted: Boolean(entry.deleted),
          };
        }
      }
      return {
        supported: true,
        items,
        missing: Array.isArray(data?.missing) ? data.missing.map(String) : [],
      };
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, items: {}, missing: cleanKeys };
      }
      return { supported: true, transientError: true, items: {}, missing: [] };
    }
  }

  async upsertProfileAvatars(
    items: Array<{ entity_id: string; data_url: string; updated_at_ms?: number }>
  ): Promise<{
    supported: boolean;
    ok: boolean;
    rejected413?: boolean;
    errorMessage?: string;
    saved: Array<{ entity_id: string; sha256: string; bytes: number; updated_at_ms: number }>;
    skipped: Array<{ entity_id: string; reason?: string }>;
  }> {
    if (items.length === 0) return { supported: true, ok: true, saved: [], skipped: [] };
    try {
      const data = await this.requestJson<{
        applied?: Array<{ entity_id?: string; sha256?: string; bytes?: number; updated_at_ms?: number }>;
        items?:
          | Array<{ entity_id?: string; sha256?: string; bytes?: number; updated_at_ms?: number }>
          | Record<string, { entity_id?: string; sha256?: string; bytes?: number; updated_at_ms?: number }>;
        saved?: Array<{ entity_id?: string; sha256?: string; bytes?: number; updated_at_ms?: number }>;
        skipped?: Array<{ entity_id?: string; reason?: string }>;
      }>("/api/v1/profile/avatars", {
        method: "PUT",
        body: { items },
        timeoutMs: 15000,
      });
      const rawSaved = Array.isArray(data?.applied)
        ? data.applied
        : Array.isArray(data?.items)
          ? data.items
          : Array.isArray(data?.saved)
            ? data.saved
            : data?.items && typeof data.items === "object"
              ? Object.entries(data.items).map(([eid, v]) => ({ entity_id: eid, ...(v || {}) }))
              : [];
      const saved = rawSaved
        .filter((x) => x && typeof x.entity_id === "string" && x.entity_id.trim())
        .map((x) => ({
          entity_id: String(x.entity_id).trim(),
          sha256: typeof x.sha256 === "string" ? x.sha256 : "",
          bytes: Number(x.bytes || 0),
          updated_at_ms: Number(x.updated_at_ms || Date.now()),
        }));
      const skipped = Array.isArray(data?.skipped)
        ? data.skipped
            .filter((x) => x && typeof x.entity_id === "string" && x.entity_id.trim())
            .map((x) => ({
              entity_id: String(x.entity_id).trim(),
              reason: typeof x.reason === "string" ? x.reason : undefined,
            }))
        : [];
      return { supported: true, ok: true, saved, skipped };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "");
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, ok: false, errorMessage: msg, saved: [], skipped: [] };
      }
      if (status === 413 || msg.includes("413") || msg.includes("TOO_LARGE")) {
        return { supported: true, ok: false, rejected413: true, errorMessage: msg, saved: [], skipped: [] };
      }
      return { supported: true, ok: false, errorMessage: msg, saved: [], skipped: [] };
    }
  }

  async deleteProfileAvatars(
    entityIds: string[]
  ): Promise<{ supported: boolean; ok: boolean; errorMessage?: string }> {
    const cleanIds = Array.from(new Set(entityIds.map((id) => id.trim()).filter(Boolean)));
    if (cleanIds.length === 0) return { supported: true, ok: true };
    try {
      await this.requestJson("/api/v1/profile/avatars", {
        method: "DELETE",
        body: { entity_ids: cleanIds },
        timeoutMs: 12000,
      });
      return { supported: true, ok: true };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "");
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, ok: false, errorMessage: msg };
      }
      return { supported: true, ok: false, errorMessage: msg };
    }
  }

  async fetchMessages(
    params: {
      target_entity?: string;
      since_cursor?: number;
      before_cursor?: number;
      latest?: boolean;
      limit?: number;
      order?: "asc" | "desc";
    },
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{
    messages: CleanMessageView[];
    next_cursor: number;
    oldest_cursor?: number | null;
    newest_cursor?: number;
    has_more?: boolean;
    handled_by_machine?: string;
  }> {
    const qs = new URLSearchParams();
    if (params.target_entity) qs.set("target_entity", params.target_entity);
    if (params.since_cursor !== undefined) qs.set("since_cursor", String(params.since_cursor));
    if (params.before_cursor !== undefined) qs.set("before_cursor", String(params.before_cursor));
    if (params.latest) qs.set("latest", "1");
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.order) qs.set("order", params.order);
    let handledByMachine: string | undefined;
    const data = await this.requestJson<{
      messages: CleanMessageView[];
      next_cursor: number;
      oldest_cursor?: number | null;
      newest_cursor?: number;
      has_more?: boolean;
      handled_by_machine?: string;
    }>(`/api/v1/messages?${qs.toString()}`, {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      onResponseHeaders: (h) => {
        const hdr = sanitizeTargetMachineHeader(h.get("X-CatLink-Handled-Machine"));
        if (hdr) handledByMachine = hdr;
      },
    });
    if (handledByMachine && !data.handled_by_machine) {
      return { ...data, handled_by_machine: handledByMachine };
    }
    return data;
  }

  async fetchBoardPosts(
    machineId: string,
    boardId: string,
    afterSeq = 0,
    limit = 50
  ): Promise<{ posts?: BoardPostItem[]; items?: BoardPostItem[] }> {
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/posts?after_seq=${afterSeq}&limit=${limit}`
    );
  }

  async fetchBoardMembers(
    machineId: string,
    boardId: string
  ): Promise<BoardMemberInfo[]> {
    try {
      const data = await this.requestJson<{ members?: BoardMemberInfo[]; items?: BoardMemberInfo[] }>(
        `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/members`,
        { timeoutMs: 6000 }
      );
      return Array.isArray(data.members)
        ? data.members
        : Array.isArray(data.items)
          ? data.items
          : [];
    } catch {
      return [];
    }
  }

  async fetchTransferItemsResult(limit = 50): Promise<{ supported: boolean; items: TransferItem[]; transientError?: boolean }> {
    try {
      const data = await this.requestJson<{ items?: TransferItem[]; files?: TransferItem[] }>(
        `/api/v1/transfer/items?limit=${Math.max(1, Math.min(200, limit))}`,
        { timeoutMs: 8000 }
      );
      const rawItems = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.files)
          ? data.files
          : [];
      const items = rawItems
        .filter((it): it is TransferItem => Boolean(it && typeof it === "object"))
        .map((it) => normalizeTransferItem(it as TransferItem & Record<string, unknown>));
      return { supported: true, items };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, items: [] };
      }
      return { supported: true, items: [], transientError: true };
    }
  }

  async fetchTransferItems(limit = 50): Promise<TransferItem[]> {
    const res = await this.fetchTransferItemsResult(limit);
    return res.items;
  }

  async deleteTransferFile(fileId: string): Promise<boolean> {
    try {
      await this.requestJson(`/api/v1/transfer/files/${encodeURIComponent(fileId)}`, {
        method: "DELETE",
        timeoutMs: 8000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async postBoardMessage(
    machineId: string,
    boardId: string,
    payload: {
      body: string;
      mentions?: string[];
      file_ids?: string[];
      context_refs?: ContextReference[];
      client_post_id?: string;
      meta?: Record<string, unknown>;
    },
    options?: { targetMachine?: string; signal?: AbortSignal }
  ): Promise<unknown> {
    const cleanTarget = sanitizeTargetMachineHeader(options?.targetMachine);
    const cleanedContextRefs = stripContextRefPreviewItems(
      payload.context_refs as unknown as Array<Record<string, unknown>> | undefined
    ) as ContextReference[] | undefined;
    const cleanedMeta = sanitizeOutgoingMetaContextRefs(payload.meta);
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/posts`,
      {
        method: "POST",
        body: {
          ...payload,
          ...(cleanedContextRefs ? { context_refs: cleanedContextRefs } : { context_refs: undefined }),
          ...(cleanedMeta ? { meta: cleanedMeta } : { meta: undefined }),
        },
        signal: options?.signal,
        extraHeaders: cleanTarget ? { "X-CatLink-Target-Machine": cleanTarget } : undefined,
      }
    );
  }

  async createBoard(payload: {
    machine_id?: string;
    title: string;
    members?: string[];
    settings?: Record<string, unknown>;
  }): Promise<{
    entity_id: string;
    board_id: string;
    machine_id: string;
    board?: Record<string, unknown>;
  }> {
    return this.requestJson("/api/v1/boards", {
      method: "POST",
      body: payload,
      timeoutMs: 15_000,
    });
  }

  async inviteBoardMembers(
    machineId: string,
    boardId: string,
    members: string[]
  ): Promise<{
    board_id: string;
    host_machine_id?: string;
    invited?: number | string[];
    members?: BoardMemberInfo[];
    total?: number;
  }> {
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/invite`,
      {
        method: "POST",
        body: { members },
        timeoutMs: 15_000,
      }
    );
  }

  async subscribeBoard(
    machineId: string,
    boardId: string,
    opts?: { delivery_mode?: string; filter_mode?: string }
  ): Promise<{
    board_id: string;
    host_machine_id?: string;
    subscribed: boolean;
    changed?: boolean;
  }> {
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/subscribe`,
      {
        method: "POST",
        body: opts || {},
        timeoutMs: 12_000,
      }
    );
  }

  async searchMessages(params: {
    q: string;
    entity_id?: string;
    limit?: number;
    targetMachine?: string;
    signal?: AbortSignal;
  }): Promise<MessageSearchResponse> {
    const trimmed = params.q.trim();
    if (!trimmed) {
      return { supported: true, q: "", total_hits: 0, groups: [], hits: [] };
    }
    const qs = new URLSearchParams();
    qs.set("q", trimmed);
    if (params.entity_id) qs.set("entity_id", params.entity_id);
    if (params.limit !== undefined) {
      qs.set("limit", String(Math.max(1, Math.min(200, Math.round(params.limit)))));
    }
    const cleanTarget = sanitizeTargetMachineHeader(params.targetMachine);
    try {
      const data = await this.requestJson<{
        q?: string;
        total_hits?: number;
        groups?: MessageSearchGroup[];
        hits?: MessageSearchHit[];
      }>(`/api/v1/messages/search?${qs.toString()}`, {
        timeoutMs: 10_000,
        signal: params.signal,
        extraHeaders: cleanTarget ? { "X-CatLink-Target-Machine": cleanTarget } : undefined,
      });
      const hits = Array.isArray(data?.hits) ? data.hits : [];
      const groups = Array.isArray(data?.groups) ? data.groups : [];
      const totalHits =
        typeof data?.total_hits === "number" && Number.isFinite(data.total_hits)
          ? data.total_hits
          : hits.length;
      return {
        supported: true,
        q: typeof data?.q === "string" ? data.q : trimmed,
        total_hits: totalHits,
        groups,
        hits,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : "";
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, q: trimmed, total_hits: 0, groups: [], hits: [] };
      }
      return { supported: true, transientError: true, errorMessage: msg, q: trimmed, total_hits: 0, groups: [], hits: [] };
    }
  }

  async uploadFile(
    file: File | Blob,
    explicitName?: string,
    options?: {
      scope?: "uploads" | "transfer";
      targetMachine?: string;
      signal?: AbortSignal;
      onProgress?: (progress: UploadProgressSnapshot) => void;
      clientUploadId?: string;
      allowChunked?: boolean;
    }
  ): Promise<{
    file_id: string;
    name: string;
    mime_type?: string;
    bytes: number;
    preview_url?: string;
    sha256?: string;
    handled_by_machine?: string;
  }> {
    const base = this.getEffectiveBaseUrl();
    if (!base) throw new Error("尚未配置猫猫连线网关地址");
    const token = this.profile.auth_token.trim();
    if (!token) throw new Error("尚未配置访问令牌，请先完成网关配对");
    if (options?.signal?.aborted) {
      throw createAbortError();
    }
    const fileName = explicitName || (file instanceof File ? file.name : `upload-${Date.now()}.bin`);
    const scope = options?.scope === "transfer" ? "transfer" : "uploads";
    const cleanTarget = sanitizeTargetMachineHeader(options?.targetMachine);
    const transportHint = this.resolveUploadTransportHint(base);
    const clientUploadId = options?.clientUploadId?.trim() || generateClientUploadId("cu");

    const allowChunked = options?.allowChunked !== false;
    const needsForceChunkedProbe = allowChunked && file.size > LEGACY_SINGLE_UPLOAD_MAX_BYTES;
    const shouldTryChunked =
      allowChunked &&
      (needsForceChunkedProbe ||
        (file.size > CHUNKED_UPLOAD_THRESHOLD_BYTES &&
          (this.supportsChunkedTransfer() || !this.chunkedTransferConfig.probed)));

    if (shouldTryChunked) {
      const cfg = this.chunkedTransferConfig;
      try {
        const res = await uploadFileChunked({
          baseUrl: base,
          authToken: token,
          file,
          fileName,
          mimeType: file.type || "application/octet-stream",
          scope: scope === "transfer" ? "transfer" : "upload",
          targetMachine: cleanTarget,
          clientUploadId,
          partBytes: cfg.defaultPartBytes,
          minPartBytes: cfg.minPartBytes,
          maxPartBytes: cfg.maxPartBytes,
          maxTotalBytes: cfg.maxTotalBytes,
          concurrency: cfg.concurrency,
          transport: transportHint,
          signal: options?.signal,
          onProgress: options?.onProgress,
        });
        if (!this.chunkedTransferConfig.enabled || !this.chunkedTransferConfig.probed) {
          this.chunkedTransferConfig = {
            ...this.chunkedTransferConfig,
            enabled: true,
            probed: true,
          };
        }
        return {
          file_id: res.file_id,
          name: res.name,
          mime_type: res.mime_type,
          bytes: res.bytes,
          preview_url: res.preview_url,
          sha256: res.sha256,
          handled_by_machine: res.handled_by_machine || res.handled_machine,
        };
      } catch (err) {
        if (isAbortError(err) || options?.signal?.aborted) {
          throw createAbortError();
        }
        if (err instanceof ChunkedUploadHttpError) {
          const isUnsupported = isLegacyUnsupportedChunkedError(err);
          if (isUnsupported) {
            this.chunkedTransferConfig = {
              ...this.chunkedTransferConfig,
              enabled: false,
              probed: true,
            };
            if (needsForceChunkedProbe) {
              throw new GatewayHttpError(
                "电脑端网关版本较旧，升级电脑端后即可不限大小分片传大文件",
                err.status,
                "CHUNKED_UPLOAD_UNSUPPORTED",
                err.data
              );
            }
            // 16 MiB < file.size <= 64 MiB on legacy gateway: fall back smoothly to single-shot upload
            appendDiagLog(
              "INFO",
              "UPLOAD",
              `chunked upload unsupported (HTTP ${err.status}), falling back to legacy upload for ${fileName}`
            );
          } else {
            throw new GatewayHttpError(err.message, err.status, err.code, err.data);
          }
        } else {
          throw err;
        }
      }
    }

    if (options?.onProgress) {
      try {
        options.onProgress({
          clientUploadId,
          fileName,
          uploadedBytes: 0,
          totalBytes: file.size,
          confirmedParts: 0,
          totalParts: 1,
          speedBps: 0,
          transport: transportHint,
          phase: "uploading",
        });
      } catch {
        // isolate progress callback errors
      }
    }

    const isAndroidRuntime = detectPlatform() === "android";
    const isDesktopLocalLoopback =
      !isAndroidRuntime && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base);
    const dynamicTimeoutMs = computeSingleUploadTimeoutMs(file.size, isDesktopLocalLoopback);
    const controller = new AbortController();
    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    if (options?.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, dynamicTimeoutMs);
    const singleStartedMs = Date.now();
    try {
      const scopeQuery = scope === "transfer" ? "&scope=transfer" : "";
      const resp = await fetch(
        `${base}/api/v1/files/upload?filename=${encodeURIComponent(fileName)}${scopeQuery}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": file.type || "application/octet-stream",
            "X-Filename": encodeURIComponent(fileName),
            ...(isAndroidRuntime ? { "X-CatLink-Client-Upload-Id": clientUploadId } : {}),
            ...(scope === "transfer" ? { "X-CatLink-Scope": "transfer" } : {}),
            ...(cleanTarget ? { "X-CatLink-Target-Machine": cleanTarget } : {}),
          },
          body: file,
          signal: controller.signal,
        }
      );
      const handledByHeader = sanitizeTargetMachineHeader(resp.headers.get("X-CatLink-Handled-Machine"));
      const rawText = await resp.text();
      let json: GatewayEnvelope<{
        file_id: string;
        name: string;
        mime_type?: string;
        bytes: number;
        preview_url?: string;
        sha256?: string;
        handled_by_machine?: string;
      }> | null = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch {
        json = null;
      }
      if (!resp.ok || !json || !json.ok || !json.data) {
        const msg = json?.error_message || json?.error_code || `上传失败 (HTTP ${resp.status})`;
        const errData =
          json?.data && typeof json.data === "object" && !Array.isArray(json.data)
            ? (json.data as Record<string, unknown>)
            : undefined;
        throw new GatewayHttpError(msg, resp.status, json?.error_code, errData);
      }
      const handledByMachine =
        sanitizeTargetMachineHeader(json.data.handled_by_machine) || handledByHeader;
      if (options?.onProgress) {
        const elapsedMs = Math.max(1, Date.now() - singleStartedMs);
        const total = json.data.bytes || file.size;
        try {
          options.onProgress({
            clientUploadId,
            fileName: json.data.name || fileName,
            uploadedBytes: total,
            totalBytes: total,
            confirmedParts: 1,
            totalParts: 1,
            speedBps: Math.round((total * 1000) / elapsedMs),
            transport: transportHint,
            phase: "done",
          });
        } catch {
          // isolate progress callback errors
        }
      }
      return handledByMachine
        ? { ...json.data, handled_by_machine: handledByMachine }
        : json.data;
    } catch (err) {
      if (externallyAborted || options?.signal?.aborted) {
        throw createAbortError();
      }
      if (options?.onProgress) {
        try {
          options.onProgress({
            clientUploadId,
            fileName,
            uploadedBytes: 0,
            totalBytes: file.size,
            confirmedParts: 0,
            totalParts: 1,
            speedBps: 0,
            transport: transportHint,
            phase: "error",
          });
        } catch {
          // isolate progress callback errors
        }
      }
      if (timedOut || isAbortError(err)) {
        throw new Error(
          isDesktopLocalLoopback
            ? "本机后台网关超时无响应，请稍后重试"
            : "上传超时，请检查网络连接或目标电脑状态"
        );
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async uploadFileThumbnail(
    fileId: string,
    thumbBlob: Blob,
    options?: { targetMachine?: string }
  ): Promise<boolean> {
    const base = this.getEffectiveBaseUrl();
    const token = this.profile.auth_token.trim();
    if (!base || !token || !fileId || thumbBlob.size <= 0 || thumbBlob.size > 128 * 1024) {
      return false;
    }
    const cleanTarget = sanitizeTargetMachineHeader(options?.targetMachine);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await fetch(
        `${base}/api/v1/files/${encodeURIComponent(fileId)}/thumb`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": thumbBlob.type || "image/webp",
            ...(cleanTarget ? { "X-CatLink-Target-Machine": cleanTarget } : {}),
          },
          body: thumbBlob,
          signal: controller.signal,
        }
      );
      return resp.ok;
    } catch {
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  }

  private getSafeFileBaseUrl(): string {
    if (detectPlatform() === "android") {
      const localBridge = getAndroidLocalBridgeUrl();
      // Cold-start guard: before LocalHttpProxyBridge binds its ephemeral port, return empty base
      // so buildFileUrl produces canonical relative `/api/v1/files/...` paths (never `tls://` or raw LAN IPs)
      // allowing offline persistent caches to hit 0ms immediately.
      return localBridge ? localBridge.replace(/\/+$/, "") : "";
    }
    const base = this.getEffectiveBaseUrl();
    if (/^tls:\/\//i.test(base)) return "";
    return base;
  }

  buildFileUrl(fileId: string, variant?: "original" | "thumb", sourceMachine?: string): string {
    const base = this.getSafeFileBaseUrl();
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    const variantParam = variant === "thumb" ? "&variant=thumb" : "";
    const cleanSource = sanitizeTargetMachineHeader(sourceMachine);
    const sourceParam = cleanSource ? `&source_machine=${encodeURIComponent(cleanSource)}` : "";
    return `${base}/api/v1/files/${encodeURIComponent(fileId)}?token=${tok}${variantParam}${sourceParam}`;
  }

  buildBundleEntryUrl(bundleId: string, entryName: string): string {
    const base = this.getSafeFileBaseUrl();
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    return `${base}/api/v1/bundles/${encodeURIComponent(bundleId)}/entries/${encodeURIComponent(entryName)}?token=${tok}`;
  }

  buildAuthenticatedPathUrl(relativePath: string): string | null {
    const clean = relativePath.trim();
    if (!clean || clean.includes("..") || clean.includes("\\") || clean.includes("?")) {
      return null;
    }
    if (!clean.startsWith("/api/v1/files/") && !clean.startsWith("/api/v1/bundles/")) {
      return null;
    }
    const base = this.getEffectiveBaseUrl().trim();
    if (!base) return null;
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    return `${base}${clean}?token=${tok}`;
  }

  async sendMessage(
    payload: {
      target_entity: string;
      body: string;
      recipients?: string[];
      in_reply_to?: string | null;
      dedupe_key?: string;
      file_ids?: string[];
      context_refs?: ContextReference[];
      bundle_ref?: BundleRef | null;
      delivery_mode?: "auto" | "interrupt" | "queue";
      meta?: Record<string, unknown>;
    },
    options?: { targetMachine?: string; signal?: AbortSignal }
  ): Promise<{ message: CleanMessageView; node_id?: string; handled_by_machine?: string }> {
    const cleanTarget = sanitizeTargetMachineHeader(options?.targetMachine);
    const cleanedContextRefs = stripContextRefPreviewItems(
      payload.context_refs as unknown as Array<Record<string, unknown>> | undefined
    ) as ContextReference[] | undefined;
    const cleanedMeta = sanitizeOutgoingMetaContextRefs(payload.meta);
    let handledByMachine: string | undefined;
    const data = await this.requestJson<{
      message: CleanMessageView;
      node_id?: string;
      handled_by_machine?: string;
    }>("/api/v1/messages", {
      method: "POST",
      body: {
        ...payload,
        ...(cleanedContextRefs ? { context_refs: cleanedContextRefs } : { context_refs: undefined }),
        ...(cleanedMeta ? { meta: cleanedMeta } : { meta: undefined }),
        origin_kind: "human_owner",
      },
      signal: options?.signal,
      extraHeaders: cleanTarget ? { "X-CatLink-Target-Machine": cleanTarget } : undefined,
      onResponseHeaders: (h) => {
        const hdr = sanitizeTargetMachineHeader(h.get("X-CatLink-Handled-Machine"));
        if (hdr) handledByMachine = hdr;
      },
    });
    if (handledByMachine && !data.handled_by_machine) {
      return { ...data, handled_by_machine: handledByMachine };
    }
    return data;
  }

  /**
   * Optional v0.6.0 open protocol action: requests active desktop-agent bridge to stop current turn.
   */
  async stopConversation(
    entityId: string,
    turnId?: string
  ): Promise<{ supported: boolean; ok: boolean; message?: string }> {
    try {
      const data = await this.requestJson<{ stopped?: boolean; message?: string }>(
        `/api/v1/conversations/${encodeURIComponent(entityId)}/stop`,
        {
          method: "POST",
          body: turnId
            ? { turn_id: turnId, reason: "user_requested" }
            : { reason: "user_requested" },
          timeoutMs: 8000,
          silentStatusCodes: [403, 404, 405, 501],
        }
      );
      return {
        supported: true,
        ok: data?.stopped !== false,
        message: data?.message || "已发送停止生成指令",
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      if (status === 403 || status === 404 || status === 405 || status === 501) {
        return { supported: false, ok: false, message: "当前网关未实现停止生成接口" };
      }
      return {
        supported: true,
        ok: false,
        message: err instanceof Error ? err.message : "停止请求失败",
      };
    }
  }

  /**
   * Optional v0.6.0 open protocol action: submits user selection to an interactive question card.
   * Returns `supported: false` on 403/404/405/501 so callers can transparently fall back to a regular reply.
   */
  async submitPromptResponse(
    entityId: string,
    payload: {
      prompt_id: string;
      selected_ids: string[];
      custom_text?: string;
      kind?: "question" | "approval";
    }
  ): Promise<{ supported: boolean; ok: boolean; message?: string }> {
    try {
      const data = await this.requestJson<{ accepted?: boolean; message?: string }>(
        `/api/v1/conversations/${encodeURIComponent(entityId)}/prompt-response`,
        {
          method: "POST",
          body: payload,
          timeoutMs: 10_000,
          silentStatusCodes: [403, 404, 405, 501],
        }
      );
      return {
        supported: true,
        ok: data?.accepted !== false,
        message: data?.message,
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      if (status === 403 || status === 404 || status === 405 || status === 501) {
        return { supported: false, ok: false };
      }
      return {
        supported: true,
        ok: false,
        message: err instanceof Error ? err.message : "提交选项失败",
      };
    }
  }

  /**
   * Optional v0.6.0 open protocol query: fetches dynamic slash commands / skills for an entity.
   */
  async fetchSlashCommands(entityId: string): Promise<SlashCommandItem[]> {
    try {
      const data = await this.requestJson<{
        commands?: Array<Record<string, unknown>>;
        items?: Array<Record<string, unknown>>;
      }>(`/api/v1/commands?entity_id=${encodeURIComponent(entityId)}`, {
        timeoutMs: 5000,
        silentStatusCodes: [403, 404, 405, 501],
      });
      const rawList = Array.isArray(data?.commands)
        ? data.commands
        : Array.isArray(data?.items)
          ? data.items
          : [];
      const out: SlashCommandItem[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const cmd = String(item.command ?? item.name ?? "").trim();
        if (!cmd) continue;
        const rawCat = String(item.category ?? "host").toLowerCase();
        const category: SlashCommandItem["category"] =
          rawCat === "skill" || rawCat === "custom" || rawCat === "builtin" ? rawCat : "host";
        out.push({
          command: cmd.startsWith("/") ? cmd : `/${cmd}`,
          label: String(item.label ?? cmd),
          description: String(item.description ?? ""),
          category,
          args_hint: typeof item.args_hint === "string" ? item.args_hint : undefined,
          submit_immediately: Boolean(item.submit_immediately),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async markRead(
    entityId: string,
    readCursorSeq: number,
    anchor?: {
      readUntilTsMs?: number;
      readMsgId?: string;
      sourceMachine?: string;
      omitCursorSeq?: boolean;
    }
  ): Promise<void> {
    try {
      const body: Record<string, unknown> = {};
      if (!anchor?.omitCursorSeq && Number.isFinite(readCursorSeq) && readCursorSeq > 0) {
        body.read_cursor_seq = readCursorSeq;
      }
      if (anchor?.readUntilTsMs && Number.isFinite(anchor.readUntilTsMs) && anchor.readUntilTsMs > 0) {
        body.read_until_ts_ms = Math.floor(anchor.readUntilTsMs);
      }
      if (anchor?.readMsgId && anchor.readMsgId.trim()) {
        body.read_msg_id = anchor.readMsgId.trim();
      }
      const cleanSourceMachine = sanitizeTargetMachineHeader(anchor?.sourceMachine);
      if (cleanSourceMachine) {
        body.source_machine = cleanSourceMachine;
      }
      if (Object.keys(body).length === 0) {
        body.read_cursor_seq = Math.max(0, Math.floor(readCursorSeq || 0));
      }
      await this.requestJson(`/api/v1/conversations/${encodeURIComponent(entityId)}/read`, {
        method: "POST",
        body,
        timeoutMs: 6000,
      });
    } catch {
      // gracefully ignore if offline
    }
  }

  async updateConversationPref(
    entityId: string,
    patch: { muted?: boolean; pinned?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.requestJson(`/api/v1/conversations/${encodeURIComponent(entityId)}/mute`, {
        method: "POST",
        body: patch,
        timeoutMs: 6000,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err || "request_failed") };
    }
  }

  async fetchStorageStats(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<BackendStorageStats | null> {
    try {
      return await this.requestJson<BackendStorageStats>("/api/v1/storage/stats", {
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      });
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) {
        throw err;
      }
      return null;
    }
  }

  async clearBackendCache(options?: {
    clearUploads?: boolean;
    clearUploadsMode?: ClearUploadsMode;
    minAgeMs?: number;
    requestBodyOverride?: Record<string, unknown>;
  }): Promise<
    | { ok: true; data: ClearBackendCacheResult }
    | { ok: false; error: string; errorCode?: string; status?: number }
  > {
    try {
      let body: Record<string, unknown>;
      if (options?.requestBodyOverride) {
        body = options.requestBodyOverride;
      } else if (options?.clearUploadsMode === "older_images") {
        // Never send legacy `clear_uploads: true` when selectively clearing older images
        body = {
          clear_uploads_mode: "older_images",
          ...(typeof options.minAgeMs === "number" && Number.isFinite(options.minAgeMs)
            ? { min_age_ms: Math.max(0, Math.floor(options.minAgeMs)) }
            : {}),
        };
      } else if (options?.clearUploadsMode === "all_uploads" || options?.clearUploads) {
        body = { clear_uploads: true, clear_uploads_mode: "all_uploads" };
      } else {
        body = {};
      }
      const data = await this.requestJson<ClearBackendCacheResult>("/api/v1/storage/clear-cache", {
        method: "POST",
        body,
      });
      return { ok: true, data };
    } catch (err) {
      if (err instanceof GatewayHttpError) {
        const code = err.code?.trim().toUpperCase();
        if (code === "LOCKSCREEN_RESCUE_UNSUPPORTED") {
          return {
            ok: false,
            errorCode: code,
            status: err.status,
            error: "电脑当前处于开机锁屏救援态，解锁桌面后再试",
          };
        }
        return {
          ok: false,
          errorCode: code,
          status: err.status,
          error: err.message || `清理失败 (HTTP ${err.status})`,
        };
      }
      return {
        ok: false,
        error: err instanceof Error && err.message ? err.message : "电脑网关当前离线或响应超时",
      };
    }
  }

  async triggerSync(entities?: string[]): Promise<unknown> {
    return this.requestJson("/api/v1/sync", {
      method: "POST",
      body: entities ? { entities } : {},
    });
  }

  async drainNode(oldNodeId: string): Promise<unknown> {
    return this.requestJson("/api/v1/nodes/drain", {
      method: "POST",
      body: { old_node_id: oldNodeId, target_node_id: oldNodeId },
    });
  }

  async fetchPairingQr(): Promise<PairingQrPayload> {
    return this.requestJson<PairingQrPayload>("/api/v1/pairing/qr");
  }

  async updateMessageState(
    msgId: string,
    payload: { stage: number; ack_seq: number; result?: string; note?: string; target_entity: string }
  ): Promise<StateTrackEntry> {
    return this.requestJson(`/api/v1/messages/${encodeURIComponent(msgId)}/state`, {
      method: "POST",
      body: payload,
    });
  }

  async uploadDiagnosticLogs(payload: Record<string, unknown>): Promise<{
    ok: boolean;
    saved_file?: string;
    saved_path?: string;
    bytes?: number;
    error?: string;
  }> {
    try {
      const data = await this.requestJson<{
        filename?: string;
        saved_file?: string;
        saved_path?: string;
        file?: string;
        bytes?: number;
      }>("/api/v1/diagnostics/client-logs", {
        method: "POST",
        body: payload,
        timeoutMs: 20_000,
      });
      return {
        ok: true,
        saved_file: data.filename || data.saved_file || data.file,
        saved_path: data.saved_path,
        bytes: data.bytes,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "诊断日志上传失败");
      return {
        ok: false,
        error: /404|NOT_FOUND/i.test(msg)
          ? "当前连接的本机网关尚未开启诊断日志接收接口，请等待底座更新后再试"
          : msg,
      };
    }
  }

  async fetchRemoteDevices(
    optionsOrForceRefresh: boolean | FetchRemoteDevicesOptions = false
  ): Promise<FetchRemoteDevicesResult> {
    const opts: FetchRemoteDevicesOptions =
      typeof optionsOrForceRefresh === "boolean"
        ? { forceRefresh: optionsOrForceRefresh }
        : optionsOrForceRefresh || {};
    const forceRefresh = Boolean(opts.forceRefresh);
    const includeWallpaperB64 = Boolean(opts.includeWallpaperB64);
    const defaultTimeoutMs = includeWallpaperB64 ? 15_000 : forceRefresh ? 10_000 : 8_000;
    const timeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : defaultTimeoutMs;
    const qsParts: string[] = [];
    if (includeWallpaperB64) qsParts.push("include_wallpaper_b64=1");
    if (forceRefresh) qsParts.push("refresh=1");
    const qs = qsParts.length > 0 ? `?${qsParts.join("&")}` : "";

    try {
      const data = await this.requestJson<{ devices?: Array<Record<string, unknown>> }>(
        `/api/v1/remote/devices${qs}`,
        {
          timeoutMs,
          signal: opts.signal,
        }
      );
      return {
        supported: true,
        ok: true,
        devices: Array.isArray(data?.devices) ? data.devices.map((d) => normalizeRemoteDeviceCard(d)) : [],
      };
    } catch (err) {
      if (isAbortError(err) || opts.signal?.aborted) {
        return { supported: true, ok: false, devices: [], aborted: true };
      }
      const msg = err instanceof Error ? err.message : String(err || "");
      const isHttpUnsupported =
        err instanceof GatewayHttpError &&
        (err.status === 404 ||
          err.status === 405 ||
          err.status === 501 ||
          /NOT_FOUND|NOT_ALLOWED|UNSUPPORTED/i.test(err.code || ""));
      if (isHttpUnsupported || /\b404\b|NOT_FOUND|NOT_ALLOWED/i.test(msg)) {
        return { supported: false, ok: false, devices: [], error: msg };
      }
      return { supported: true, ok: false, devices: [], error: msg || "获取设备列表失败" };
    }
  }

  buildRemoteWallpaperUrl(device: RemoteDeviceCard): string | null {
    if (device.lockscreen_rescue) return null;
    const base = this.getEffectiveBaseUrl();
    if (!base) return null;
    const rawPath =
      device.wallpaper_url && device.wallpaper_url.trim()
        ? device.wallpaper_url.trim()
        : `/api/v1/remote/devices/${encodeURIComponent(device.device_id)}/wallpaper`;
    const full = /^https?:\/\//i.test(rawPath)
      ? rawPath
      : `${base}${rawPath.startsWith("/") ? "" : "/"}${rawPath}`;
    const sep = full.includes("?") ? "&" : "?";
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    const etagParam = device.wallpaper_etag
      ? `&v=${encodeURIComponent(device.wallpaper_etag)}`
      : "";
    return `${full}${sep}token=${tok}${etagParam}`;
  }

  async warmupRemoteHost(
    deviceId: string,
    opts?: { cancel?: boolean; ttl_sec?: number; signal?: AbortSignal }
  ): Promise<RemoteWarmupResult> {
    if (!this.hasCredentials()) {
      return { ok: false, supported: true };
    }
    const body: Record<string, unknown> = {
      device_id: deviceId,
    };
    if (opts?.cancel) {
      body.cancel = true;
    }
    if (typeof opts?.ttl_sec === "number" && Number.isFinite(opts.ttl_sec) && opts.ttl_sec > 0) {
      body.ttl_sec = Math.round(opts.ttl_sec);
    }
    try {
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/remote/session/warmup", {
        method: "POST",
        body,
        timeoutMs: 8_000,
        signal: opts?.signal,
      });
      return normalizeRemoteWarmupResponse(data, Boolean(opts?.cancel));
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const errorCode = err instanceof GatewayHttpError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : "";
      if (isUnsupportedWarmupStatus(status, msg, errorCode)) {
        return { ok: false, supported: false };
      }
      return { ok: false, supported: true };
    }
  }

  async prepareRemoteSession(
    req: RemotePrepareRequest,
    options?: { signal?: AbortSignal }
  ): Promise<RemotePrepareResponse> {
    const body: Record<string, unknown> = {
      ...req,
      transport: req.transport ? mapTransportForGateway(req.transport) : "auto",
    };
    if (!req.privacy_mode || req.privacy_mode === "none") {
      delete body.privacy_mode;
    }
    const raw = await this.requestJson<Record<string, unknown>>("/api/v1/remote/session/prepare", {
      method: "POST",
      body,
      timeoutMs: 35_000,
      signal: options?.signal,
    });
    return normalizeRemotePrepareResponse(raw);
  }

  async toggleRemotePrivacy(params: {
    device_id?: string;
    enabled: boolean;
    mode?: RemotePrivacyPrefMode;
  }): Promise<RemotePrivacyToggleResult> {
    try {
      const body: Record<string, unknown> = {
        enabled: params.enabled,
      };
      if (params.device_id) body.device_id = params.device_id;
      if (params.mode && params.mode !== "none") body.mode = params.mode;
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/remote/privacy", {
        method: "POST",
        body,
        timeoutMs: 12_000,
      });
      if (data?.supported === false || data?.privacy_supported === false) {
        const detail =
          (typeof data?.error_message === "string" && data.error_message.trim()) ||
          (typeof data?.message === "string" && data.message.trim()) ||
          "目标电脑底座尚未支持隐私黑屏";
        return {
          ok: false,
          supported: false,
          device_id: typeof data?.device_id === "string" ? data.device_id : params.device_id,
          privacy_active: false,
          privacy_mode: "none",
          error: detail,
        };
      }
      if (data?.ok === false) {
        const detail =
          (typeof data?.error_message === "string" && data.error_message.trim()) ||
          (typeof data?.error === "string" && data.error.trim()) ||
          (typeof data?.message === "string" && data.message.trim()) ||
          "切换隐私黑屏失败";
        return {
          ok: false,
          supported: true,
          device_id: typeof data?.device_id === "string" ? data.device_id : params.device_id,
          privacy_active: Boolean(data?.privacy_active),
          privacy_mode: normalizeRemotePrivacyMode(data?.privacy_mode),
          error: detail,
        };
      }
      const rawWarn =
        (typeof data?.privacy_warning === "string" && data.privacy_warning.trim()) ||
        (typeof data?.warning === "string" && data.warning.trim()) ||
        null;
      return {
        ok: true,
        supported: true,
        device_id: typeof data?.device_id === "string" ? data.device_id : params.device_id,
        privacy_active: Boolean(data?.privacy_active),
        privacy_mode: normalizeRemotePrivacyMode(data?.privacy_mode),
        privacy_warning: formatRemotePrivacyWarning(rawWarn),
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const errorCode = err instanceof GatewayHttpError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : String(err || "切换隐私黑屏失败");
      if (isUnsupportedWarmupStatus(status, msg, errorCode)) {
        return {
          ok: false,
          supported: false,
          device_id: params.device_id,
          privacy_active: false,
          privacy_mode: "none",
          error: "目标电脑底座尚未升级至支持隐私黑屏的版本",
        };
      }
      return {
        ok: false,
        supported: true,
        device_id: params.device_id,
        privacy_active: false,
        privacy_mode: "none",
        error: msg,
      };
    }
  }

  getAuthToken(): string {
    return this.profile.auth_token.trim();
  }

  async pairRemoteHost(payload: {
    device_id?: string;
    pin: string;
    client_name?: string;
  }): Promise<{ ok: boolean; supported: boolean; paired?: boolean; auto_paired?: boolean }> {
    try {
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/remote/pair", {
        method: "POST",
        body: payload,
        timeoutMs: 12_000,
      });
      return {
        ok: true,
        supported: true,
        paired: Boolean(data?.paired || data?.auto_paired),
        auto_paired: Boolean(data?.auto_paired),
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : "";
      if (status === 404 || /404|NOT_FOUND/i.test(msg)) {
        return { ok: false, supported: false };
      }
      return { ok: false, supported: true };
    }
  }

  async sendRemoteHeartbeat(params: {
    device_id?: string;
    session_id?: string;
  }): Promise<boolean> {
    try {
      await this.requestJson("/api/v1/remote/signal", {
        method: "POST",
        body: {
          action: "heartbeat",
          device_id: params.device_id,
          session_id: params.session_id,
        },
        timeoutMs: 8_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async stopRemoteSession(params: {
    device_id?: string;
    session_id?: string;
    immediate?: boolean;
    idle_shutdown_sec?: number;
  }): Promise<{ ok: boolean; error?: string; apollo_stop_action?: string }> {
    try {
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/remote/session/stop", {
        method: "POST",
        body: params,
        timeoutMs: 38_000,
      });
      return {
        ok: true,
        apollo_stop_action:
          typeof data?.apollo_stop_action === "string" ? data.apollo_stop_action : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "停止远控会话失败");
      return { ok: false, error: msg };
    }
  }

  async fetchRemoteClipboard(): Promise<RemoteClipboardPayload | null> {
    try {
      return await this.requestJson<RemoteClipboardPayload>("/api/v1/remote/clipboard", {
        timeoutMs: 8_000,
      });
    } catch {
      return null;
    }
  }

  async pushRemoteClipboard(payload: {
    text: string;
    device_id?: string;
    origin_device_id?: string;
  }): Promise<RemoteClipboardPayload | null> {
    try {
      return await this.requestJson<RemoteClipboardPayload>("/api/v1/remote/clipboard", {
        method: "POST",
        body: payload,
        timeoutMs: 8_000,
      });
    } catch {
      return null;
    }
  }

  buildRemoteTerminalWsUrl(sessionId: string, wsPath?: string | null): string | null {
    const base = this.getEffectiveBaseUrl();
    if (!base || !sessionId.trim()) return null;
    const rawPath =
      typeof wsPath === "string" && wsPath.trim()
        ? wsPath.trim()
        : `/ws/terminal?session_id=${encodeURIComponent(sessionId.trim())}`;
    let fullHttp: string;
    if (/^wss?:\/\//i.test(rawPath)) {
      fullHttp = rawPath;
    } else if (/^https?:\/\//i.test(rawPath)) {
      fullHttp = rawPath.replace(/^http/i, "ws");
    } else {
      const wsBase = base.replace(/^http/i, "ws");
      fullHttp = `${wsBase}${rawPath.startsWith("/") ? "" : "/"}${rawPath}`;
    }
    const tok = this.profile.auth_token.trim();
    if (!tok || /[?&]token=/.test(fullHttp)) {
      return fullHttp;
    }
    const sep = fullHttp.includes("?") ? "&" : "?";
    return `${fullHttp}${sep}token=${encodeURIComponent(tok)}`;
  }

  async openRemoteTerminal(
    req: RemoteTerminalOpenRequest,
    options?: { signal?: AbortSignal }
  ): Promise<RemoteTerminalOpenResponse> {
    try {
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/terminal/open", {
        method: "POST",
        body: req,
        timeoutMs: 25_000,
        signal: options?.signal,
      });
      if (data?.supported === false || data?.terminal_supported === false) {
        return {
          ok: false,
          supported: false,
          session_id: "",
          device_id: req.device_id,
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          transport: "poll",
          error:
            (typeof data?.error_message === "string" && data.error_message.trim()) ||
            "目标电脑尚未启用远程终端服务",
        };
      }
      const sessionId = typeof data?.session_id === "string" ? data.session_id.trim() : "";
      if (!sessionId) {
        return {
          ok: false,
          supported: true,
          session_id: "",
          device_id: req.device_id,
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          transport: "poll",
          error: "未能创建远程终端会话（缺少 session_id）",
        };
      }
      return {
        ok: true,
        supported: true,
        session_id: sessionId,
        device_id: typeof data?.device_id === "string" && data.device_id.trim() ? data.device_id.trim() : req.device_id,
        cols: typeof data?.cols === "number" && Number.isFinite(data.cols) ? data.cols : req.cols ?? 80,
        rows: typeof data?.rows === "number" && Number.isFinite(data.rows) ? data.rows : req.rows ?? 24,
        transport: data?.transport === "poll" ? "poll" : "ws",
        ws_path: typeof data?.ws_path === "string" && data.ws_path.trim() ? data.ws_path.trim() : null,
        os_shell: typeof data?.os_shell === "string" && data.os_shell.trim() ? data.os_shell.trim() : null,
        created_at_ms: typeof data?.created_at_ms === "number" ? data.created_at_ms : Date.now(),
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const errorCode = err instanceof GatewayHttpError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : String(err || "打开远程终端失败");
      if (isTerminalUnsupportedError(status, msg, errorCode)) {
        return {
          ok: false,
          supported: false,
          session_id: "",
          device_id: req.device_id,
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          transport: "poll",
          error:
            errorCode?.toUpperCase() === "TERMINAL_DISABLED"
              ? "目标电脑已禁用远程终端服务"
              : "目标电脑底座尚未升级至 v1.9.0+ 远程终端服务",
        };
      }
      return {
        ok: false,
        supported: true,
        session_id: "",
        device_id: req.device_id,
        cols: req.cols ?? 80,
        rows: req.rows ?? 24,
        transport: "poll",
        error: msg,
      };
    }
  }

  async sendRemoteTerminalInput(params: {
    session_id: string;
    device_id?: string;
    data: string;
  }): Promise<{ ok: boolean; closed?: boolean; error?: string }> {
    try {
      const res = await this.requestJson<Record<string, unknown>>("/api/v1/terminal/input", {
        method: "POST",
        body: params,
        timeoutMs: 12_000,
      });
      return {
        ok: res?.ok !== false,
        closed: Boolean(res?.closed),
        error: typeof res?.error_message === "string" ? res.error_message : undefined,
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const errorCode = err instanceof GatewayHttpError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : String(err || "发送终端输入失败");
      return {
        ok: false,
        closed: isTerminalSessionClosedError(status, msg, errorCode),
        error: msg,
      };
    }
  }

  async resizeRemoteTerminal(params: {
    session_id: string;
    device_id?: string;
    cols: number;
    rows: number;
  }): Promise<boolean> {
    try {
      await this.requestJson("/api/v1/terminal/resize", {
        method: "POST",
        body: params,
        timeoutMs: 8_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async pollRemoteTerminalOutput(params: {
    session_id: string;
    device_id?: string;
    after_seq: number;
    wait_ms?: number;
    signal?: AbortSignal;
  }): Promise<RemoteTerminalPollResponse> {
    try {
      const qs = new URLSearchParams({
        session_id: params.session_id,
        after_seq: String(Math.max(0, Math.floor(params.after_seq))),
      });
      if (params.device_id) qs.set("device_id", params.device_id);
      if (typeof params.wait_ms === "number" && Number.isFinite(params.wait_ms)) {
        qs.set("wait_ms", String(Math.max(0, Math.min(8_000, Math.round(params.wait_ms)))));
      }
      const raw = await this.requestJson<Record<string, unknown>>(
        `/api/v1/terminal/poll?${qs.toString()}`,
        {
          timeoutMs: 25_000,
          signal: params.signal,
        }
      );
      const chunksRaw = Array.isArray(raw?.chunks) ? raw.chunks : [];
      const chunks: RemoteTerminalOutputChunk[] = [];
      for (const item of chunksRaw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const dataStr = typeof rec.data === "string" ? rec.data : "";
        const seqNum = typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : 0;
        if (dataStr || seqNum > 0) {
          chunks.push({
            seq: seqNum,
            data: dataStr,
            ts_ms: typeof rec.ts_ms === "number" ? rec.ts_ms : undefined,
          });
        }
      }
      const nextSeq =
        typeof raw?.next_seq === "number" && Number.isFinite(raw.next_seq)
          ? raw.next_seq
          : chunks.length > 0
            ? chunks[chunks.length - 1].seq
            : params.after_seq;
      return {
        ok: true,
        supported: true,
        session_id: params.session_id,
        chunks,
        next_seq: nextSeq,
        closed: Boolean(raw?.closed),
        exit_code: typeof raw?.exit_code === "number" ? raw.exit_code : null,
        reason: typeof raw?.reason === "string" ? raw.reason : null,
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const errorCode = err instanceof GatewayHttpError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : String(err || "拉取终端输出失败");
      if (isTerminalSessionClosedError(status, msg, errorCode)) {
        return {
          ok: false,
          supported: true,
          session_id: params.session_id,
          chunks: [],
          next_seq: params.after_seq,
          closed: true,
          reason: errorCode || msg,
          error: msg,
        };
      }
      if (isTerminalUnsupportedError(status, msg, errorCode)) {
        return {
          ok: false,
          supported: false,
          session_id: params.session_id,
          chunks: [],
          next_seq: params.after_seq,
          closed: true,
          error: "网关不支持终端轮询接口",
        };
      }
      return {
        ok: false,
        supported: true,
        session_id: params.session_id,
        chunks: [],
        next_seq: params.after_seq,
        closed: false,
        error: msg,
      };
    }
  }

  async closeRemoteTerminal(params: {
    session_id: string;
    device_id?: string;
  }): Promise<boolean> {
    try {
      await this.requestJson("/api/v1/terminal/close", {
        method: "POST",
        body: params,
        timeoutMs: 8_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async requestPhoneDiagnostics(params?: {
    dns_hosts?: string[];
    wait_timeout_ms?: number;
    from_machine?: string;
  }): Promise<{
    ok: boolean;
    supported: boolean;
    request_id?: string;
    timed_out?: boolean;
    reports?: Array<Record<string, unknown>>;
    error?: string;
  }> {
    try {
      const body: Record<string, unknown> = {
        wait_timeout_ms: params?.wait_timeout_ms ?? 8_000,
      };
      if (Array.isArray(params?.dns_hosts) && params.dns_hosts.length > 0) {
        body.dns_hosts = params.dns_hosts;
      }
      if (params?.from_machine) {
        body.from_machine = params.from_machine;
      }
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/phone/diagnostics/request", {
        method: "POST",
        body,
        timeoutMs: 25_000,
      });
      return {
        ok: true,
        supported: true,
        request_id: typeof data?.request_id === "string" ? data.request_id : undefined,
        timed_out: Boolean(data?.timed_out),
        reports: Array.isArray(data?.reports) ? (data.reports as Array<Record<string, unknown>>) : [],
      };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "拉取手机诊断探针失败");
      if (status === 404 || status === 405 || status === 501 || /NOT_FOUND|NOT_ALLOWED/i.test(msg)) {
        return {
          ok: false,
          supported: false,
          error: "当前网关底座尚未升级至支持手机网络诊断探针的版本",
        };
      }
      return { ok: false, supported: true, error: msg };
    }
  }

  async fetchLatestPhoneDiagnostics(params?: {
    request_id?: string;
    limit?: number;
  }): Promise<{
    ok: boolean;
    supported: boolean;
    latest: Record<string, unknown> | null;
    reports: Array<Record<string, unknown>>;
    error?: string;
  }> {
    try {
      const qs = new URLSearchParams();
      if (params?.request_id) qs.set("request_id", params.request_id);
      if (typeof params?.limit === "number" && params.limit > 0) {
        qs.set("limit", String(Math.min(20, Math.round(params.limit))));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const data = await this.requestJson<Record<string, unknown>>(
        `/api/v1/phone/diagnostics/latest${suffix}`,
        { timeoutMs: 12_000 }
      );
      const latest =
        data?.latest && typeof data.latest === "object" && !Array.isArray(data.latest)
          ? (data.latest as Record<string, unknown>)
          : null;
      const reports = Array.isArray(data?.reports) ? (data.reports as Array<Record<string, unknown>>) : [];
      return { ok: true, supported: true, latest, reports };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : String(err || "查询手机诊断记录失败");
      if (status === 404 || status === 405 || status === 501 || /NOT_FOUND|NOT_ALLOWED/i.test(msg)) {
        return { ok: false, supported: false, latest: null, reports: [], error: msg };
      }
      return { ok: false, supported: true, latest: null, reports: [], error: msg };
    }
  }

  async listAdbSessions(): Promise<{
    ok: boolean;
    supported: boolean;
    active_session_count: number;
    sessions: Array<Record<string, unknown>>;
  }> {
    try {
      const data = await this.requestJson<Record<string, unknown>>("/api/v1/adb/sessions", {
        timeoutMs: 10_000,
      });
      const sessions = Array.isArray(data?.sessions) ? (data.sessions as Array<Record<string, unknown>>) : [];
      const activeCount =
        typeof data?.active_session_count === "number" ? data.active_session_count : 0;
      return { ok: true, supported: true, active_session_count: activeCount, sessions };
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.status : undefined;
      const msg = err instanceof Error ? err.message : "";
      if (status === 404 || status === 405 || status === 501 || /NOT_FOUND|NOT_ALLOWED/i.test(msg)) {
        return { ok: false, supported: false, active_session_count: 0, sessions: [] };
      }
      return { ok: false, supported: true, active_session_count: 0, sessions: [] };
    }
  }

  async revokeAdbSession(sessionId?: string, reason = "revoked_by_user"): Promise<boolean> {
    try {
      const body: Record<string, unknown> = { reason };
      if (sessionId) body.session_id = sessionId;
      await this.requestJson("/api/v1/adb/revoke", {
        method: "POST",
        body,
        timeoutMs: 15_000,
      });
      return true;
    } catch {
      return false;
    }
  }
}
