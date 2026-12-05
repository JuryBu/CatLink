import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type ConnectionProfile,
  type ResolvedTheme,
  type StoredAppState,
  type ThemeMode,
  type UiPersonalization,
} from "./types";
import {
  APP_FALLBACK_VERSION,
  isValidSha256Hex,
  normalizeUpdateProgress,
  normalizeVersionTag,
  type UpdateProgressEvent,
} from "../utils/updater";

interface AndroidBridge {
  getLocalBridgeBaseUrl(): string;
  getConnectionConfig(): string;
  saveConnectionConfig(json: string): string;
  loadUiPrefs(): string;
  saveUiPrefs(json: string): void;
  setActiveEntity(entityId: string): void;
  setStatusBarLight(isLight: boolean): void;
  isIgnoringBatteryOptimizations(): boolean;
  openBatteryOptimizationSettings(): void;
  getPlatformInfo(): string;
  canInstallPackages?(): boolean;
  startSelfUpdate?(downloadUrl: string, expectedSha256: string, versionTag: string): string;
  resumePendingApkInstall?(): string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    CatLinkAndroid?: AndroidBridge;
    __catlinkNativeEvent?: (rawJson: string) => void;
    __catlinkHandleBack?: () => boolean;
  }
}

export type RuntimePlatform = "tauri" | "android" | "web";

export type DesktopTrayAction =
  | "toggle_dnd"
  | "toggle_sound"
  | "cycle_theme"
  | "open_settings"
  | "open_pairing"
  | "open_appearance"
  | "open_updates"
  | "clear_cache";

export interface AppRuntimeInfo {
  platform: RuntimePlatform;
  version: string;
  versionCode?: number;
  os?: string;
  arch?: string;
  sdk?: number;
  model?: string;
  canSelfUpdate: boolean;
}

export interface StartSelfUpdateResult {
  started: boolean;
  error?: string;
}

export interface ResumeInstallResult {
  ok: boolean;
  message?: string;
}

export interface LocalBootstrapInfo {
  found: boolean;
  gateway_url?: string | null;
  auth_token?: string | null;
  source_label?: string | null;
  machine_id?: string | null;
}

const STORAGE_KEY_CONN = "catlink.connection.v1";
const STORAGE_KEY_UI = "catlink.personalization.v1";

export function detectPlatform(): RuntimePlatform {
  if (typeof window === "undefined") return "web";
  if (window.CatLinkAndroid) return "android";
  if (window.__TAURI_INTERNALS__) return "tauri";
  return "web";
}

function hydrateConnection(raw: Partial<ConnectionProfile> | null | undefined): ConnectionProfile {
  const base: ConnectionProfile = {
    ...DEFAULT_CONNECTION_PROFILE,
    endpoints: [],
    muted_entities: [],
  };
  if (!raw || typeof raw !== "object") return base;
  return {
    endpoints: Array.isArray(raw.endpoints)
      ? raw.endpoints.filter((e): e is ConnectionProfile["endpoints"][number] => Boolean(e && typeof e.url === "string"))
      : [],
    auth_token: typeof raw.auth_token === "string" ? raw.auth_token : "",
    cluster_secret: typeof raw.cluster_secret === "string" ? raw.cluster_secret : undefined,
    owner_peer_id: typeof raw.owner_peer_id === "string" && raw.owner_peer_id.trim() ? raw.owner_peer_id : "P_owner",
    muted_entities: Array.isArray(raw.muted_entities)
      ? raw.muted_entities.filter((id): id is string => typeof id === "string")
      : [],
    notifications_enabled:
      typeof raw.notifications_enabled === "boolean" ? raw.notifications_enabled : true,
  };
}

function hydratePersonalization(raw: Partial<UiPersonalization> | null | undefined): UiPersonalization {
  const base: UiPersonalization = {
    ...DEFAULT_PERSONALIZATION,
    theme_schedule: { ...DEFAULT_PERSONALIZATION.theme_schedule },
  };
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    theme_schedule: { ...base.theme_schedule, ...(raw.theme_schedule || {}) },
    entity_wallpapers: raw.entity_wallpapers && typeof raw.entity_wallpapers === "object" ? raw.entity_wallpapers : {},
    entity_avatars: raw.entity_avatars && typeof raw.entity_avatars === "object" ? raw.entity_avatars : {},
    entity_aliases: raw.entity_aliases && typeof raw.entity_aliases === "object" ? raw.entity_aliases : {},
    entity_notify_modes:
      raw.entity_notify_modes && typeof raw.entity_notify_modes === "object" ? raw.entity_notify_modes : {},
    resolved_titles: raw.resolved_titles && typeof raw.resolved_titles === "object" ? raw.resolved_titles : {},
    pinned_entities: Array.isArray(raw.pinned_entities) ? raw.pinned_entities : [],
    my_contact_ids: Array.isArray(raw.my_contact_ids) ? raw.my_contact_ids : [],
    removed_contact_ids: Array.isArray(raw.removed_contact_ids) ? raw.removed_contact_ids : [],
    hidden_from_messages: Array.isArray(raw.hidden_from_messages) ? raw.hidden_from_messages : [],
    custom_stickers: Array.isArray(raw.custom_stickers) ? raw.custom_stickers : [],
    update_mirror_prefix:
      typeof raw.update_mirror_prefix === "string" ? raw.update_mirror_prefix : "",
  };
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export async function getDesktopWindowApi() {
  if (detectPlatform() !== "tauri") return null;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

export async function listenDesktopTrayActions(
  handler: (action: DesktopTrayAction) => void
): Promise<() => void> {
  if (detectPlatform() !== "tauri") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<string>("catlink://tray-action", (ev) => {
      if (typeof ev.payload === "string") {
        handler(ev.payload as DesktopTrayAction);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export async function listenDesktopUpdateProgress(
  handler: (progress: UpdateProgressEvent) => void
): Promise<() => void> {
  if (detectPlatform() !== "tauri") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<unknown>("catlink://update-progress", (ev) => {
      const normalized = normalizeUpdateProgress(ev.payload);
      if (normalized) {
        handler(normalized);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export async function getAppRuntimeInfo(): Promise<AppRuntimeInfo> {
  const platform = detectPlatform();

  if (platform === "tauri") {
    try {
      const info = await tauriInvoke<{
        app_name?: string;
        version?: string;
        os?: string;
        arch?: string;
        is_desktop?: boolean;
      }>("get_platform_info");
      return {
        platform: "tauri",
        version: normalizeVersionTag(info?.version || APP_FALLBACK_VERSION),
        os: typeof info?.os === "string" ? info.os : undefined,
        arch: typeof info?.arch === "string" ? info.arch : undefined,
        canSelfUpdate: true,
      };
    } catch {
      return {
        platform: "tauri",
        version: APP_FALLBACK_VERSION,
        canSelfUpdate: true,
      };
    }
  }

  if (platform === "android" && window.CatLinkAndroid) {
    try {
      const raw = window.CatLinkAndroid.getPlatformInfo();
      const parsed = JSON.parse(raw) as {
        platform?: string;
        version?: string;
        version_code?: number;
        sdk?: number;
        model?: string;
      };
      return {
        platform: "android",
        version: normalizeVersionTag(parsed?.version || APP_FALLBACK_VERSION),
        versionCode:
          typeof parsed?.version_code === "number" && Number.isFinite(parsed.version_code)
            ? parsed.version_code
            : undefined,
        sdk: typeof parsed?.sdk === "number" && Number.isFinite(parsed.sdk) ? parsed.sdk : undefined,
        model: typeof parsed?.model === "string" ? parsed.model : undefined,
        canSelfUpdate: typeof window.CatLinkAndroid.startSelfUpdate === "function",
      };
    } catch {
      return {
        platform: "android",
        version: APP_FALLBACK_VERSION,
        canSelfUpdate: typeof window.CatLinkAndroid.startSelfUpdate === "function",
      };
    }
  }

  return {
    platform: "web",
    version: APP_FALLBACK_VERSION,
    canSelfUpdate: false,
  };
}

export async function getAppRuntimeVersion(): Promise<string> {
  const info = await getAppRuntimeInfo();
  return info.version;
}

export function canAndroidInstallPackages(): boolean | null {
  if (detectPlatform() === "android" && typeof window.CatLinkAndroid?.canInstallPackages === "function") {
    try {
      return Boolean(window.CatLinkAndroid.canInstallPackages());
    } catch {
      return null;
    }
  }
  return null;
}

export async function startNativeSelfUpdate(params: {
  downloadUrl: string;
  expectedSha256: string;
  versionTag: string;
}): Promise<StartSelfUpdateResult> {
  const downloadUrl = params.downloadUrl.trim();
  const expectedSha256 = params.expectedSha256.trim().toLowerCase();
  const versionTag = params.versionTag.trim();

  if (!/^https:\/\//i.test(downloadUrl)) {
    return { started: false, error: "仅允许通过安全 HTTPS 链接下载更新包" };
  }
  if (!isValidSha256Hex(expectedSha256)) {
    return { started: false, error: "缺少有效的 64 位 SHA-256 验签指纹，已中止更新" };
  }

  const platform = detectPlatform();
  if (platform === "tauri") {
    try {
      await tauriInvoke("install_desktop_update", {
        downloadUrl,
        expectedSha256,
        versionTag,
      });
      return { started: true };
    } catch (err) {
      return {
        started: false,
        error: err instanceof Error ? err.message : String(err || "桌面端更新启动失败"),
      };
    }
  }

  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.startSelfUpdate !== "function") {
      return {
        started: false,
        error: "当前安卓客户端尚未内置应用内自动更新桥接，请前往 Release 页面下载新版 APK 覆盖安装",
      };
    }
    try {
      const raw = window.CatLinkAndroid.startSelfUpdate(downloadUrl, expectedSha256, versionTag);
      const parsed = raw ? (JSON.parse(raw) as { started?: boolean; error?: string }) : null;
      if (parsed && typeof parsed.started === "boolean") {
        return { started: parsed.started, error: parsed.error };
      }
      return { started: true };
    } catch (err) {
      return {
        started: false,
        error: err instanceof Error ? err.message : "安卓端更新启动失败",
      };
    }
  }

  return {
    started: false,
    error: "网页预览端不支持自动覆盖安装，请前往 GitHub Release 下载桌面端或安卓端",
  };
}

export function resumePendingAndroidInstall(): ResumeInstallResult {
  if (detectPlatform() !== "android" || !window.CatLinkAndroid) {
    return { ok: false, message: "当前运行端无需手动恢复 APK 安装" };
  }
  if (typeof window.CatLinkAndroid.resumePendingApkInstall !== "function") {
    return { ok: false, message: "当前安卓客户端暂不支持恢复安装，请重新点击自动更新" };
  }
  try {
    const raw = window.CatLinkAndroid.resumePendingApkInstall();
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; message?: string }) : null;
    if (parsed && typeof parsed.ok === "boolean") {
      return { ok: parsed.ok, message: parsed.message };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "恢复安装失败，请检查未知来源应用权限后重试",
    };
  }
}

export async function readLocalGatewayBootstrap(): Promise<LocalBootstrapInfo> {
  if (detectPlatform() === "tauri") {
    try {
      return await tauriInvoke<LocalBootstrapInfo>("read_local_gateway_bootstrap");
    } catch {
      return { found: false };
    }
  }
  return { found: false };
}

export function getAndroidLocalBridgeUrl(): string {
  if (detectPlatform() === "android" && window.CatLinkAndroid) {
    try {
      return window.CatLinkAndroid.getLocalBridgeBaseUrl() || "";
    } catch {
      return "";
    }
  }
  return "";
}

let lastSavedAndroidConnJson: string | null = null;

export async function loadStoredState(): Promise<StoredAppState> {
  const platform = detectPlatform();
  let connection: ConnectionProfile = { ...DEFAULT_CONNECTION_PROFILE };
  let personalization: UiPersonalization = hydratePersonalization(null);

  if (platform === "android" && window.CatLinkAndroid) {
    try {
      const connRaw = window.CatLinkAndroid.getConnectionConfig();
      if (connRaw) {
        connection = hydrateConnection(JSON.parse(connRaw));
        lastSavedAndroidConnJson = JSON.stringify(connection);
      }
    } catch {
      // ignore malformed
    }
    try {
      const uiRaw = window.CatLinkAndroid.loadUiPrefs();
      if (uiRaw) personalization = hydratePersonalization(JSON.parse(uiRaw));
    } catch {
      // ignore malformed
    }
    return { connection, personalization };
  }

  if (platform === "tauri") {
    try {
      const raw = await tauriInvoke<string | null>("load_user_config");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredAppState>;
        if (parsed.connection) connection = hydrateConnection(parsed.connection);
        if (parsed.personalization) personalization = hydratePersonalization(parsed.personalization);
        return { connection, personalization };
      }
    } catch {
      // fallback to localStorage
    }
  }

  try {
    const connRaw = window.localStorage.getItem(STORAGE_KEY_CONN);
    if (connRaw) connection = hydrateConnection(JSON.parse(connRaw));
    const uiRaw = window.localStorage.getItem(STORAGE_KEY_UI);
    if (uiRaw) personalization = hydratePersonalization(JSON.parse(uiRaw));
  } catch {
    // ignore storage errors
  }

  return { connection, personalization };
}

export async function saveStoredState(state: StoredAppState): Promise<void> {
  const platform = detectPlatform();
  try {
    window.localStorage.setItem(STORAGE_KEY_CONN, JSON.stringify(state.connection));
    window.localStorage.setItem(STORAGE_KEY_UI, JSON.stringify(state.personalization));
  } catch {
    // ignore quota error when custom wallpaper is huge
  }

  if (platform === "android" && window.CatLinkAndroid) {
    try {
      const nextConnJson = JSON.stringify(state.connection);
      if (nextConnJson !== lastSavedAndroidConnJson) {
        window.CatLinkAndroid.saveConnectionConfig(nextConnJson);
        lastSavedAndroidConnJson = nextConnJson;
      }
      window.CatLinkAndroid.saveUiPrefs(JSON.stringify(state.personalization));
    } catch {
      // ignore
    }
    return;
  }

  if (platform === "tauri") {
    try {
      await tauriInvoke("save_user_config", { configJson: JSON.stringify(state) });
    } catch {
      // ignore
    }
  }
}

export async function syncTrayStatus(
  status: "online" | "degraded" | "offline",
  unreadCount: number,
  options?: { dnd?: boolean; soundEnabled?: boolean; themeMode?: ThemeMode }
): Promise<void> {
  if (detectPlatform() !== "tauri") return;
  try {
    await tauriInvoke("set_tray_state", {
      status,
      unreadCount,
      dnd: options?.dnd ?? false,
      soundEnabled: options?.soundEnabled ?? true,
      themeMode: options?.themeMode ?? "auto",
    });
  } catch {
    // ignore
  }
}

export function syncSystemStatusBar(theme: ResolvedTheme): void {
  if (detectPlatform() === "android" && window.CatLinkAndroid) {
    try {
      window.CatLinkAndroid.setStatusBarLight(theme === "light");
    } catch {
      // ignore
    }
  }
}

export function notifyActiveEntityToNative(entityId: string): void {
  if (detectPlatform() === "android" && window.CatLinkAndroid) {
    try {
      window.CatLinkAndroid.setActiveEntity(entityId);
    } catch {
      // ignore
    }
  }
}

export async function pushDesktopNotification(title: string, body: string): Promise<void> {
  const platform = detectPlatform();
  if (platform === "tauri") {
    try {
      await tauriInvoke("send_desktop_notification", { title, body });
    } catch {
      // ignore
    }
    return;
  }
  if (platform === "web" && typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      new Notification(title, { body });
    } catch {
      // ignore
    }
  }
}

let sharedChimeCtx: AudioContext | null = null;
let lastChimeAtMs = 0;

export function playSoftNotificationChime(): void {
  if (typeof window === "undefined") return;
  const nowMs = Date.now();
  if (nowMs - lastChimeAtMs < 400) return;
  lastChimeAtMs = nowMs;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedChimeCtx || sharedChimeCtx.state === "closed") {
      sharedChimeCtx = new AudioCtx();
    }
    if (sharedChimeCtx.state === "suspended") {
      void sharedChimeCtx.resume();
    }
    const now = sharedChimeCtx.currentTime;
    const osc = sharedChimeCtx.createOscillator();
    const gain = sharedChimeCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.08);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
    osc.connect(gain);
    gain.connect(sharedChimeCtx.destination);
    osc.start(now);
    osc.stop(now + 0.19);
  } catch {
    // ignore autoplay restriction
  }
}
