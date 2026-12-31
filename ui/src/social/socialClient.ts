import type { CleanMessageView, MessageSearchHit } from "../api/types.ts";
import { formatRecoveryCodeGroups } from "./cardUri.ts";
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
  bridgeAccountUid?: string | null;
  bridgeAccountDisplayName?: string | null;
  bridgeAccountSafetyCode?: string | null;
}

export interface BridgeAccountSyncHint {
  uid: string;
  display_name: string;
  safety_code: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeDeviceList(raw: unknown, currentDeviceId?: string): SocialDeviceInfo[] {
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw).devices)
      ? (asRecord(raw).devices as unknown[])
      : [];
  return arr
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((d) => {
      const devId = String(d.device_id ?? "").trim();
      const devPk = String(d.device_ed25519_pk ?? d.device_pk ?? "").trim();
      return {
        device_id: devId,
        label: String(d.label ?? devId ?? "未知设备"),
        platform: String(d.platform ?? "unknown"),
        device_ed25519_pk: devPk || undefined,
        issued_at_ms: Number(d.issued_at_ms ?? 0) || 0,
        last_seen_ms: d.last_seen_ms !== undefined ? Number(d.last_seen_ms) || 0 : undefined,
        online: Boolean(d.online),
        revoked: Boolean(d.revoked),
        is_current: Boolean(d.is_current) || Boolean(currentDeviceId && devId === currentDeviceId),
      };
    });
}

function normalizeIdentityProfile(
  rawInput: unknown,
  opts: {
    ctx?: SocialEndpointContext;
    devices?: SocialDeviceInfo[];
    fromBridge?: boolean;
  } = {}
): SocialIdentityProfile {
  const raw = asRecord(rawInput);
  const uid = String(raw.uid ?? "").trim();
  const deviceId = String(raw.device_id ?? "").trim();
  const nestedSettings = asRecord(raw.settings);
  const avatarB64 = typeof raw.avatar_webp_b64 === "string" && raw.avatar_webp_b64.trim()
    ? raw.avatar_webp_b64.trim()
    : null;
  const rawAvatarUrl = typeof raw.avatar_url === "string" && raw.avatar_url.trim()
    ? raw.avatar_url.trim()
    : null;
  const avatarUrl = rawAvatarUrl || (avatarB64 ? `data:image/webp;base64,${avatarB64}` : null);
  const devices =
    opts.devices && opts.devices.length > 0
      ? opts.devices
      : normalizeDeviceList(raw.devices, deviceId);
  const connectedRelays = Array.isArray(raw.connected_relays)
    ? raw.connected_relays.map((r) => String(r)).filter(Boolean)
    : undefined;
  const derivedConnected =
    typeof raw.social_connected === "boolean"
      ? raw.social_connected
      : Boolean(
          opts.fromBridge
            ? opts.ctx?.gatewayConnected || devices.some((d) => d.online && !d.revoked)
            : (connectedRelays && connectedRelays.length > 0)
        );
  const allowDirectAdd =
    typeof nestedSettings.allow_direct_add === "boolean"
      ? nestedSettings.allow_direct_add
      : typeof raw.allow_direct_add === "boolean"
        ? raw.allow_direct_add
        : true;
  const showOnlinePresence =
    typeof nestedSettings.show_online_presence === "boolean"
      ? nestedSettings.show_online_presence
      : typeof raw.show_online_presence === "boolean"
        ? raw.show_online_presence
        : true;
  const sendReadReceipts =
    typeof nestedSettings.send_read_receipts === "boolean"
      ? nestedSettings.send_read_receipts
      : typeof raw.send_read_receipts === "boolean"
        ? raw.send_read_receipts
        : true;
  const minCardVerRaw = nestedSettings.min_card_ver ?? raw.min_card_ver ?? raw.card_ver;
  const minCardVer = Number.isFinite(Number(minCardVerRaw)) ? Number(minCardVerRaw) : undefined;
  return {
    initialized: typeof raw.initialized === "boolean" ? raw.initialized : Boolean(uid),
    uid,
    safety_code: String(raw.safety_code ?? ""),
    device_id: deviceId,
    display_name: String(raw.display_name ?? ""),
    avatar_webp_b64: avatarB64,
    avatar_url: avatarUrl,
    ed25519_pk: String(raw.ed25519_pk ?? raw.account_ed25519_pk ?? "") || undefined,
    x25519_pk: String(raw.x25519_pk ?? raw.account_x25519_pk ?? "") || undefined,
    role: typeof raw.role === "string" ? raw.role : opts.fromBridge ? "owner" : undefined,
    social_connected: derivedConnected,
    connected_relays: connectedRelays,
    settings: {
      allow_direct_add: allowDirectAdd,
      show_online_presence: showOnlinePresence,
      send_read_receipts: sendReadReceipts,
      ...(minCardVer !== undefined ? { min_card_ver: minCardVer } : {}),
    },
    devices,
  };
}

function normalizeFriendCardPayload(
  rawInput: unknown,
  fallbackDisplayName = ""
): SocialFriendCardPayload {
  const raw = asRecord(rawInput);
  const uri = String(raw.uri ?? raw.card_uri ?? "");
  const cardExpSec = Number(raw.card_exp_sec ?? 0);
  const expiresAtMs =
    Number(raw.expires_at_ms ?? 0) > 0
      ? Number(raw.expires_at_ms)
      : cardExpSec > 0
        ? cardExpSec * 1000
        : 0;
  return {
    uri,
    uid: String(raw.uid ?? ""),
    safety_code: String(raw.safety_code ?? ""),
    display_name: String(raw.display_name ?? fallbackDisplayName ?? ""),
    card_ver: Number(raw.card_ver ?? 1) || 1,
    cid_hex: typeof raw.cid_hex === "string" ? raw.cid_hex : undefined,
    expires_at_ms: expiresAtMs,
    reusable: Boolean(raw.reusable),
    has_admission: Boolean(raw.has_admission),
    relays_count: Number(raw.relays_count ?? 0) || 0,
    char_length: Number(raw.char_length ?? uri.length) || uri.length,
  };
}

function normalizeMigrationQrPayload(rawInput: unknown): SocialMigrationQrPayload {
  const raw = asRecord(rawInput);
  return {
    uri: String(raw.uri ?? ""),
    confirm_code: String(raw.confirm_code ?? raw.confirm_6 ?? ""),
    expires_at_ms: Number(raw.expires_at_ms ?? 0) || 0,
    device_enroll_token_prefix:
      typeof raw.device_enroll_token_prefix === "string" ? raw.device_enroll_token_prefix : undefined,
  };
}

function normalizeRecoveryCodePayload(rawInput: unknown): SocialRecoveryCodePayload {
  const raw = asRecord(rawInput);
  const code = String(raw.recovery_code ?? "");
  const rawGroups = Array.isArray(raw.word_groups)
    ? raw.word_groups.map((g) => String(g)).filter(Boolean)
    : [];
  const wordGroups =
    rawGroups.length > 0
      ? rawGroups
      : code
        ? formatRecoveryCodeGroups(code).split("-").filter(Boolean)
        : [];
  return {
    recovery_code: code,
    uid: String(raw.uid ?? ""),
    safety_code: String(raw.safety_code ?? ""),
    word_groups: wordGroups,
  };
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

export async function invokeAndroidSocial<T>(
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
  private lastKnownIdentity: SocialIdentityProfile | null = null;

  constructor(ctx: SocialEndpointContext = {}) {
    this.ctx = ctx;
  }

  updateContext(ctx: SocialEndpointContext) {
    this.ctx = ctx;
  }

  shouldPreferNative(): boolean {
    const platform = detectSocialPlatform();
    // Android ALWAYS uses its own peer-equal local SQLite + direct multi-cloud CRLY\x02
    // so the phone keeps chatting seamlessly even when all home PCs are powered off.
    if (platform === "android") return true;
    // Desktop Tauri shares the running local/paired CatLink Bridge v2.0.0 when connected
    // (single source of truth on the host PC, owner cluster admission card signing, AI @friend context),
    // and automatically falls back to its built-in Rust native social engine in standalone/friend mode.
    if (platform === "tauri") {
      return !(this.ctx.gatewayConnected && this.ctx.bridgeSupportsSocial);
    }
    return false;
  }

  /**
   * Returns a hint for Android users who are paired to a v2.0.0 PC Bridge with an active
   * social identity that differs from (or has not yet been migrated to) the phone's local identity.
   */
  getBridgeAccountSyncHint(currentIdentity?: SocialIdentityProfile | null): BridgeAccountSyncHint | null {
    if (detectSocialPlatform() !== "android") return null;
    if (!this.ctx.gatewayConnected || !this.ctx.bridgeSupportsSocial) return null;
    const bridgeUid = (this.ctx.bridgeAccountUid || "").trim();
    if (!bridgeUid) return null;
    const localUid = (currentIdentity?.uid || this.lastKnownIdentity?.uid || "").trim();
    if (localUid && localUid === bridgeUid) return null;
    return {
      uid: bridgeUid,
      display_name: (this.ctx.bridgeAccountDisplayName || "").trim() || "我的电脑",
      safety_code: (this.ctx.bridgeAccountSafetyCode || "").trim(),
    };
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

  discardStagedAttachment(fileId: string): boolean {
    if (!fileId) return false;
    return this.stagedAttachments.delete(fileId);
  }

  clearStagedAttachments(): void {
    this.stagedAttachments.clear();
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
      const preferNative = this.shouldPreferNative();
      if (!preferNative) {
        const httpRes = await this.requestHttp<Record<string, unknown>>("/api/v1/social/identity");
        if (httpRes.ok && httpRes.data !== undefined) {
          const devRes = await this.requestHttp<Record<string, unknown>>("/api/v1/social/devices").catch(() => null);
          const rawId = asRecord(httpRes.data);
          const devices = devRes?.ok && devRes.data ? normalizeDeviceList(devRes.data, String(rawId.device_id ?? "")) : [];
          const profile = normalizeIdentityProfile(rawId, { ctx: this.ctx, devices, fromBridge: true });
          this.lastKnownIdentity = profile;
          return { supported: true, profile };
        }
        if (httpRes.status !== 0 && httpRes.status !== 404) {
          return { supported: false };
        }
      }
      const raw = await this.callNativeFirst<Record<string, unknown>>(
        "get_identity",
        {},
        "/api/v1/social/identity"
      );
      const profile = normalizeIdentityProfile(raw, { ctx: this.ctx, fromBridge: !preferNative });
      this.lastKnownIdentity = profile;
      return { supported: true, profile };
    } catch {
      return { supported: false };
    }
  }

  async initLocalIdentity(displayName: string): Promise<SocialIdentityProfile> {
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "init_identity",
      { display_name: displayName },
      "/api/v1/social/identity/init",
      { method: "POST", body: { display_name: displayName } }
    );
    const profile = normalizeIdentityProfile(raw, { ctx: this.ctx, fromBridge: !this.shouldPreferNative() });
    this.lastKnownIdentity = profile;
    return profile;
  }

  async createFriendCard(options: {
    reusable?: boolean;
    include_admission?: boolean;
    max_uses?: number;
    ttl_hours?: number;
    rotate?: boolean;
  } = {}): Promise<SocialFriendCardPayload> {
    const ttlSec = Math.max(60, Math.round((options.ttl_hours ?? (options.reusable ? 168 : 24)) * 3600));
    const bridgeBody = {
      reusable: Boolean(options.reusable),
      include_admission: options.include_admission !== false,
      max_uses: options.max_uses ?? (options.reusable ? 20 : 1),
      ttl_sec: ttlSec,
      adm_ttl_sec: ttlSec,
    };
    const fallbackName = this.lastKnownIdentity?.display_name || this.ctx.bridgeAccountDisplayName || "";

    // On Android paired to the owner's v2.0.0 PC Bridge with the same account UID,
    // ask the PC Bridge to mint the complete f1# card with cluster admission ticket first,
    // gracefully falling back to local Android native signing when the home PC is offline.
    const canMintAdmissionViaBridge =
      detectSocialPlatform() === "android" &&
      Boolean(this.ctx.gatewayConnected && this.ctx.bridgeSupportsSocial) &&
      options.include_admission !== false &&
      Boolean(
        this.ctx.bridgeAccountUid &&
          this.lastKnownIdentity?.uid &&
          this.ctx.bridgeAccountUid === this.lastKnownIdentity.uid
      );

    if (!this.shouldPreferNative() || canMintAdmissionViaBridge) {
      if (options.rotate) {
        await this.requestHttp("/api/v1/social/settings", {
          method: "PUT",
          body: { bump_card_ver: true },
        }).catch(() => {});
      }
      const httpRes = await this.requestHttp<Record<string, unknown>>("/api/v1/social/identity/card", {
        method: "POST",
        body: bridgeBody,
      });
      if (httpRes.ok && httpRes.data !== undefined) {
        return normalizeFriendCardPayload(httpRes.data, fallbackName);
      }
      if (!canMintAdmissionViaBridge && httpRes.status !== 0 && httpRes.status !== 404) {
        throw new Error(httpRes.error || `请求 /api/v1/social/identity/card 失败 (${httpRes.status})`);
      }
    }

    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "create_friend_card",
      options as Record<string, unknown>,
      "/api/v1/social/identity/card",
      { method: "POST", body: bridgeBody }
    );
    return normalizeFriendCardPayload(raw, fallbackName);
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
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "update_settings",
      patch as Record<string, unknown>,
      "/api/v1/social/settings",
      { method: "PUT", body: patch }
    );
    const profile = normalizeIdentityProfile(raw, {
      ctx: this.ctx,
      devices: this.lastKnownIdentity?.devices,
      fromBridge: !this.shouldPreferNative(),
    });
    this.lastKnownIdentity = profile;
    return profile;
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
    return normalizeDeviceList(res, this.lastKnownIdentity?.device_id);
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
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "export_recovery_code",
      {},
      "/api/v1/social/identity/export-recovery",
      { method: "POST", body: {} }
    );
    return normalizeRecoveryCodePayload(raw);
  }

  async importRecoveryCode(recoveryCode: string, displayName?: string): Promise<SocialIdentityProfile> {
    const body = { recovery_code: recoveryCode.trim(), ...(displayName?.trim() ? { display_name: displayName.trim() } : {}) };
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "import_recovery_code",
      body,
      "/api/v1/social/identity/import-recovery",
      { method: "POST", body }
    );
    const profile = normalizeIdentityProfile(raw, { ctx: this.ctx, fromBridge: !this.shouldPreferNative() });
    this.lastKnownIdentity = profile;
    return profile;
  }

  async createMigrationQr(): Promise<SocialMigrationQrPayload> {
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "create_migration_qr",
      {},
      "/api/v1/social/identity/migration-qr"
    );
    return normalizeMigrationQrPayload(raw);
  }

  async applyMigrationQr(migrationUri: string, deviceLabel?: string): Promise<SocialIdentityProfile> {
    const cleanUri = migrationUri.trim();
    const nativeBody = { migration_uri: cleanUri, ...(deviceLabel?.trim() ? { device_label: deviceLabel.trim() } : {}) };
    const bridgeBody = { uri: cleanUri, d1_uri: cleanUri, migration_uri: cleanUri, ...(deviceLabel?.trim() ? { device_label: deviceLabel.trim() } : {}) };
    const raw = await this.callNativeFirst<Record<string, unknown>>(
      "apply_migration_qr",
      nativeBody,
      "/api/v1/social/identity/import-migration",
      { method: "POST", body: bridgeBody }
    );
    const profile = normalizeIdentityProfile(raw, { ctx: this.ctx, fromBridge: !this.shouldPreferNative() });
    this.lastKnownIdentity = profile;
    return profile;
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
    const res = await this.callNativeFirst<{ msg_id?: string; message?: CleanMessageView }>(
      "send_message",
      payload,
      "/api/v1/messages",
      { method: "POST", body: payload }
    );
    for (const fid of consumedStagedIds) {
      this.stagedAttachments.delete(fid);
    }
    return {
      msg_id: res.msg_id || res.message?.msg_id || "",
      message: res.message,
    };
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
        `/api/v1/messages/search?${qs.toString()}`
      );
      const hits = Array.isArray(res) ? res : Array.isArray(res?.hits) ? res.hits : [];
      return entityId ? hits : hits.filter((h) => String(h.entity_id || "").startsWith("dm:"));
    } catch {
      return [];
    }
  }

  async updateFriendPref(
    peerUid: string,
    patch: { pinned?: boolean; muted?: boolean },
    entityId?: string
  ): Promise<{ ok?: boolean }> {
    const resolvedEntity =
      entityId ||
      (this.lastKnownIdentity?.uid && peerUid
        ? this.lastKnownIdentity.uid < peerUid
          ? `dm:${this.lastKnownIdentity.uid}:${peerUid}`
          : `dm:${peerUid}:${this.lastKnownIdentity.uid}`
        : "");
    const httpPath = resolvedEntity
      ? `/api/v1/conversations/${encodeURIComponent(resolvedEntity)}/mute`
      : `/api/v1/social/friends/${encodeURIComponent(peerUid)}`;
    const httpMethod = resolvedEntity ? "POST" : "PATCH";
    return this.callNativeFirst<{ ok?: boolean }>(
      "update_friend_pref",
      { peer_uid: peerUid, ...patch },
      httpPath,
      { method: httpMethod, body: patch }
    );
  }

  async recallFriendMessage(entityId: string, msgId: string): Promise<{ ok?: boolean }> {
    return this.callNativeFirst<{ ok?: boolean }>(
      "recall_message",
      { entity_id: entityId, msg_id: msgId },
      "/api/v1/social/messages/recall",
      { method: "POST", body: { entity_id: entityId, msg_id: msgId } }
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
    if (this.shouldPreferNative()) {
      if (platform === "android") {
        return `${ANDROID_SOCIAL_MEDIA_ORIGIN}/${clean}`;
      }
      if (platform === "tauri") {
        return `${TAURI_SOCIAL_MEDIA_ORIGIN}/${clean}`;
      }
    }
    const resolved = this.resolveHttpBase();
    if (!resolved) {
      return `/api/v1/social/media/${clean}`;
    }
    const tokenQs = resolved.authToken ? `?token=${encodeURIComponent(resolved.authToken)}` : "";
    return `${resolved.baseUrl}/api/v1/social/media/${clean}${tokenQs}`;
  }
}
