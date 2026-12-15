import type { CleanMessageView, MessageSearchHit } from "../api/types.ts";
import type {
  SocialAddFriendResult,
  SocialDeviceInfo,
  SocialFriendCardPayload,
  SocialFriendRecord,
  SocialIdentityProfile,
  SocialMigrationQrPayload,
  SocialPrivacySettings,
  SocialQuotaSummary,
  SocialRecoveryCodePayload,
} from "./socialTypes.ts";

function detectSocialPlatform(): "android" | "tauri" | "web" {
  if (typeof window === "undefined") return "web";
  const w = window as unknown as Record<string, unknown>;
  if (w.CatLinkAndroid && typeof w.CatLinkAndroid === "object") return "android";
  if (w.__TAURI_INTERNALS__ || w.__TAURI__) return "tauri";
  return "web";
}

function getSocialAndroidBridgeUrl(): string {
  if (typeof window === "undefined") return "";
  const bridge = (window as unknown as {
    CatLinkAndroid?: { getLocalBridgeUrl?: () => string; getSocialLocalBaseUrl?: () => string };
  }).CatLinkAndroid;
  try {
    return (bridge?.getLocalBridgeUrl?.() || "").trim();
  } catch {
    return "";
  }
}

export interface SocialEndpointContext {
  baseUrl?: string | null;
  authToken?: string | null;
  gatewayConnected?: boolean;
  bridgeSupportsSocial?: boolean;
}

export interface SocialInlineAttachmentPayload {
  name: string;
  mime: string;
  kind: "image" | "voice" | "file";
  bytes: number;
  data_b64: string;
  duration_ms?: number;
}

const MAX_SOCIAL_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const SOCIAL_LOCAL_FILE_PREFIX = "social_local_";

function inferSocialAttachmentKind(mime: string, name: string): "image" | "voice" | "file" {
  const m = (mime || "").toLowerCase();
  if (m.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(name)) return "image";
  if (m.startsWith("audio/") || /\.(m4a|mp3|wav|ogg|opus|webm|aac)$/i.test(name)) return "voice";
  return "file";
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取本地附件失败"));
    reader.readAsDataURL(blob);
  });
}

interface NativeSocialBridgeWindow {
  CatLinkAndroid?: {
    socialInvoke?: (method: string, paramsJson: string) => string;
    socialInvokeAsync?: (reqId: string, method: string, paramsJson: string) => void;
    getSocialLocalBaseUrl?: () => string;
  };
}

export const TAURI_SOCIAL_MEDIA_ORIGIN = "http://catlink-social-media.localhost";
export const ANDROID_SOCIAL_MEDIA_ORIGIN = "https://appassets.androidplatform.net/social-media";

export function isSocialMediaUrl(raw?: string | null): boolean {
  if (!raw) return false;
  const s = raw.trim();
  return (
    s.startsWith(`${ANDROID_SOCIAL_MEDIA_ORIGIN}/`) ||
    s.startsWith("/social-media/") ||
    s.startsWith(`${TAURI_SOCIAL_MEDIA_ORIGIN}/`) ||
    s.startsWith("/api/v1/social/media/") ||
    /\/api\/v1\/social\/media\//.test(s)
  );
}

const pendingAsyncAndroidCalls = new Map<
  string,
  { resolve: (raw: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

/** Called by MainActivity / native event dispatcher when `social_invoke_result` arrives. */
export function resolveAndroidSocialInvokeResult(reqId: string, rawResult: string): boolean {
  const entry = pendingAsyncAndroidCalls.get(reqId);
  if (!entry) return false;
  pendingAsyncAndroidCalls.delete(reqId);
  clearTimeout(entry.timer);
  entry.resolve(rawResult);
  return true;
}

async function invokeTauriSocial<T>(method: string, params: Record<string, unknown> = {}): Promise<T | null> {
  if (detectSocialPlatform() !== "tauri") return null;
  try {
    const mod = await import("@tauri-apps/api/core");
    const res = await mod.invoke<string | T>("social_invoke", {
      method,
      paramsJson: JSON.stringify(params),
    });
    if (typeof res === "string") {
      const parsed = JSON.parse(res) as { ok?: boolean; data?: T; error?: string };
      if (parsed && typeof parsed === "object" && "ok" in parsed) {
        if (!parsed.ok) throw new Error(parsed.error || `social_invoke(${method}) 失败`);
        return (parsed.data ?? null) as T | null;
      }
      return parsed as unknown as T;
    }
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Command social_invoke not found") || msg.includes("unknown command")) {
      return null;
    }
    throw err;
  }
}

async function invokeAndroidSocial<T>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 90_000
): Promise<T | null> {
  const bridge = (window as unknown as NativeSocialBridgeWindow).CatLinkAndroid;
  if (!bridge) return null;
  const parseRaw = (raw: string): T | null => {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ok?: boolean; data?: T; error?: string };
    if (!parsed.ok) {
      throw new Error(parsed.error || `社交操作 ${method} 失败`);
    }
    return (parsed.data ?? null) as T | null;
  };
  if (typeof bridge.socialInvokeAsync === "function") {
    const reqId = `soc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
    const raw = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAsyncAndroidCalls.delete(reqId);
        reject(new Error(`社交操作 ${method} 超时`));
      }, timeoutMs);
      pendingAsyncAndroidCalls.set(reqId, { resolve, reject, timer });
      try {
        bridge.socialInvokeAsync!(reqId, method, JSON.stringify(params));
      } catch (err) {
        pendingAsyncAndroidCalls.delete(reqId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return parseRaw(raw);
  }
  if (typeof bridge.socialInvoke !== "function") return null;
  return parseRaw(bridge.socialInvoke(method, JSON.stringify(params)));
}

export class CatLinkSocialClient {
  private ctx: SocialEndpointContext;
  private stagedAttachments = new Map<string, SocialInlineAttachmentPayload>();

  constructor(ctx: SocialEndpointContext = {}) {
    this.ctx = ctx;
  }

  updateContext(ctx: SocialEndpointContext) {
    this.ctx = ctx;
  }

  shouldPreferNative(): boolean {
    const platform = detectSocialPlatform();
    // Native Android & Tauri shells are peer-equal first-class social clients with local SQLite
    // + direct multi-cloud CRLY\x02, preventing split-brain when home PC powers on/off.
    return platform === "android" || platform === "tauri";
  }

  async stageSocialUploadFile(
    file: File | Blob,
    explicitName?: string
  ): Promise<{ file_id: string; name: string; bytes: number; mime_type: string; sha256: string }> {
    const size = file.size || 0;
    if (size <= 0) {
      throw new Error("不能发送空文件");
    }
    if (size > MAX_SOCIAL_ATTACHMENT_BYTES) {
      throw new Error("单次发送给好友的附件大小不能超过 32 MB");
    }
    const name = explicitName || (file instanceof File && file.name ? file.name : "attachment.bin");
    const mime = file.type || "application/octet-stream";
    const data_b64 = await readBlobAsBase64(file);
    const id = `${SOCIAL_LOCAL_FILE_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    this.stagedAttachments.set(id, {
      name,
      mime,
      kind: inferSocialAttachmentKind(mime, name),
      bytes: size,
      data_b64,
    });
    // Bound in-memory staged queue to at most 24 items
    while (this.stagedAttachments.size > 24) {
      const oldestKey = this.stagedAttachments.keys().next().value;
      if (!oldestKey) break;
      this.stagedAttachments.delete(oldestKey);
    }
    return {
      file_id: id,
      name,
      bytes: size,
      mime_type: mime,
      sha256: "",
    };
  }

  hasStagedAttachment(fileId: string): boolean {
    return this.stagedAttachments.has(fileId);
  }

  private resolveHttpBase(): { baseUrl: string; authToken: string } | null {
    const platform = detectSocialPlatform();
    if (platform === "android") {
      const bridge = (window as unknown as NativeSocialBridgeWindow).CatLinkAndroid;
      const socialLocal = bridge?.getSocialLocalBaseUrl?.()?.trim();
      const base = socialLocal || getSocialAndroidBridgeUrl() || this.ctx.baseUrl?.trim() || "";
      if (base) return { baseUrl: base.replace(/\/+$/, ""), authToken: this.ctx.authToken || "" };
      return null;
    }
    const base = this.ctx.baseUrl?.trim();
    if (base) {
      return { baseUrl: base.replace(/\/+$/, ""), authToken: this.ctx.authToken || "" };
    }
    return null;
  }

  private async requestHttp<T>(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number } = {}
  ): Promise<{ ok: boolean; status: number; data?: T; error?: string; code?: string }> {
    const resolved = this.resolveHttpBase();
    if (!resolved) {
      return { ok: false, status: 0, error: "尚未初始化本地社交引擎" };
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), init.timeoutMs ?? 20000);
    try {
      const headers: Record<string, string> = {};
      if (resolved.authToken) {
        headers["Authorization"] = `Bearer ${resolved.authToken}`;
      }
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(`${resolved.baseUrl}${path}`, {
        method: init.method || "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: ac.signal,
      });
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        json = null;
      }
      if (!res.ok) {
        const errObj = json?.error as Record<string, unknown> | string | undefined;
        const msg =
          typeof errObj === "string"
            ? errObj
            : typeof errObj?.message === "string"
              ? errObj.message
              : typeof json?.message === "string"
                ? json.message
                : `HTTP ${res.status}`;
        const code =
          typeof errObj === "object" && errObj && typeof errObj.code === "string"
            ? errObj.code
            : typeof json?.error_code === "string"
              ? json.error_code
              : undefined;
        return { ok: false, status: res.status, error: msg, code };
      }
      const data = (json && "data" in json ? json.data : json) as T;
      return { ok: true, status: res.status, data };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      window.clearTimeout(timer);
    }
  }

  private async callNativeFirst<T>(
    nativeMethod: string,
    params: Record<string, unknown>,
    httpPath: string,
    httpInit?: { method?: string; body?: unknown; timeoutMs?: number }
  ): Promise<T> {
    const platform = detectSocialPlatform();
    // On Android/Tauri in pure friend mode, offline-PC mode, or when Bridge lacks v2 social,
    // native social engine (direct multi-cloud CRLY\x02 + local SQLite) is authoritative with 0ms delay.
    const preferNative = this.shouldPreferNative();
    if (preferNative) {
      if (platform === "android") {
        const res = await invokeAndroidSocial<T>(nativeMethod, params, httpInit?.timeoutMs ?? 90_000);
        if (res !== null) return res;
      } else if (platform === "tauri") {
        const res = await invokeTauriSocial<T>(nativeMethod, params);
        if (res !== null) return res;
      }
    }
    const httpRes = await this.requestHttp<T>(httpPath, httpInit);
    if (httpRes.ok && httpRes.data !== undefined) {
      return httpRes.data;
    }
    // Fallback to native social engine when Bridge is older (< v2.0.0 returning 404) or offline
    if (httpRes.status === 0 || httpRes.status === 404) {
      if (platform === "android") {
        const res = await invokeAndroidSocial<T>(nativeMethod, params, httpInit?.timeoutMs ?? 90_000);
        if (res !== null) return res;
      } else if (platform === "tauri") {
        const res = await invokeTauriSocial<T>(nativeMethod, params);
        if (res !== null) return res;
      }
    }
    throw new Error(httpRes.error || `请求 ${httpPath} 失败 (${httpRes.status})`);
  }

  async getIdentity(): Promise<{ supported: boolean; profile?: SocialIdentityProfile }> {
    try {
      const profile = await this.callNativeFirst<SocialIdentityProfile>(
        "get_identity",
        {},
        "/api/v1/social/identity"
      );
      return { supported: true, profile };
    } catch {
      return { supported: false };
    }
  }

  async initLocalIdentity(displayName: string): Promise<SocialIdentityProfile> {
    return this.callNativeFirst<SocialIdentityProfile>(
      "init_identity",
      { display_name: displayName },
      "/api/v1/social/identity/init",
      { method: "POST", body: { display_name: displayName } }
    );
  }

  async createFriendCard(options: {
    reusable?: boolean;
    include_admission?: boolean;
    max_uses?: number;
    ttl_hours?: number;
    rotate?: boolean;
  } = {}): Promise<SocialFriendCardPayload> {
    return this.callNativeFirst<SocialFriendCardPayload>(
      "create_friend_card",
      options as Record<string, unknown>,
      "/api/v1/social/identity/card",
      { method: "POST", body: options }
    );
  }

  async addFriendByCard(cardUri: string, alias?: string): Promise<SocialAddFriendResult> {
    const body = { card_uri: cardUri.trim(), ...(alias?.trim() ? { alias: alias.trim() } : {}) };
    return this.callNativeFirst<SocialAddFriendResult>(
      "add_friend",
      body,
      "/api/v1/social/friends/add",
      { method: "POST", body }
    );
  }

  async listFriends(includeBlocked = true): Promise<SocialFriendRecord[]> {
    const res = await this.callNativeFirst<{ friends?: SocialFriendRecord[] } | SocialFriendRecord[]>(
      "list_friends",
      { include_blocked: includeBlocked },
      `/api/v1/social/friends?include_blocked=${includeBlocked ? "1" : "0"}`
    );
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.friends) ? res.friends : [];
  }

  async updateSettings(patch: Partial<SocialPrivacySettings> & {
    display_name?: string;
    avatar_webp_b64?: string | null;
  }): Promise<SocialIdentityProfile> {
    return this.callNativeFirst<SocialIdentityProfile>(
      "update_settings",
      patch as Record<string, unknown>,
      "/api/v1/social/settings",
      { method: "PUT", body: patch }
    );
  }

  async updateFriendAlias(peerUid: string, alias: string): Promise<SocialFriendRecord> {
    return this.callNativeFirst<SocialFriendRecord>(
      "update_friend_alias",
      { peer_uid: peerUid, alias },
      `/api/v1/social/friends/${encodeURIComponent(peerUid)}`,
      { method: "PATCH", body: { alias } }
    );
  }

  async setFriendBlocked(peerUid: string, blocked: boolean): Promise<{ ok: boolean }> {
    return this.callNativeFirst<{ ok: boolean }>(
      "block_friend",
      { peer_uid: peerUid, blocked },
      `/api/v1/social/friends/${encodeURIComponent(peerUid)}/block`,
      { method: "POST", body: { blocked } }
    );
  }

  async removeFriend(peerUid: string): Promise<{ ok: boolean }> {
    return this.callNativeFirst<{ ok: boolean }>(
      "remove_friend",
      { peer_uid: peerUid },
      `/api/v1/social/friends/${encodeURIComponent(peerUid)}`,
      { method: "DELETE" }
    );
  }

  async listDevices(): Promise<SocialDeviceInfo[]> {
    const res = await this.callNativeFirst<{ devices?: SocialDeviceInfo[] } | SocialDeviceInfo[]>(
      "list_devices",
      {},
      "/api/v1/social/devices"
    );
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.devices) ? res.devices : [];
  }

  async revokeDevice(deviceId: string): Promise<{ ok: boolean }> {
    return this.callNativeFirst<{ ok: boolean }>(
      "revoke_device",
      { device_id: deviceId },
      `/api/v1/social/devices/${encodeURIComponent(deviceId)}/revoke`,
      { method: "POST", body: {} }
    );
  }

  async exportRecoveryCode(): Promise<SocialRecoveryCodePayload> {
    return this.callNativeFirst<SocialRecoveryCodePayload>(
      "export_recovery_code",
      {},
      "/api/v1/social/identity/export-recovery",
      { method: "POST", body: {} }
    );
  }

  async importRecoveryCode(recoveryCode: string, displayName?: string): Promise<SocialIdentityProfile> {
    const body = { recovery_code: recoveryCode.trim(), ...(displayName?.trim() ? { display_name: displayName.trim() } : {}) };
    return this.callNativeFirst<SocialIdentityProfile>(
      "import_recovery_code",
      body,
      "/api/v1/social/identity/import-recovery",
      { method: "POST", body }
    );
  }

  async createMigrationQr(): Promise<SocialMigrationQrPayload> {
    return this.callNativeFirst<SocialMigrationQrPayload>(
      "create_migration_qr",
      {},
      "/api/v1/social/identity/migration-qr"
    );
  }

  async applyMigrationQr(migrationUri: string, deviceLabel?: string): Promise<SocialIdentityProfile> {
    const body = { migration_uri: migrationUri.trim(), ...(deviceLabel?.trim() ? { device_label: deviceLabel.trim() } : {}) };
    return this.callNativeFirst<SocialIdentityProfile>(
      "apply_migration_qr",
      body,
      "/api/v1/social/identity/apply-migration",
      { method: "POST", body }
    );
  }

  async getQuota(): Promise<SocialQuotaSummary | null> {
    try {
      return await this.callNativeFirst<SocialQuotaSummary>(
        "get_quota",
        {},
        "/api/v1/social/quota"
      );
    } catch {
      return null;
    }
  }

  async fetchFriendMessages(entityId: string, limit = 60, beforeTs?: number): Promise<CleanMessageView[]> {
    const qs = new URLSearchParams({ target_entity: entityId, limit: String(limit) });
    if (beforeTs && beforeTs > 0) qs.set("before_ts", String(beforeTs));
    const res = await this.callNativeFirst<{ messages?: CleanMessageView[] } | CleanMessageView[]>(
      "fetch_messages",
      { entity_id: entityId, limit, ...(beforeTs ? { before_ts: beforeTs } : {}) },
      `/api/v1/messages?${qs.toString()}`
    );
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.messages) ? res.messages : [];
  }

  async sendFriendMessage(params: {
    entity_id: string;
    body: string;
    file_ids?: string[];
    attachments?: SocialInlineAttachmentPayload[];
    in_reply_to?: string | null;
    sticker?: { id: string; label: string; data_url: string } | null;
    voice?: { duration_ms?: number; mime_type?: string } | null;
    dedupe_key?: string;
  }): Promise<{ msg_id: string; message?: CleanMessageView }> {
    const remainingFileIds: string[] = [];
    const inlineAttachments: SocialInlineAttachmentPayload[] = [...(params.attachments || [])];
    const consumedStagedIds: string[] = [];
    for (const fid of params.file_ids || []) {
      const staged = this.stagedAttachments.get(fid);
      if (staged) {
        const cloned: SocialInlineAttachmentPayload = { ...staged };
        if (params.voice?.duration_ms && cloned.kind === "voice" && !cloned.duration_ms) {
          cloned.duration_ms = params.voice.duration_ms;
        }
        inlineAttachments.push(cloned);
        consumedStagedIds.push(fid);
      } else {
        remainingFileIds.push(fid);
      }
    }
    const payload = {
      target_entity: params.entity_id,
      body: params.body,
      file_ids: remainingFileIds.length > 0 ? remainingFileIds : undefined,
      attachments: inlineAttachments.length > 0 ? inlineAttachments : undefined,
      in_reply_to: params.in_reply_to ?? undefined,
      meta: {
        ...(params.sticker ? { sticker: params.sticker } : {}),
        ...(params.voice ? { voice: params.voice } : {}),
      },
      dedupe_key: params.dedupe_key,
    };
    const res = await this.callNativeFirst<{ msg_id: string; message?: CleanMessageView }>(
      "send_message",
      payload,
      "/api/v1/messages",
      { method: "POST", body: payload }
    );
    for (const fid of consumedStagedIds) {
      this.stagedAttachments.delete(fid);
    }
    return res;
  }

  async markFriendRead(entityId: string, readUntilTsMs: number, readMsgId?: string): Promise<void> {
    await this.callNativeFirst<{ ok?: boolean }>(
      "mark_read",
      { entity_id: entityId, read_until_ts_ms: readUntilTsMs, ...(readMsgId ? { read_msg_id: readMsgId } : {}) },
      `/api/v1/conversations/${encodeURIComponent(entityId)}/read`,
      { method: "POST", body: { read_until_ts_ms: readUntilTsMs, read_msg_id: readMsgId } }
    );
  }

  async searchFriendMessages(query: string, entityId?: string, limit = 40): Promise<MessageSearchHit[]> {
    const q = query.trim();
    if (!q) return [];
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (entityId) qs.set("entity_id", entityId);
    try {
      const res = await this.callNativeFirst<{ hits?: MessageSearchHit[] } | MessageSearchHit[]>(
        "search_messages",
        { q, ...(entityId ? { entity_id: entityId } : {}), limit },
        `/api/v1/social/search?${qs.toString()}`
      );
      if (Array.isArray(res)) return res;
      return Array.isArray(res?.hits) ? res.hits : [];
    } catch {
      return [];
    }
  }

  async updateFriendPref(
    peerUid: string,
    patch: { pinned?: boolean; muted?: boolean }
  ): Promise<{ ok?: boolean }> {
    return this.callNativeFirst<{ ok?: boolean }>(
      "update_friend_pref",
      { peer_uid: peerUid, ...patch },
      `/api/v1/social/friends/${encodeURIComponent(peerUid)}`,
      { method: "PATCH", body: patch }
    );
  }

  async recallFriendMessage(entityId: string, msgId: string): Promise<{ ok?: boolean }> {
    return this.callNativeFirst<{ ok?: boolean }>(
      "recall_message",
      { entity_id: entityId, msg_id: msgId },
      `/api/v1/social/messages/${encodeURIComponent(msgId)}/recall`,
      { method: "POST", body: { entity_id: entityId } }
    );
  }

  async consumePendingOpenUris(): Promise<string[]> {
    if (detectSocialPlatform() !== "tauri") return [];
    try {
      const res = await invokeTauriSocial<{ uris?: string[] } | string[]>("consume_pending_open_uris", {});
      if (Array.isArray(res)) return res.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
      if (res && Array.isArray(res.uris)) {
        return res.uris.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
      }
      return [];
    } catch {
      return [];
    }
  }

  resolveSocialMediaUrl(bundleId: string): string {
    const clean = encodeURIComponent(bundleId.trim());
    const platform = detectSocialPlatform();
    if (platform === "android") {
      return `${ANDROID_SOCIAL_MEDIA_ORIGIN}/${clean}`;
    }
    if (platform === "tauri") {
      return `${TAURI_SOCIAL_MEDIA_ORIGIN}/${clean}`;
    }
    const resolved = this.resolveHttpBase();
    if (!resolved) {
      return `/api/v1/social/media/${clean}`;
    }
    const tokenQs = resolved.authToken ? `?token=${encodeURIComponent(resolved.authToken)}` : "";
    return `${resolved.baseUrl}/api/v1/social/media/${clean}${tokenQs}`;
  }
}
