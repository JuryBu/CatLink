import { detectPlatform, getAndroidLocalBridgeUrl } from "./platform";
import type {
  BackendStorageStats,
  BoardPostItem,
  BundleRef,
  CleanMessageView,
  ConnectionProfile,
  DirectoryEntity,
  GatewayStatusSnapshot,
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
    devices?: Array<Record<string, unknown>>;
  };
  ring_summaries?: Array<Record<string, unknown>>;
  entities?: DirectoryEntity[];
}

function normalizeDirectoryItem(
  raw: Record<string, unknown>,
  fallbackKind: DirectoryEntity["kind"]
): DirectoryEntity {
  const lastMsg = raw.last_message as { body?: string; created_at_ms?: number } | null | undefined;
  const entityId = String(
    raw.entity_id ??
      (raw.board_id ? `board:${raw.machine_id ?? "development"}:${raw.board_id}` : raw.conversation_id ?? "")
  );
  return {
    entity_id: entityId,
    title: String(raw.title ?? raw.name ?? entityId),
    kind: (raw.kind as DirectoryEntity["kind"]) || fallbackKind,
    machine_id: raw.machine_id ? String(raw.machine_id) : undefined,
    host: raw.host ? String(raw.host) : undefined,
    conversation_id: raw.conversation_id ? String(raw.conversation_id) : undefined,
    board_id: raw.board_id ? String(raw.board_id) : undefined,
    online: raw.online !== undefined ? Boolean(raw.online) : Boolean(raw.running),
    running: raw.running !== undefined ? Boolean(raw.running) : undefined,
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
    this.profile = profile;
    if (detectPlatform() !== "android") {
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
        if (typeof msg.data !== "string") return;
        try {
          const parsed = JSON.parse(msg.data) as GatewayRealtimeEvent;
          this.emitEvent(parsed);
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        this.emitConn(false, "连接波动，正在重连...");
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
        }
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
      try {
        this.ws.close(1000, "client_reset");
      } catch {
        // ignore
      }
      this.ws = null;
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
      const json = (await resp.json()) as GatewayEnvelope<T>;
      if (!resp.ok || !json.ok) {
        throw new Error(json.error_message || json.error_code || `HTTP ${resp.status}`);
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
            byId.set(item.entity_id, {
              ...prev,
              ...item,
              title: prev.title && prev.title !== prev.entity_id ? prev.title : item.title,
              last_preview: item.last_preview || prev.last_preview,
              last_activity_ms: Math.max(prev.last_activity_ms ?? 0, item.last_activity_ms ?? 0) || undefined,
              unread_count: Math.max(prev.unread_count ?? 0, item.unread_count ?? 0),
            });
          }
        };
        for (const item of dir.sections?.inbox || []) {
          upsert(normalizeDirectoryItem(item, "inbox"));
        }
        for (const item of dir.sections?.boards || []) {
          upsert(normalizeDirectoryItem(item, "board"));
        }
        for (const item of dir.sections?.conversations || []) {
          upsert(normalizeDirectoryItem(item, "conversation"));
        }
        for (const sum of dir.ring_summaries || []) {
          const eid = String(sum.entity_id ?? "");
          if (!eid) continue;
          const inferredKind: DirectoryEntity["kind"] =
            eid === "owner:inbox" || eid === "P_owner"
              ? "inbox"
              : eid.startsWith("L_board") || eid.startsWith("board:")
                ? "board"
                : "conversation";
          const lastMsg = sum.last_message as {
            body?: string;
            created_at_ms?: number;
            from_machine?: string;
            sender_display?: { title?: string; host?: string; machine_id?: string };
          } | null | undefined;
          const normalized = normalizeDirectoryItem(
            {
              ...sum,
              title:
                sum.title ??
                (lastMsg?.sender_display?.title && lastMsg.sender_display.title !== lastMsg.sender_display.machine_id
                  ? lastMsg.sender_display.title
                  : eid),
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
        });
      }
    }
    return merged;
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
    payload: { body: string; mentions?: string[]; file_ids?: string[]; client_post_id?: string }
  ): Promise<unknown> {
    return this.requestJson(
      `/api/v1/boards/${encodeURIComponent(machineId)}/${encodeURIComponent(boardId)}/posts`,
      { method: "POST", body: payload }
    );
  }

  async uploadFile(
    file: File
  ): Promise<{ file_id: string; name: string; mime_type?: string; bytes: number; preview_url?: string }> {
    const base = this.getEffectiveBaseUrl();
    if (!base) throw new Error("尚未配置猫猫连线网关地址");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 60000);
    try {
      const resp = await fetch(
        `${base}/api/v1/files/upload?filename=${encodeURIComponent(file.name)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.profile.auth_token.trim()}`,
            "Content-Type": file.type || "application/octet-stream",
            "X-Filename": encodeURIComponent(file.name),
          },
          body: file,
          signal: controller.signal,
        }
      );
      const json = (await resp.json()) as GatewayEnvelope<{
        file_id: string;
        name: string;
        mime_type?: string;
        bytes: number;
        preview_url?: string;
      }>;
      if (!resp.ok || !json.ok || !json.data) {
        throw new Error(json.error_message || json.error_code || `上传失败 (${resp.status})`);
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
