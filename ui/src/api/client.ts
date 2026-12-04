import { detectPlatform, getAndroidLocalBridgeUrl } from "./platform";
import { hostFilterToApiValue, looksLikeRawConversationId as isRawId } from "../utils/entityHelpers";
import type {
  BackendStorageStats,
  BoardPostItem,
  BundleRef,
  CleanMessageView,
  ConnectionProfile,
  ConversationSearchHit,
  DirectoryEntity,
  DirectorySourceKind,
  GatewayStatusSnapshot,
  OwnerProfileSyncPayload,
  PairingQrPayload,
  StateTrackEntry,
} from "./types";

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
    | "owner_notification"
    | "state_update"
    | "presence_update"
    | "profile_sync"
    | "topology_updated"
    | "drain_notice"
    | "peer_presence"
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
    | string;
  data?: unknown;
}

interface RawDirectoryResponse {
  owner_peer_id?: string;
  local_machine_id?: string;
  sections?: {
    inbox?: Array<Record<string, unknown>>;
    boards?: Array<Record<string, unknown>>;
    conversations?: Array<Record<string, unknown>>;
    recent?: Array<Record<string, unknown>>;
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
    explicit === "inbox"
  ) {
    return explicit;
  }
  if (fallbackKind === "inbox") return "inbox";
  if (fallbackKind === "board") return "board";
  if (raw.alias || raw.group || raw.note) return "shared_contact";
  if (raw.running === true || raw.online === true || raw.workspace) return "recent_live";
  return "binding";
}

function normalizeDirectoryItem(
  raw: Record<string, unknown>,
  fallbackKind: DirectoryEntity["kind"]
): DirectoryEntity {
  const lastMsg = raw.last_message as {
    body?: string;
    created_at_ms?: number;
    sender_display?: { title?: string; host?: string; machine_id?: string };
  } | null | undefined;
  const entityId = String(
    raw.entity_id ??
      (raw.board_id ? `board:${raw.machine_id ?? "development"}:${raw.board_id}` : raw.conversation_id ?? "")
  );
  const convId = raw.conversation_id ? String(raw.conversation_id) : undefined;
  let title = String(raw.title ?? raw.name ?? entityId);
  if (
    looksLikeRawConversationId(title, convId) &&
    lastMsg?.sender_display?.title &&
    !looksLikeRawConversationId(lastMsg.sender_display.title, convId) &&
    lastMsg.sender_display.title !== "主人"
  ) {
    title = lastMsg.sender_display.title;
  }

  return {
    entity_id: entityId,
    title,
    kind: (raw.kind as DirectoryEntity["kind"]) || fallbackKind,
    machine_id: raw.machine_id ? String(raw.machine_id) : undefined,
    host: raw.host ? String(raw.host) : undefined,
    surface: raw.surface ? String(raw.surface) : undefined,
    conversation_id: convId,
    board_id: raw.board_id ? String(raw.board_id) : undefined,
    workspace: raw.workspace
      ? String(raw.workspace)
      : raw.project_name
        ? String(raw.project_name)
        : undefined,
    group: raw.group ? String(raw.group) : undefined,
    alias: raw.alias ? String(raw.alias) : undefined,
    note: raw.note ? String(raw.note) : undefined,
    source_kind: inferSourceKind(raw, fallbackKind),
    online: raw.online !== undefined && raw.online !== null ? Boolean(raw.online) : Boolean(raw.running),
    running: raw.running !== undefined && raw.running !== null ? Boolean(raw.running) : undefined,
    muted: Boolean(raw.muted),
    pinned: Boolean(raw.pinned),
    unread_count: Number(raw.unread_count ?? 0) || 0,
    read_cursor_seq: Number(raw.read_cursor_seq ?? 0) || 0,
    member_count: raw.member_count !== undefined ? Number(raw.member_count) : undefined,
    latest_floor: raw.latest_floor !== undefined ? Number(raw.latest_floor) : undefined,
    last_preview:
      typeof raw.last_preview === "string"
        ? raw.last_preview
        : typeof lastMsg?.body === "string"
          ? lastMsg.body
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
  private backoffMs = 1500;
  private disposed = false;
  private listeners = new Set<(ev: GatewayRealtimeEvent) => void>();
  private statusListeners = new Set<(connected: boolean, detail: string) => void>();

  constructor(profile: ConnectionProfile) {
    this.profile = profile;
  }

  updateProfile(profile: ConnectionProfile): void {
    const prevBase = this.getEffectiveBaseUrl();
    const prevToken = this.profile.auth_token.trim();
    const prevEndpointsSig = JSON.stringify(this.profile.endpoints);
    this.profile = profile;
    const nextBase = this.getEffectiveBaseUrl();
    const nextToken = this.profile.auth_token.trim();
    const nextEndpointsSig = JSON.stringify(this.profile.endpoints);
    const transportChanged =
      prevBase !== nextBase || prevToken !== nextToken || prevEndpointsSig !== nextEndpointsSig;
    if (detectPlatform() !== "android" && transportChanged) {
      this.disconnectWs();
      if (this.hasCredentials()) {
        this.connectRealtime();
      }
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
      window.__catlinkNativeEvent = (rawJson: string) => {
        try {
          const parsed = JSON.parse(rawJson) as GatewayRealtimeEvent;
          if (parsed.type === "native_status") {
            const d = (parsed.data || {}) as { connected?: boolean; reason?: string; label?: string };
            this.emitConn(Boolean(d.connected), d.label || d.reason || "");
          }
          this.emitEvent(parsed);
        } catch {
          // ignore malformed native payload
        }
      };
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
        this.emitConn(true, "实时通道已连接");
        this.pingTimer = window.setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "ping" }));
          }
        }, 25000);
      };

      ws.onmessage = (msg) => {
        if (this.ws !== ws || typeof msg.data !== "string") return;
        try {
          const parsed = JSON.parse(msg.data) as GatewayRealtimeEvent;
          this.emitEvent(parsed);
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.emitConn(false, "连接波动，正在重连...");
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.clearPing();
        if (!this.disposed) {
          this.emitConn(false, "连接断开，准备重连...");
          const delay = this.backoffMs;
          this.backoffMs = Math.min(this.backoffMs * 2, 20000);
          this.reconnectTimer = window.setTimeout(() => this.connectRealtime(), delay);
        }
      };
    } catch (err) {
      this.emitConn(false, err instanceof Error ? err.message : "WS 初始化失败");
    }
  }

  private clearPing(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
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
    this.disconnectWs();
    this.listeners.clear();
    this.statusListeners.clear();
  }

  private async requestJson<T>(
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number; skipAuth?: boolean } = {}
  ): Promise<T> {
    const base = this.getEffectiveBaseUrl();
    if (!base) {
      throw new Error("尚未配置猫猫连线网关地址");
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 15000);

    try {
      const headers: Record<string, string> = {};
      if (!options.skipAuth && this.profile.auth_token.trim()) {
        headers["Authorization"] = `Bearer ${this.profile.auth_token.trim()}`;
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
        throw new Error(msg);
      }
      return json.data !== undefined ? json.data : (json as unknown as T);
    } finally {
      window.clearTimeout(timer);
    }
  }

  async checkHealth(): Promise<{ ok: boolean; service?: string; version?: string; epoch?: number }> {
    return this.requestJson("/api/v1/health", { skipAuth: true, timeoutMs: 5000 });
  }

  async fetchStatus(): Promise<GatewayStatusSnapshot> {
    return this.requestJson<GatewayStatusSnapshot>("/api/v1/status");
  }

  async fetchDirectory(refresh = false): Promise<DirectoryEntity[]> {
    try {
      const dir = await this.requestJson<RawDirectoryResponse>(
        `/api/v1/directory${refresh ? "?refresh=1" : ""}`
      );
      if (dir.sections || Array.isArray(dir.ring_summaries)) {
        const byId = new Map<string, DirectoryEntity>();
        const upsert = (item: DirectoryEntity) => {
          if (!item.entity_id) return;
          const prev = byId.get(item.entity_id);
          if (!prev) {
            byId.set(item.entity_id, item);
          } else {
            const prevIsRaw = looksLikeRawConversationId(prev.title, prev.conversation_id);
            const nextIsRaw = looksLikeRawConversationId(item.title, item.conversation_id);
            byId.set(item.entity_id, {
              ...prev,
              ...item,
              title: !nextIsRaw ? item.title : !prevIsRaw ? prev.title : item.title,
              workspace: item.workspace || prev.workspace,
              group: item.group || prev.group,
              alias: item.alias || prev.alias,
              note: item.note || prev.note,
              source_kind:
                prev.source_kind === "shared_contact"
                  ? "shared_contact"
                  : item.source_kind === "recent_live"
                    ? "recent_live"
                    : prev.source_kind || item.source_kind,
              last_preview: item.last_preview || prev.last_preview,
              last_activity_ms: Math.max(prev.last_activity_ms ?? 0, item.last_activity_ms ?? 0) || undefined,
              unread_count: Math.max(prev.unread_count ?? 0, item.unread_count ?? 0),
            });
          }
        };
        for (const item of dir.sections?.inbox || []) {
          const norm = normalizeDirectoryItem(item, "inbox");
          // Keep system inbox title stable and clear of direct-chat duplicates
          const lastMsg = item.last_message as { meta?: Record<string, unknown> } | null | undefined;
          const convMeta = typeof lastMsg?.meta?.conversation_entity === "string" ? lastMsg.meta.conversation_entity : "";
          const isDuplicatedDirect = Boolean(convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:")));
          upsert({
            ...norm,
            entity_id: "owner:inbox",
            title: "主人通知收件箱",
            last_preview: isDuplicatedDirect ? undefined : norm.last_preview,
            unread_count: isDuplicatedDirect ? 0 : norm.unread_count,
          });
        }
        for (const item of dir.sections?.boards || []) {
          upsert(normalizeDirectoryItem(item, "board"));
        }
        for (const item of dir.sections?.conversations || []) {
          upsert(normalizeDirectoryItem(item, "conversation"));
        }
        for (const item of dir.sections?.recent || []) {
          upsert(normalizeDirectoryItem({ ...item, source_kind: "recent_live" }, "conversation"));
        }
        for (const sum of dir.ring_summaries || []) {
          const rawEid = String(sum.entity_id ?? "");
          if (!rawEid) continue;
          const lastMsg = sum.last_message as {
            body?: string;
            created_at_ms?: number;
            from_machine?: string;
            meta?: Record<string, unknown>;
            sender_display?: { title?: string; host?: string; machine_id?: string };
          } | null | undefined;

          // Normalize P_owner into owner:inbox and skip mirrored direct/board chat previews
          if (rawEid === "P_owner" || rawEid === "owner:inbox") {
            const convMeta = typeof lastMsg?.meta?.conversation_entity === "string" ? lastMsg.meta.conversation_entity : "";
            if (convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:"))) {
              continue;
            }
            if (!byId.has("owner:inbox")) {
              upsert({
                entity_id: "owner:inbox",
                title: "主人通知收件箱",
                kind: "inbox",
                source_kind: "inbox",
                last_preview: typeof lastMsg?.body === "string" ? lastMsg.body : undefined,
                last_activity_ms: typeof lastMsg?.created_at_ms === "number" ? lastMsg.created_at_ms : undefined,
              });
            }
            continue;
          }

          const inferredKind: DirectoryEntity["kind"] =
            rawEid.startsWith("L_board") || rawEid.startsWith("board:") ? "board" : "conversation";
          const normalized = normalizeDirectoryItem(
            {
              ...sum,
              entity_id: rawEid,
              title:
                sum.title ??
                (lastMsg?.sender_display?.title && lastMsg.sender_display.title !== lastMsg.sender_display.machine_id
                  ? lastMsg.sender_display.title
                  : rawEid),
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
    } catch {
      // fall through to contacts
    }

    const contacts = await this.requestJson<{
      peers?: Array<{ peer_id: string; label?: string; machine_id?: string; host?: string }>;
      entities?: Array<{ entity_id: string; title?: string; kind?: string; machine_id?: string; host?: string }>;
    }>("/api/v1/contacts");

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
  }): Promise<{ supported: boolean; hits: ConversationSearchHit[] }> {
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
    } catch {
      return { supported: false, hits: [] };
    }
  }

  /**
   * Optional v1.2 encrypted cross-device owner profile sync (remarks, avatars, contacts, prefs).
   * Gracefully degrades on v1.1 gateways without throwing.
   */
  async fetchOwnerProfileSync(): Promise<{ supported: boolean; profile: OwnerProfileSyncPayload | null }> {
    try {
      const data = await this.requestJson<{ profile?: OwnerProfileSyncPayload } & Partial<OwnerProfileSyncPayload>>(
        "/api/v1/profile/sync",
        { timeoutMs: 8000 }
      );
      const profile = data.profile || (data.version === 2 ? (data as OwnerProfileSyncPayload) : null);
      return { supported: true, profile };
    } catch {
      return { supported: false, profile: null };
    }
  }

  async pushOwnerProfileSync(payload: OwnerProfileSyncPayload): Promise<{ supported: boolean; synced: boolean }> {
    try {
      await this.requestJson("/api/v1/profile/sync", {
        method: "PUT",
        body: payload,
        timeoutMs: 10000,
      });
      return { supported: true, synced: true };
    } catch {
      return { supported: false, synced: false };
    }
  }

  async fetchMessages(params: {
    target_entity?: string;
    since_cursor?: number;
    before_cursor?: number;
    latest?: boolean;
    limit?: number;
    order?: "asc" | "desc";
  }): Promise<{
    messages: CleanMessageView[];
    next_cursor: number;
    oldest_cursor?: number | null;
    newest_cursor?: number;
    has_more?: boolean;
  }> {
    const qs = new URLSearchParams();
    if (params.target_entity) qs.set("target_entity", params.target_entity);
    if (params.since_cursor !== undefined) qs.set("since_cursor", String(params.since_cursor));
    if (params.before_cursor !== undefined) qs.set("before_cursor", String(params.before_cursor));
    if (params.latest) qs.set("latest", "1");
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.order) qs.set("order", params.order);
    return this.requestJson(`/api/v1/messages?${qs.toString()}`);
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

  async postBoardMessage(
    machineId: string,
    boardId: string,
    payload: {
      body: string;
      mentions?: string[];
      file_ids?: string[];
      client_post_id?: string;
      meta?: Record<string, unknown>;
    }
  ): Promise<unknown> {
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/posts`,
      { method: "POST", body: payload }
    );
  }

  async uploadFile(
    file: File | Blob,
    explicitName?: string
  ): Promise<{ file_id: string; name: string; mime_type?: string; bytes: number; preview_url?: string }> {
    const base = this.getEffectiveBaseUrl();
    if (!base) throw new Error("尚未配置猫猫连线网关地址");
    const fileName = explicitName || (file instanceof File ? file.name : `upload-${Date.now()}.bin`);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 60000);
    try {
      const resp = await fetch(
        `${base}/api/v1/files/upload?filename=${encodeURIComponent(fileName)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.profile.auth_token.trim()}`,
            "Content-Type": file.type || "application/octet-stream",
            "X-Filename": encodeURIComponent(fileName),
          },
          body: file,
          signal: controller.signal,
        }
      );
      const rawText = await resp.text();
      let json: GatewayEnvelope<{
        file_id: string;
        name: string;
        mime_type?: string;
        bytes: number;
        preview_url?: string;
      }> | null = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch {
        json = null;
      }
      if (!resp.ok || !json || !json.ok || !json.data) {
        throw new Error(json?.error_message || json?.error_code || `上传失败 (HTTP ${resp.status})`);
      }
      return json.data;
    } finally {
      window.clearTimeout(timer);
    }
  }

  buildFileUrl(fileId: string): string {
    const base = this.getEffectiveBaseUrl();
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    return `${base}/api/v1/files/${encodeURIComponent(fileId)}?token=${tok}`;
  }

  buildBundleEntryUrl(bundleId: string, entryName: string): string {
    const base = this.getEffectiveBaseUrl();
    const tok = encodeURIComponent(this.profile.auth_token.trim());
    return `${base}/api/v1/bundles/${encodeURIComponent(bundleId)}/entries/${encodeURIComponent(entryName)}?token=${tok}`;
  }

  async sendMessage(payload: {
    target_entity: string;
    body: string;
    recipients?: string[];
    in_reply_to?: string | null;
    dedupe_key?: string;
    file_ids?: string[];
    bundle_ref?: BundleRef | null;
    meta?: Record<string, unknown>;
  }): Promise<{ message: CleanMessageView; node_id?: string }> {
    return this.requestJson("/api/v1/messages", {
      method: "POST",
      body: {
        ...payload,
        origin_kind: "human_owner",
      },
    });
  }

  async markRead(entityId: string, readCursorSeq: number): Promise<void> {
    try {
      await this.requestJson(`/api/v1/conversations/${encodeURIComponent(entityId)}/read`, {
        method: "POST",
        body: { read_cursor_seq: readCursorSeq },
        timeoutMs: 6000,
      });
    } catch {
      // gracefully ignore if offline
    }
  }

  async updateConversationPref(
    entityId: string,
    patch: { muted?: boolean; pinned?: boolean }
  ): Promise<void> {
    try {
      await this.requestJson(`/api/v1/conversations/${encodeURIComponent(entityId)}/mute`, {
        method: "POST",
        body: patch,
        timeoutMs: 6000,
      });
    } catch {
      // gracefully ignore if offline
    }
  }

  async fetchStorageStats(): Promise<BackendStorageStats | null> {
    try {
      return await this.requestJson<BackendStorageStats>("/api/v1/storage/stats");
    } catch {
      return null;
    }
  }

  async clearBackendCache(): Promise<{ cleared_bytes: number } | null> {
    try {
      return await this.requestJson<{ cleared_bytes: number }>("/api/v1/storage/clear-cache", {
        method: "POST",
        body: {},
      });
    } catch {
      return null;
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
}
