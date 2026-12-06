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
  playNotificationSound,
  type NotificationSoundPreset,
} from "../utils/soundEffects";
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
  fetchHttpsText?(urlsJson: string): string;
  startSelfUpdate?(downloadUrl: string, expectedSha256: string, versionTag: string): string;
  startSelfUpdateMulti?(downloadUrlsJson: string, expectedSha256: string, versionTag: string): string;
  startWebOtaUpdate?(downloadUrlsJson: string, expectedSha256: string, versionTag: string): string;
  markWebOtaBootHealthy?(): boolean;
  getWebOtaStatusJson?(): string;
  resumePendingApkInstall?(): string;
  readClipboardText?(): string;
  getNotificationSoundStyle?(): string;
  setNotificationSoundStyle?(style: string): string;
  openNotificationChannelSettings?(): void;
  getConnectionStateJson?(): string;
  forceReconnect?(reason: string): boolean | string;
  getDiagnosticReportJson?(reason: string): string;
  markCrashReportUploaded?(): boolean | void;
  appendClientLog?(level: string, tag: string, msg: string): void;
  getBackgroundKeepAlive?(): boolean;
  setBackgroundKeepAlive?(enabled: boolean): boolean;
  launchRemoteSession?(specJson: string): string;
  getRemoteCapabilities?(): string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    CatLinkAndroid?: AndroidBridge;
    __catlinkNativeEvent?: (rawJson: string) => void;
    __catlinkPendingEvents?: string[];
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
  nativeVersion?: string;
  webOtaVersion?: string;
  versionCode?: number;
  os?: string;
  arch?: string;
  sdk?: number;
  model?: string;
  canSelfUpdate: boolean;
  supportsWebOta?: boolean;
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
    page_wallpapers:
      raw.page_wallpapers && typeof raw.page_wallpapers === "object" ? raw.page_wallpapers : {},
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
    sound_preset: raw.sound_preset || "classic",
    custom_sound_data_url:
      typeof raw.custom_sound_data_url === "string" ? raw.custom_sound_data_url : null,
    custom_sound_name:
      typeof raw.custom_sound_name === "string" ? raw.custom_sound_name : null,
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
        native_version?: string;
        web_ota_version?: string;
        version_code?: number;
        sdk?: number;
        model?: string;
        supports_web_ota?: boolean;
      };
      const effectiveVer = normalizeVersionTag(parsed?.version || APP_FALLBACK_VERSION);
      const nativeVer = parsed?.native_version
        ? normalizeVersionTag(parsed.native_version)
        : effectiveVer;
      const otaVer = parsed?.web_ota_version ? normalizeVersionTag(parsed.web_ota_version) : "";
      return {
        platform: "android",
        version: effectiveVer,
        nativeVersion: nativeVer,
        webOtaVersion: otaVer || undefined,
        versionCode:
          typeof parsed?.version_code === "number" && Number.isFinite(parsed.version_code)
            ? parsed.version_code
            : undefined,
        sdk: typeof parsed?.sdk === "number" && Number.isFinite(parsed.sdk) ? parsed.sdk : undefined,
        model: typeof parsed?.model === "string" ? parsed.model : undefined,
        canSelfUpdate:
          typeof window.CatLinkAndroid.startSelfUpdateMulti === "function" ||
          typeof window.CatLinkAndroid.startSelfUpdate === "function",
        supportsWebOta:
          Boolean(parsed?.supports_web_ota) &&
          typeof window.CatLinkAndroid.startWebOtaUpdate === "function",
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

export async function openExternalUrl(rawUrl: string): Promise<boolean> {
  const url = String(rawUrl ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return false;

  if (detectPlatform() === "tauri") {
    try {
      await tauriInvoke("open_external_url", { url });
      return true;
    } catch {
      return false;
    }
  }

  try {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

export async function fetchNativeHttpsText(urls: string[]): Promise<string | null> {
  const validUrls = urls.map((u) => u.trim()).filter((u) => /^https:\/\//i.test(u));
  if (validUrls.length === 0) return null;

  const platform = detectPlatform();
  if (platform === "tauri") {
    try {
      const text = await tauriInvoke<string>("fetch_https_text", { urls: validUrls });
      return typeof text === "string" && text.trim().length > 0 ? text : null;
    } catch {
      return null;
    }
  }

  if (platform === "android" && typeof window.CatLinkAndroid?.fetchHttpsText === "function") {
    try {
      const raw = window.CatLinkAndroid.fetchHttpsText(JSON.stringify(validUrls));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { ok?: boolean; text?: string };
      if (parsed?.ok && typeof parsed.text === "string" && parsed.text.trim().length > 0) {
        return parsed.text;
      }
      return null;
    } catch {
      return null;
    }
  }

  return null;
}

export function markAndroidWebOtaHealthy(): boolean {
  if (detectPlatform() === "android" && typeof window.CatLinkAndroid?.markWebOtaBootHealthy === "function") {
    try {
      return Boolean(window.CatLinkAndroid.markWebOtaBootHealthy());
    } catch {
      return false;
    }
  }
  return false;
}

export async function startNativeSelfUpdate(params: {
  downloadUrl: string;
  downloadUrls?: string[];
  expectedSha256: string;
  expectedBytes?: number;
  versionTag: string;
  updateKind?: "web_ota" | "full_package";
}): Promise<StartSelfUpdateResult> {
  const downloadUrl = params.downloadUrl.trim();
  const candidateUrls = (
    Array.isArray(params.downloadUrls) && params.downloadUrls.length > 0
      ? params.downloadUrls
      : [downloadUrl]
  )
    .map((u) => u.trim())
    .filter((u) => /^https:\/\//i.test(u));
  const primaryUrl = candidateUrls[0] || downloadUrl;
  const expectedSha256 = params.expectedSha256.trim().toLowerCase();
  const versionTag = params.versionTag.trim();
  const updateKind = params.updateKind === "web_ota" ? "web_ota" : "full_package";

  if (!/^https:\/\//i.test(primaryUrl)) {
    return { started: false, error: "仅允许通过安全 HTTPS 链接下载更新包" };
  }
  if (!isValidSha256Hex(expectedSha256)) {
    return { started: false, error: "缺少有效的 64 位 SHA-256 验签指纹，已中止更新" };
  }

  const platform = detectPlatform();
  if (platform === "tauri") {
    try {
      await tauriInvoke("install_desktop_update", {
        downloadUrl: primaryUrl,
        downloadUrls: candidateUrls,
        expectedSha256,
        expectedBytes:
          typeof params.expectedBytes === "number" && params.expectedBytes > 0
            ? Math.round(params.expectedBytes)
            : undefined,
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
    if (updateKind === "web_ota" && typeof window.CatLinkAndroid.startWebOtaUpdate === "function") {
      try {
        const raw = window.CatLinkAndroid.startWebOtaUpdate(
          JSON.stringify(candidateUrls),
          expectedSha256,
          versionTag
        );
        const parsed = raw ? (JSON.parse(raw) as { started?: boolean; error?: string }) : null;
        if (parsed && typeof parsed.started === "boolean") {
          return { started: parsed.started, error: parsed.error };
        }
        return { started: true };
      } catch (err) {
        return {
          started: false,
          error: err instanceof Error ? err.message : "安卓轻量流量包热更新启动失败",
        };
      }
    }

    if (typeof window.CatLinkAndroid.startSelfUpdateMulti === "function") {
      try {
        const raw = window.CatLinkAndroid.startSelfUpdateMulti(
          JSON.stringify(candidateUrls),
          expectedSha256,
          versionTag
        );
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

    if (typeof window.CatLinkAndroid.startSelfUpdate !== "function") {
      return {
        started: false,
        error: "当前安卓客户端尚未内置应用内自动更新桥接，请前往 Release 页面下载新版 APK 覆盖安装",
      };
    }
    try {
      const raw = window.CatLinkAndroid.startSelfUpdate(primaryUrl, expectedSha256, versionTag);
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
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; message?: string; error?: string }) : null;
    if (parsed && typeof parsed.ok === "boolean") {
      return { ok: parsed.ok, message: parsed.message || parsed.error };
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

export interface AndroidConnectionState {
  connected: boolean;
  mode?: string;
  label: string;
  reason: string;
  local_bridge_port?: number;
  lan_connected?: boolean;
  cloud_5g_connected?: boolean;
  has_wifi?: boolean;
  has_cellular?: boolean;
  has_pending_crash?: boolean;
  network_type?: string;
  updated_at_ms?: number;
}

export interface AndroidDiagnosticReport {
  device_id?: string;
  platform?: string;
  app_version?: string;
  version?: string;
  version_code?: number;
  sdk?: number;
  model?: string;
  reason?: string;
  connection_state?: AndroidConnectionState;
  has_pending_crash?: boolean;
  crash_trace?: string | null;
  last_crash?: string | null;
  logs?: string;
  generated_at_ms?: number;
}

export function getAndroidConnectionState(): AndroidConnectionState | null {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getConnectionStateJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getConnectionStateJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidConnectionState>;
    return {
      connected: Boolean(parsed.connected),
      mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
      label: typeof parsed.label === "string" ? parsed.label : "",
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      local_bridge_port: typeof parsed.local_bridge_port === "number" ? parsed.local_bridge_port : undefined,
      lan_connected: typeof parsed.lan_connected === "boolean" ? parsed.lan_connected : undefined,
      cloud_5g_connected: typeof parsed.cloud_5g_connected === "boolean" ? parsed.cloud_5g_connected : undefined,
      has_wifi: typeof parsed.has_wifi === "boolean" ? parsed.has_wifi : undefined,
      has_cellular: typeof parsed.has_cellular === "boolean" ? parsed.has_cellular : undefined,
      has_pending_crash: typeof parsed.has_pending_crash === "boolean" ? parsed.has_pending_crash : undefined,
      network_type:
        typeof parsed.network_type === "string"
          ? parsed.network_type
          : parsed.has_wifi
            ? "wifi"
            : parsed.has_cellular
              ? "cellular"
              : undefined,
      updated_at_ms: typeof parsed.updated_at_ms === "number" ? parsed.updated_at_ms : undefined,
    };
  } catch {
    return null;
  }
}

export function forceReconnectAndroidNative(reason = "manual"): boolean {
  if (detectPlatform() !== "android" || !window.CatLinkAndroid) return false;
  try {
    if (typeof window.CatLinkAndroid.forceReconnect === "function") {
      window.CatLinkAndroid.forceReconnect(reason);
      return true;
    }
    if (lastSavedAndroidConnJson) {
      window.CatLinkAndroid.saveConnectionConfig(lastSavedAndroidConnJson);
      return true;
    }
  } catch {
    // ignore native error
  }
  return false;
}

export function getAndroidDiagnosticReport(reason = "manual"): AndroidDiagnosticReport | null {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getDiagnosticReportJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getDiagnosticReportJson(reason);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AndroidDiagnosticReport;
    const connState = getAndroidConnectionState();
    return {
      ...parsed,
      version: parsed.app_version || parsed.version,
      last_crash: parsed.crash_trace || parsed.last_crash || null,
      connection_state: parsed.connection_state || connState || undefined,
    };
  } catch {
    return null;
  }
}

export function markAndroidCrashReportUploaded(): void {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.markCrashReportUploaded !== "function") {
    return;
  }
  try {
    window.CatLinkAndroid.markCrashReportUploaded();
  } catch {
    // ignore
  }
}

export function getAndroidBackgroundKeepAlive(): boolean {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getBackgroundKeepAlive !== "function") {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.getBackgroundKeepAlive());
  } catch {
    return false;
  }
}

export function setAndroidBackgroundKeepAlive(enabled: boolean): boolean {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.setBackgroundKeepAlive !== "function") {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.setBackgroundKeepAlive(enabled));
  } catch {
    return false;
  }
}

export async function saveStoredState(
  state: StoredAppState,
  options?: { forceReconnect?: boolean }
): Promise<void> {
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
      if (options?.forceReconnect || nextConnJson !== lastSavedAndroidConnJson) {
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

export async function readNativeClipboardText(): Promise<string> {
  if (detectPlatform() === "android" && typeof window.CatLinkAndroid?.readClipboardText === "function") {
    try {
      const nativeText = window.CatLinkAndroid.readClipboardText();
      if (typeof nativeText === "string" && nativeText.trim().length > 0) {
        return nativeText;
      }
    } catch {
      // fall through to Web Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return "";
    }
  }
  return "";
}

export function syncAndroidNotificationSound(style: string): void {
  if (detectPlatform() === "android" && typeof window.CatLinkAndroid?.setNotificationSoundStyle === "function") {
    try {
      const mapped = style === "custom" ? "classic" : style;
      window.CatLinkAndroid.setNotificationSoundStyle(mapped);
    } catch {
      // ignore
    }
  }
}

export function openAndroidNotificationSettings(): void {
  if (detectPlatform() === "android" && typeof window.CatLinkAndroid?.openNotificationChannelSettings === "function") {
    try {
      window.CatLinkAndroid.openNotificationChannelSettings();
    } catch {
      // ignore
    }
  }
}

export function launchAndroidRemoteSession(spec: Record<string, unknown>): {
  ok: boolean;
  error?: string;
} {
  if (detectPlatform() !== "android") {
    return {
      ok: false,
      error: "电脑端互控将在 M1 手机控开发机稳态后顺推接入，请先在红魔手机 CatLink 内进入高刷桌面",
    };
  }
  if (typeof window.CatLinkAndroid?.launchRemoteSession !== "function") {
    return {
      ok: false,
      error: "当前安卓壳版本尚未包含原生远控硬解模块，请升级至 CatLink v0.4.0+ 永久签名包",
    };
  }
  try {
    const raw = window.CatLinkAndroid.launchRemoteSession(JSON.stringify(spec));
    if (!raw) return { ok: true };
    const parsed = JSON.parse(raw) as { ok?: boolean; error?: string };
    return { ok: parsed.ok !== false, error: parsed.error };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "启动安卓原生远控会话失败",
    };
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

export function playSoftNotificationChime(
  preset?: NotificationSoundPreset,
  customDataUrl?: string | null,
  options?: { bypassThrottle?: boolean }
): void {
  playNotificationSound(preset || "classic", customDataUrl || undefined, options);
}
