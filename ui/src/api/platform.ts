import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type ConnectionProfile,
  type ResolvedTheme,
  type StoredAppState,
  type ThemeMode,
  type UiPersonalization,
} from "./types";
import type {
  AndroidRemoteLaunchSpec,
  DesktopRemoteEvent,
  DesktopRemoteLaunchSpec,
  DesktopRemoteRuntimeStatus,
  NativeRemoteGesturePrefs,
} from "./remoteTypes";
import {
  buildNativeRemoteGesturePrefsPayload,
  parseNativeRemoteGesturePrefs,
} from "../utils/remotePrefs";
import { parseFileFetchErrorHint } from "../utils/multiMachineSync";

export type {
  AndroidRemoteLaunchSpec,
  DesktopRemoteEvent,
  DesktopRemoteLaunchSpec,
  DesktopRemoteRuntimeStatus,
  NativeRemoteGesturePrefs,
};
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
import {
  extractAuthTokenFromUrl,
  inferMimeTypeFromName,
  normalizeAttachmentProgress,
  stripAuthTokenFromUrl,
  type AttachmentProgressEvent,
} from "../utils/fileAttachment";
import {
  sanitizeSolarLocationSnapshot,
  type RawIpGeoPayload,
} from "../utils/solarTheme";
import {
  dispatchAndroidLocalUploadCancel,
  parseAndroidSharedInboxIds,
} from "../utils/chunkedUpload";
import { readResponseBlobBounded } from "../utils/offlinePrefetchPlan";

export { dispatchAndroidLocalUploadCancel, parseAndroidSharedInboxIds };
export type { RawIpGeoPayload };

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
  getNotificationAudioStatusJson?(): string;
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
  getNativeRemoteGesturePrefs?(): string;
  saveNativeRemoteGesturePrefs?(json: string): boolean | string;
  openInlineHtmlWidget?(htmlText: string, title: string, fileName: string, allowExternalHttps: boolean): string;
  openAttachmentInApp?(rawUrl: string, fileName: string, mimeHint: string, expectedBytes: number): string;
  openAttachmentExternal?(rawUrl: string, fileName: string, mimeHint: string): string;
  saveAttachmentToDownloads?(rawUrl: string, fileName: string, mimeHint: string): string;
  shareAttachment?(rawUrl: string, fileName: string, mimeHint: string): string;
  getAttachmentCacheStatusJson?(itemsJson: string): string;
  prefetchAttachmentsJson?(itemsJson: string): boolean;
  getAttachmentCacheStatsJson?(): string;
  clearAttachmentCache?(): boolean;
  requestIpGeoLocation?(requestId: string): boolean;
  getWirelessAdbStateJson?(): string;
  refreshWirelessAdbDiscovery?(): boolean;
  approveWirelessAdb?(sessionId: string, connectPort: number, pairPort: number): string;
  approveWirelessAdbWithCode?(sessionId: string, connectPort: number, pairPort: number, pairCode: string): string;
  startWirelessAdbPairAssist?(sessionId: string): string;
  upgradeWirelessAdbToPair?(sessionId: string): string;
  denyWirelessAdb?(sessionId: string): string;
  revokeWirelessAdb?(sessionId: string): string;
  openWirelessDebuggingSettings?(): boolean;
  startPhoneDiagnosticProbeAsync?(requestId: string): boolean;
  runPhoneDiagnosticProbeJson?(): string;
  getPendingShareJson?(): string;
  consumePendingShare?(batchId: string): boolean;
  hasNativeVoiceRecorder?(): boolean;
  startNativeVoiceRecording?(): string;
  stopNativeVoiceRecording?(): string;
  cancelNativeVoiceRecording?(): boolean;
  getLocalBridgeSecret?(): string;
  getOnlineMachinesJson?(): string;
  adoptIncomingShareToOutboxVault?(batchId: string, keptFileIdsJson: string): string;
  deleteOutboxVaultFile?(vaultId: string): boolean;
  reconcileOutboxVault?(activeVaultIdsJson: string): number;
  getOutboxVaultStatsJson?(): string;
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

export interface DesktopAutostartStatus {
  supported: boolean;
  enabled: boolean;
  start_minimized: boolean;
  current_exe: string;
  registered_command?: string | null;
  path_matches_current: boolean;
  launched_from_autostart: boolean;
  error?: string | null;
}

const STORAGE_KEY_CONN = "catlink.connection.v1";
const STORAGE_KEY_UI = "catlink.personalization.v1";

export function detectPlatform(): RuntimePlatform {
  if (typeof window === "undefined") return "web";
  if (window.CatLinkAndroid) return "android";
  if (window.__TAURI_INTERNALS__) return "tauri";
  return "web";
}

export function hydrateConnection(raw: Partial<ConnectionProfile> | null | undefined): ConnectionProfile {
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
    protocol_version:
      typeof raw.protocol_version === "number" && Number.isFinite(raw.protocol_version)
        ? raw.protocol_version
        : undefined,
    domain_id: typeof raw.domain_id === "string" && raw.domain_id.trim() ? raw.domain_id.trim() : undefined,
    tenant_uid: typeof raw.tenant_uid === "string" && raw.tenant_uid.trim() ? raw.tenant_uid.trim() : undefined,
    bridge_peer_id:
      typeof raw.bridge_peer_id === "string" && raw.bridge_peer_id.trim() ? raw.bridge_peer_id.trim() : undefined,
    manifest_epoch:
      typeof raw.manifest_epoch === "number" && Number.isFinite(raw.manifest_epoch) && raw.manifest_epoch > 0
        ? Math.floor(raw.manifest_epoch)
        : undefined,
    manifest_signature_hmac:
      typeof raw.manifest_signature_hmac === "string" && raw.manifest_signature_hmac.trim()
        ? raw.manifest_signature_hmac.trim().toLowerCase()
        : undefined,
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
    theme_auto_solar:
      typeof raw.theme_auto_solar === "boolean"
        ? raw.theme_auto_solar
        : DEFAULT_PERSONALIZATION.theme_auto_solar,
    solar_location: sanitizeSolarLocationSnapshot(raw.solar_location),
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
    list_view_mode:
      raw.list_view_mode === "folder_recent" || raw.list_view_mode === "folder_fixed"
        ? raw.list_view_mode
        : "timeline",
    collapsed_folders: Array.isArray(raw.collapsed_folders)
      ? raw.collapsed_folders.filter((v): v is string => typeof v === "string")
      : [],
    folder_order: Array.isArray(raw.folder_order)
      ? raw.folder_order.filter((v): v is string => typeof v === "string")
      : [],
    folder_item_order:
      raw.folder_item_order && typeof raw.folder_item_order === "object" && !Array.isArray(raw.folder_item_order)
        ? Object.fromEntries(
            Object.entries(raw.folder_item_order).filter(
              ([, list]) => Array.isArray(list)
            ).map(([k, list]) => [
              k,
              (list as unknown[]).filter((id): id is string => typeof id === "string"),
            ])
          )
        : {},
    folder_split_by_host:
      typeof raw.folder_split_by_host === "boolean" ? raw.folder_split_by_host : true,
    custom_entity_folders:
      raw.custom_entity_folders &&
      typeof raw.custom_entity_folders === "object" &&
      !Array.isArray(raw.custom_entity_folders)
        ? Object.fromEntries(
            Object.entries(raw.custom_entity_folders)
              .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
              .map(([k, v]) => [k, (v as string).trim().slice(0, 80)])
          )
        : {},
    archived_entities: Array.isArray(raw.archived_entities)
      ? raw.archived_entities.filter((v): v is string => typeof v === "string")
      : [],
    unarchived_entities: Array.isArray(raw.unarchived_entities)
      ? raw.unarchived_entities.filter((v): v is string => typeof v === "string")
      : [],
    custom_slash_commands: Array.isArray(raw.custom_slash_commands)
      ? raw.custom_slash_commands.filter(
          (item): item is { command: string; description: string } =>
            Boolean(item && typeof item === "object" && typeof item.command === "string")
        )
      : [],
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

export async function getDesktopAutostartStatus(): Promise<DesktopAutostartStatus> {
  if (detectPlatform() === "tauri") {
    try {
      return await tauriInvoke<DesktopAutostartStatus>("get_desktop_autostart_status");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "读取开机自启状态失败");
      return {
        supported: true,
        enabled: false,
        start_minimized: true,
        current_exe: "",
        path_matches_current: true,
        launched_from_autostart: false,
        error: msg,
      };
    }
  }
  return {
    supported: false,
    enabled: false,
    start_minimized: true,
    current_exe: "",
    path_matches_current: true,
    launched_from_autostart: false,
  };
}

export async function setDesktopAutostart(
  enabled: boolean,
  startMinimized = true
): Promise<DesktopAutostartStatus> {
  if (detectPlatform() !== "tauri") {
    throw new Error("仅桌面客户端支持配置开机自启动");
  }
  return tauriInvoke<DesktopAutostartStatus>("set_desktop_autostart", {
    enabled,
    startMinimized,
  });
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

/**
 * Re-reads the authoritative native Android `RelayConfigStore` snapshot after a native-driven
 * cloud topology hot-drift update (`connection_config_updated`), syncing `lastSavedAndroidConnJson`
 * so subsequent UI preference saves never overwrite newer cloud_rpc endpoints with stale state.
 */
export function reloadAndroidConnectionConfig(): ConnectionProfile | null {
  if (detectPlatform() !== "android" || !window.CatLinkAndroid) {
    return null;
  }
  try {
    const connRaw = window.CatLinkAndroid.getConnectionConfig();
    if (!connRaw) return null;
    const hydrated = hydrateConnection(JSON.parse(connRaw));
    lastSavedAndroidConnJson = JSON.stringify(hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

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
    let loadedNativeUi = false;
    try {
      const uiRaw = window.CatLinkAndroid.loadUiPrefs();
      if (uiRaw) {
        personalization = hydratePersonalization(JSON.parse(uiRaw));
        loadedNativeUi = true;
      }
    } catch {
      // ignore malformed
    }
    try {
      if (loadedNativeUi) {
        // Reclaim legacy 5 MiB WebView localStorage quota on cold start once native file is confirmed valid
        window.localStorage.removeItem(STORAGE_KEY_UI);
      } else {
        const fallbackUiRaw = window.localStorage.getItem(STORAGE_KEY_UI);
        if (fallbackUiRaw) {
          personalization = hydratePersonalization(JSON.parse(fallbackUiRaw));
        }
      }
    } catch {
      // ignore storage errors
    }
    return { connection, personalization };
  }

  if (platform === "tauri") {
    try {
      const raw = await tauriInvoke<string | null>("load_user_config");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredAppState>;
        if (parsed.connection) connection = hydrateConnection(parsed.connection);
        if (parsed.personalization) {
          personalization = hydratePersonalization(parsed.personalization);
          try {
            window.localStorage.removeItem(STORAGE_KEY_UI);
          } catch {
            // ignore
          }
        }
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
  reconnecting?: boolean;
  last_net_transition_ms?: number;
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
      reconnecting: typeof parsed.reconnecting === "boolean" ? parsed.reconnecting : undefined,
      last_net_transition_ms:
        typeof parsed.last_net_transition_ms === "number" && Number.isFinite(parsed.last_net_transition_ms)
          ? parsed.last_net_transition_ms
          : undefined,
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

  if (platform === "android" && window.CatLinkAndroid) {
    let savedNativeUi = false;
    try {
      const nextConnJson = JSON.stringify(state.connection);
      if (options?.forceReconnect || nextConnJson !== lastSavedAndroidConnJson) {
        window.CatLinkAndroid.saveConnectionConfig(nextConnJson);
        lastSavedAndroidConnJson = nextConnJson;
      }
      window.CatLinkAndroid.saveUiPrefs(JSON.stringify(state.personalization));
      savedNativeUi = true;
    } catch {
      // ignore
    }
    // Keep shared 5 MiB WebView localStorage free for drafts, offline history, adopted entities, and outbox
    try {
      window.localStorage.setItem(STORAGE_KEY_CONN, JSON.stringify(state.connection));
      if (savedNativeUi) {
        window.localStorage.removeItem(STORAGE_KEY_UI);
      } else {
        window.localStorage.setItem(STORAGE_KEY_UI, JSON.stringify(state.personalization));
      }
    } catch {
      // ignore
    }
    return;
  }

  if (platform === "tauri") {
    let savedNative = false;
    try {
      await tauriInvoke("save_user_config", { configJson: JSON.stringify(state) });
      savedNative = true;
    } catch {
      // ignore
    }
    try {
      window.localStorage.setItem(STORAGE_KEY_CONN, JSON.stringify(state.connection));
      if (savedNative) {
        // Never duplicate multi-MB wallpapers/avatars/stickers into 5 MiB WebView localStorage
        window.localStorage.removeItem(STORAGE_KEY_UI);
      } else {
        window.localStorage.setItem(STORAGE_KEY_UI, JSON.stringify(state.personalization));
      }
    } catch {
      // ignore quota error
    }
    return;
  }

  // Pure Web browser mode: persist to localStorage with wallpaper-stripped fallback on QuotaExceededError
  try {
    window.localStorage.setItem(STORAGE_KEY_CONN, JSON.stringify(state.connection));
    window.localStorage.setItem(STORAGE_KEY_UI, JSON.stringify(state.personalization));
  } catch {
    try {
      const slimPersonalization = {
        ...state.personalization,
        custom_wallpaper_data_url: null,
        list_wallpaper_data_url: null,
        page_wallpapers: {},
        entity_wallpapers: {},
        custom_sound_data_url: null,
      };
      window.localStorage.setItem(STORAGE_KEY_UI, JSON.stringify(slimPersonalization));
    } catch {
      // ignore quota error when browser storage is completely full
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

export interface AndroidNotificationAudioStatus {
  ringer_mode: "normal" | "vibrate" | "silent" | "unknown";
  notif_volume: number;
  notif_max_volume: number;
  notif_muted: boolean;
  dnd_silenced: boolean;
  silenced: boolean;
  notifications_enabled: boolean;
  active_channel_id?: string;
  active_channel_importance?: number;
}

export function getAndroidNotificationAudioStatus(): AndroidNotificationAudioStatus | null {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.getNotificationAudioStatusJson !== "function"
  ) {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getNotificationAudioStatusJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidNotificationAudioStatus>;
    const ringer =
      parsed.ringer_mode === "normal" ||
      parsed.ringer_mode === "vibrate" ||
      parsed.ringer_mode === "silent"
        ? parsed.ringer_mode
        : "unknown";
    const notifVol = typeof parsed.notif_volume === "number" ? parsed.notif_volume : -1;
    const notifMuted = Boolean(parsed.notif_muted);
    const dndSilenced = Boolean(parsed.dnd_silenced);
    const silenced =
      typeof parsed.silenced === "boolean"
        ? parsed.silenced
        : ringer === "silent" || ringer === "vibrate" || notifMuted || dndSilenced || notifVol === 0;
    return {
      ringer_mode: ringer,
      notif_volume: notifVol,
      notif_max_volume: typeof parsed.notif_max_volume === "number" ? parsed.notif_max_volume : -1,
      notif_muted: notifMuted,
      dnd_silenced: dndSilenced,
      silenced,
      notifications_enabled: parsed.notifications_enabled !== false,
      active_channel_id: typeof parsed.active_channel_id === "string" ? parsed.active_channel_id : undefined,
      active_channel_importance:
        typeof parsed.active_channel_importance === "number" ? parsed.active_channel_importance : undefined,
    };
  } catch {
    return null;
  }
}

export function isAndroidSystemNotificationSilenced(): boolean {
  const st = getAndroidNotificationAudioStatus();
  return Boolean(st?.silenced);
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

export function parseNativeRemoteGesturePrefsPayload(
  raw: unknown
): NativeRemoteGesturePrefs | null {
  return parseNativeRemoteGesturePrefs(raw);
}

export function readNativeRemoteGesturePrefs(): NativeRemoteGesturePrefs | null {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.getNativeRemoteGesturePrefs !== "function"
  ) {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getNativeRemoteGesturePrefs();
    return parseNativeRemoteGesturePrefsPayload(raw);
  } catch {
    return null;
  }
}

export function writeNativeRemoteGesturePrefs(
  prefs: NativeRemoteGesturePrefs
): boolean {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.saveNativeRemoteGesturePrefs !== "function"
  ) {
    return false;
  }
  const payload = buildNativeRemoteGesturePrefsPayload(prefs);
  if (!payload) {
    return false;
  }

  try {
    const res = window.CatLinkAndroid.saveNativeRemoteGesturePrefs(JSON.stringify(payload));
    if (typeof res === "boolean") return res;
    if (typeof res === "string") {
      const trimmed = res.trim().toLowerCase();
      if (trimmed === "true") return true;
      if (trimmed === "false") return false;
      try {
        const parsed = JSON.parse(res) as { ok?: boolean };
        return parsed?.ok !== false;
      } catch {
        return true;
      }
    }
    return Boolean(res);
  } catch {
    return false;
  }
}

export async function getDesktopRemoteRuntimeStatus(): Promise<DesktopRemoteRuntimeStatus | null> {
  if (detectPlatform() !== "tauri") return null;
  try {
    return await tauriInvoke<DesktopRemoteRuntimeStatus>("desktop_remote_get_status");
  } catch {
    return null;
  }
}

export async function ensureDesktopRemoteRuntime(
  mirrorPrefix?: string
): Promise<DesktopRemoteRuntimeStatus> {
  return tauriInvoke<DesktopRemoteRuntimeStatus>("desktop_remote_ensure_runtime", {
    mirrorPrefix: mirrorPrefix?.trim() || null,
  });
}

export async function launchDesktopRemoteSession(
  spec: DesktopRemoteLaunchSpec
): Promise<DesktopRemoteRuntimeStatus> {
  return tauriInvoke<DesktopRemoteRuntimeStatus>("desktop_remote_launch", { spec });
}

export async function stopDesktopRemoteSession(): Promise<boolean> {
  if (detectPlatform() !== "tauri") return false;
  try {
    return await tauriInvoke<boolean>("desktop_remote_stop");
  } catch {
    return false;
  }
}

export async function subscribeDesktopRemoteEvents(
  handler: (event: DesktopRemoteEvent) => void
): Promise<() => void> {
  if (detectPlatform() !== "tauri") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<DesktopRemoteEvent>("desktop-remote-event", (ev) => {
      if (ev.payload && typeof ev.payload === "object") {
        handler(ev.payload);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export async function subscribeDesktopRemoteToolbarDisconnect(
  handler: (payload: { device_id: string; device_name?: string; session_id?: string }) => void
): Promise<() => void> {
  if (detectPlatform() !== "tauri") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<{
      device_id?: string;
      device_name?: string;
      session_id?: string;
    }>("desktop-remote-toolbar-disconnect", (ev) => {
      const raw = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
      handler({
        device_id: typeof raw.device_id === "string" ? raw.device_id : "",
        device_name: typeof raw.device_name === "string" ? raw.device_name : undefined,
        session_id: typeof raw.session_id === "string" ? raw.session_id : undefined,
      });
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export async function syncDesktopRemoteToolbarTheme(
  themeMode: "light" | "warm-dark" | "midnight-blue"
): Promise<void> {
  if (detectPlatform() !== "tauri") return;
  try {
    await tauriInvoke("desktop_remote_sync_theme", { themeMode });
  } catch {
    // gracefully ignore on older desktop shells
  }
}

export async function notifyDesktopRemoteClipboard(deviceId?: string): Promise<void> {
  if (detectPlatform() !== "tauri") return;
  try {
    await tauriInvoke("desktop_remote_notify_clipboard", {
      deviceId: deviceId?.trim() || null,
    });
  } catch {
    // gracefully ignore on older desktop shells
  }
}

export async function syncDesktopRemotePrivacy(params: {
  deviceId?: string;
  privacyActive: boolean;
  privacyMode: string;
  privacyWarning?: string | null;
}): Promise<void> {
  if (detectPlatform() !== "tauri") return;
  try {
    await tauriInvoke("desktop_remote_sync_privacy", {
      deviceId: params.deviceId?.trim() || null,
      privacyActive: params.privacyActive,
      privacyMode: params.privacyMode,
      privacyWarning: params.privacyWarning ?? null,
    });
  } catch {
    // gracefully ignore on older desktop shells
  }
}

export async function subscribeDesktopRemotePrivacyChanged(
  handler: (payload: {
    device_id: string;
    privacy_active: boolean;
    privacy_mode: string;
    privacy_warning?: string | null;
  }) => void
): Promise<() => void> {
  if (detectPlatform() !== "tauri") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<{
      device_id?: string;
      privacy_active?: boolean;
      privacy_mode?: string;
      privacy_warning?: string | null;
    }>("desktop-remote-privacy-changed", (ev) => {
      const raw = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
      handler({
        device_id: typeof raw.device_id === "string" ? raw.device_id : "",
        privacy_active: Boolean(raw.privacy_active),
        privacy_mode: typeof raw.privacy_mode === "string" ? raw.privacy_mode : "none",
        privacy_warning: typeof raw.privacy_warning === "string" ? raw.privacy_warning : null,
      });
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export function launchAndroidRemoteSession(
  spec: AndroidRemoteLaunchSpec | Record<string, unknown>
): {
  ok: boolean;
  error?: string;
} {
  if (detectPlatform() !== "android") {
    return {
      ok: false,
      error: "当前浏览器预览模式不支持直接启动原生远控，请在电脑版或手机版 CatLink 内一键进入高刷远控桌面",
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

export interface AttachmentActionResult {
  ok: boolean;
  started?: boolean;
  fallbackToWebModal?: boolean;
  localPath?: string;
  bytes?: number;
  message?: string;
  error?: string;
}

interface TauriAttachmentResult {
  ok: boolean;
  local_path: string;
  bytes: number;
}

function triggerAnchorDownload(href: string, fileName: string): void {
  if (typeof document === "undefined") return;
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName || "download";
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function fetchAndTriggerBlobDownload(
  rawUrl: string,
  fileName: string
): Promise<{ ok: true } | { ok: false; fatalError?: string }> {
  if (typeof document === "undefined" || typeof fetch !== "function") return { ok: false };
  try {
    const resp = await fetch(rawUrl);
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      if (
        resp.status === 503 ||
        resp.status === 410 ||
        resp.status === 409 ||
        resp.status === 404 ||
        resp.status === 403 ||
        resp.status === 401
      ) {
        return { ok: false, fatalError: parseFileFetchErrorHint(resp.status, errBody) };
      }
      return { ok: false };
    }
    const blob = await resp.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fileName || "download";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function parseAndroidActionJson(
  raw: string | null | undefined,
  defaultSuccessMsg?: string
): AttachmentActionResult {
  if (!raw) {
    return { ok: true, started: true, message: defaultSuccessMsg };
  }
  try {
    const parsed = JSON.parse(raw) as {
      ok?: boolean;
      started?: boolean;
      message?: string;
      error?: string;
      local_path?: string;
      bytes?: number;
    };
    const ok = parsed.ok !== false;
    return {
      ok,
      started: parsed.started ?? ok,
      localPath: typeof parsed.local_path === "string" ? parsed.local_path : undefined,
      bytes: typeof parsed.bytes === "number" ? parsed.bytes : undefined,
      message: parsed.message || (ok ? defaultSuccessMsg : undefined),
      error: !ok ? parsed.error || parsed.message || "操作未能完成" : undefined,
    };
  } catch {
    return { ok: true, started: true, message: defaultSuccessMsg };
  }
}

export function supportsNativeAndroidAttachmentViewer(): boolean {
  return (
    detectPlatform() === "android" &&
    typeof window.CatLinkAndroid?.openAttachmentInApp === "function"
  );
}

export function supportsNativeAndroidAttachmentShare(): boolean {
  return (
    detectPlatform() === "android" &&
    typeof window.CatLinkAndroid?.shareAttachment === "function"
  );
}

export async function openAttachmentInApp(params: {
  url: string;
  fileName: string;
  mimeHint?: string;
  expectedBytes?: number;
}): Promise<AttachmentActionResult> {
  const rawUrl = String(params.url || "").trim();
  const fileName = String(params.fileName || "未命名文件").trim() || "未命名文件";
  if (!rawUrl) {
    return { ok: false, error: "附件链接为空，请先确认网关连接状态" };
  }
  const resolvedMime = inferMimeTypeFromName(fileName, params.mimeHint);
  const expectedBytes =
    typeof params.expectedBytes === "number" && Number.isFinite(params.expectedBytes) && params.expectedBytes > 0
      ? Math.round(params.expectedBytes)
      : 0;

  const platform = detectPlatform();
  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.openAttachmentInApp === "function") {
      try {
        const raw = window.CatLinkAndroid.openAttachmentInApp(
          rawUrl,
          fileName,
          resolvedMime,
          expectedBytes
        );
        const parsed = parseAndroidActionJson(raw);
        if (!parsed.ok) {
          return { ...parsed, fallbackToWebModal: true };
        }
        return parsed;
      } catch (err) {
        return {
          ok: false,
          fallbackToWebModal: true,
          error: err instanceof Error ? err.message : "调用原生文件预览失败，已切换内置预览",
        };
      }
    }
    // Older Android native wrapper gracefully falls back to the built-in Web modal
    return { ok: true, fallbackToWebModal: true };
  }

  return { ok: true, fallbackToWebModal: true };
}

export async function openAttachmentWithExternalApp(params: {
  url: string;
  fileName: string;
  mimeHint?: string;
}): Promise<AttachmentActionResult> {
  const rawUrl = String(params.url || "").trim();
  const fileName = String(params.fileName || "未命名文件").trim() || "未命名文件";
  if (!rawUrl) {
    return { ok: false, error: "附件链接为空，无法打开" };
  }
  const resolvedMime = inferMimeTypeFromName(fileName, params.mimeHint);
  const platform = detectPlatform();

  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.openAttachmentExternal === "function") {
      try {
        const raw = window.CatLinkAndroid.openAttachmentExternal(rawUrl, fileName, resolvedMime);
        return parseAndroidActionJson(raw, "正在调用其他应用打开...");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "调用外部应用失败",
        };
      }
    }
    triggerAnchorDownload(rawUrl, fileName);
    return {
      ok: true,
      started: true,
      message: "当前客户端版本暂不支持直接选择外部应用，已改为安全下载",
    };
  }

  if (platform === "tauri") {
    const cleanUrl = stripAuthTokenFromUrl(rawUrl);
    const authToken = extractAuthTokenFromUrl(rawUrl);
    try {
      const res = await tauriInvoke<TauriAttachmentResult>("open_attachment_with_system", {
        url: cleanUrl,
        fileName,
        authToken,
      });
      return {
        ok: Boolean(res?.ok),
        localPath: res?.local_path,
        bytes: res?.bytes,
        message: res?.ok ? "已使用系统默认程序打开" : "系统默认程序打开失败",
        error: res?.ok ? undefined : "系统未能打开该文件",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "打开文件失败");
      if (/not found|unknown command/i.test(msg)) {
        const downloaded = await fetchAndTriggerBlobDownload(rawUrl, fileName);
        if (!downloaded.ok) {
          if (downloaded.fatalError) {
            return { ok: false, error: downloaded.fatalError };
          }
          triggerAnchorDownload(rawUrl, fileName);
        }
        return {
          ok: true,
          message: "当前桌面壳尚未启用系统直开，已触发文件下载",
        };
      }
      return { ok: false, error: msg };
    }
  }

  // Web fallback: safely fetch to isolated blob URL for browser-renderable formats or download
  try {
    const isBrowserViewable =
      resolvedMime === "text/html" ||
      resolvedMime === "application/pdf" ||
      resolvedMime === "text/plain" ||
      resolvedMime === "text/markdown";
    if (isBrowserViewable && typeof fetch === "function") {
      const resp = await fetch(rawUrl);
      if (resp.ok) {
        const rawBlob = await resp.blob();
        const typedBlob = new Blob([rawBlob], { type: resolvedMime });
        const blobUrl = URL.createObjectURL(typedBlob);
        const win = window.open(blobUrl, "_blank", "noopener,noreferrer");
        if (win) {
          window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
          return { ok: true, message: "已在新标签页中打开" };
        }
        URL.revokeObjectURL(blobUrl);
      }
    }
  } catch {
    // Fall through to safe download
  }

  const saved = await fetchAndTriggerBlobDownload(rawUrl, fileName);
  if (!saved.ok) {
    if (saved.fatalError) {
      return { ok: false, error: saved.fatalError };
    }
    triggerAnchorDownload(rawUrl, fileName);
  }
  return { ok: true, message: "已开始下载文件" };
}

export async function saveAttachmentToDevice(params: {
  url: string;
  fileName: string;
  mimeHint?: string;
  revealInFolder?: boolean;
}): Promise<AttachmentActionResult> {
  const rawUrl = String(params.url || "").trim();
  const fileName = String(params.fileName || "未命名文件").trim() || "未命名文件";
  if (!rawUrl) {
    return { ok: false, error: "附件链接为空，无法保存" };
  }
  const resolvedMime = inferMimeTypeFromName(fileName, params.mimeHint);
  const platform = detectPlatform();

  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.saveAttachmentToDownloads === "function") {
      try {
        const raw = window.CatLinkAndroid.saveAttachmentToDownloads(rawUrl, fileName, resolvedMime);
        return parseAndroidActionJson(raw, "正在保存到 Downloads/CatLink...");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "保存附件失败",
        };
      }
    }
    triggerAnchorDownload(rawUrl, fileName);
    return { ok: true, started: true, message: "已开始下载到手机" };
  }

  if (platform === "tauri") {
    const cleanUrl = stripAuthTokenFromUrl(rawUrl);
    const authToken = extractAuthTokenFromUrl(rawUrl);
    try {
      const res = await tauriInvoke<TauriAttachmentResult>("save_attachment_to_downloads", {
        url: cleanUrl,
        fileName,
        authToken,
        revealInFolder: Boolean(params.revealInFolder),
      });
      return {
        ok: Boolean(res?.ok),
        localPath: res?.local_path,
        bytes: res?.bytes,
        message: res?.ok
          ? params.revealInFolder
            ? "已保存并定位到下载目录"
            : "已保存到下载目录 Downloads/CatLink"
          : "保存文件失败",
        error: res?.ok ? undefined : "保存文件失败",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "保存文件失败");
      if (/not found|unknown command/i.test(msg)) {
        const downloaded = await fetchAndTriggerBlobDownload(rawUrl, fileName);
        if (!downloaded.ok) {
          if (downloaded.fatalError) return { ok: false, error: downloaded.fatalError };
          triggerAnchorDownload(rawUrl, fileName);
        }
        return { ok: true, message: "已触发浏览器下载保存" };
      }
      return { ok: false, error: msg };
    }
  }

  const downloaded = await fetchAndTriggerBlobDownload(rawUrl, fileName);
  if (!downloaded.ok) {
    if (downloaded.fatalError) {
      return { ok: false, error: downloaded.fatalError };
    }
    triggerAnchorDownload(rawUrl, fileName);
  }
  return { ok: true, message: `已开始下载 ${fileName}` };
}

export async function shareAttachmentToApps(params: {
  url: string;
  fileName: string;
  mimeHint?: string;
}): Promise<AttachmentActionResult> {
  const rawUrl = String(params.url || "").trim();
  const fileName = String(params.fileName || "未命名文件").trim() || "未命名文件";
  if (!rawUrl) {
    return { ok: false, error: "附件链接为空，无法分享" };
  }
  const resolvedMime = inferMimeTypeFromName(fileName, params.mimeHint);
  const platform = detectPlatform();

  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.shareAttachment === "function") {
      try {
        const raw = window.CatLinkAndroid.shareAttachment(rawUrl, fileName, resolvedMime);
        return parseAndroidActionJson(raw, "正在准备转发分享...");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "调起系统分享失败",
        };
      }
    }
    return {
      ok: false,
      error: "当前安卓客户端版本暂不支持直接转发，请先保存到手机后再分享",
    };
  }

  if (platform === "tauri") {
    return saveAttachmentToDevice({
      url: rawUrl,
      fileName,
      mimeHint: resolvedMime,
      revealInFolder: true,
    });
  }

  // Web fallback: attempt Web Share API with File if supported, else download
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      const resp = await fetch(rawUrl);
      if (resp.ok) {
        const blob = await resp.blob();
        const fileObj = new File([blob], fileName, { type: resolvedMime });
        if (
          typeof navigator.canShare === "function" &&
          navigator.canShare({ files: [fileObj] })
        ) {
          await navigator.share({ title: fileName, files: [fileObj] });
          return { ok: true, message: "已调起系统分享" };
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return { ok: true };
      }
    }
  }

  return saveAttachmentToDevice({
    url: rawUrl,
    fileName,
    mimeHint: resolvedMime,
  });
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export interface ExportOfflineZipResult {
  ok: boolean;
  cancelled?: boolean;
  method: "android_native" | "tauri_native" | "web_share" | "blob_download" | "unsupported";
  localPath?: string;
  message: string;
  error?: string;
}

/**
 * Exports a locally generated offline ZIP archive across Android (MediaStore dual-save + FileProvider share),
 * Tauri desktop (Downloads/CatLink + reveal in explorer), and Web (Web Share API / Blob download).
 * Never fakes success on Android WebView when native export is unavailable.
 */
export async function exportOfflineZipFile(
  bytes: Uint8Array,
  fileName: string
): Promise<ExportOfflineZipResult> {
  const safeFileName = (fileName || "catlink-feedback.zip").trim() || "catlink-feedback.zip";
  const sizeKb = Math.max(0.1, bytes.byteLength / 1024).toFixed(bytes.byteLength >= 100 * 1024 ? 0 : 1);
  const platform = detectPlatform();

  if (platform === "android" && window.CatLinkAndroid) {
    if (typeof window.CatLinkAndroid.shareAttachment === "function") {
      try {
        const b64 = uint8ArrayToBase64(bytes);
        const dataUri = `data:application/zip;base64,${b64}`;
        const raw = window.CatLinkAndroid.shareAttachment(dataUri, safeFileName, "application/zip");
        const parsed = parseAndroidActionJson(raw, "");
        if (parsed.ok) {
          return {
            ok: true,
            method: "android_native",
            message: `已同步保存到 Downloads/CatLink/${safeFileName}（${sizeKb} KB）并拉起系统分享（可直接发 QQ / 微信）`,
          };
        }
        return {
          ok: false,
          method: "unsupported",
          message: "",
          error:
            parsed.error ||
            "当前安卓客户端外壳版本较旧，请先升级最新版 APK 后一键导出，或改用下方「复制脱敏报告」",
        };
      } catch (err) {
        return {
          ok: false,
          method: "unsupported",
          message: "",
          error:
            err instanceof Error
              ? err.message
              : "调起安卓原生导出失败，可改用下方「复制脱敏报告」",
        };
      }
    }
    return {
      ok: false,
      method: "unsupported",
      message: "",
      error: "当前安卓客户端外壳不支持离线 ZIP 导出，请先升级最新版 APK 或改用「复制脱敏报告」",
    };
  }

  if (platform === "tauri") {
    try {
      const b64 = uint8ArrayToBase64(bytes);
      const res = await tauriInvoke<TauriAttachmentResult>("save_local_feedback_zip", {
        fileName: safeFileName,
        base64Data: b64,
        revealInFolder: true,
      });
      if (res?.ok) {
        return {
          ok: true,
          method: "tauri_native",
          localPath: res.local_path,
          message: `已保存至 Downloads/CatLink/${safeFileName}（${sizeKb} KB）并打开所在文件夹，可直接发给作者或拖入 GitHub Issue`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      if (!/not found|unknown command/i.test(msg)) {
        return {
          ok: false,
          method: "tauri_native",
          message: "",
          error: msg || "桌面端保存离线反馈包失败",
        };
      }
      // Fall through to Blob download on legacy desktop shell without save_local_feedback_zip
    }
  }

  const copyBuf = new Uint8Array(bytes.byteLength);
  copyBuf.set(bytes);
  const zipBlob = new Blob([copyBuf.buffer], { type: "application/zip" });

  if (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof File !== "undefined"
  ) {
    try {
      const shareFile = new File([zipBlob], safeFileName, { type: "application/zip" });
      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [shareFile] })) {
        await navigator.share({
          title: safeFileName,
          text: "CatLink 本地脱敏离线反馈包",
          files: [shareFile],
        });
        return {
          ok: true,
          method: "web_share",
          message: `已调起系统分享 ${safeFileName}（${sizeKb} KB）`,
        };
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return {
          ok: true,
          cancelled: true,
          method: "web_share",
          message: "已取消系统分享，可随时再次点击打包或复制脱敏报告",
        };
      }
    }
  }

  const url = URL.createObjectURL(zipBlob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = safeFileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  return {
    ok: true,
    method: "blob_download",
    message: `已打包下载 ${safeFileName}（${sizeKb} KB），可直接发送给作者（QQ / 微信 / 猫猫连线）或拖入 GitHub Issue`,
  };
}

export function queryAndroidCachedAttachments(
  items: Array<{ key: string; url: string; name: string; bytes?: number }>
): Record<string, boolean> {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.getAttachmentCacheStatusJson !== "function" ||
    !Array.isArray(items) ||
    items.length === 0
  ) {
    return {};
  }
  try {
    const payload = items
      .filter((it) => it && it.key && it.url && it.name)
      .slice(0, 100)
      .map((it) => ({
        key: it.key,
        url: stripAuthTokenFromUrl(it.url),
        name: it.name,
        bytes:
          typeof it.bytes === "number" && Number.isFinite(it.bytes) && it.bytes > 0
            ? Math.round(it.bytes)
            : 0,
      }));
    if (payload.length === 0) return {};
    const raw = window.CatLinkAndroid.getAttachmentCacheStatusJson(JSON.stringify(payload));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

const attachmentProgressListeners = new Set<(ev: AttachmentProgressEvent) => void>();
const attachmentCachedListeners = new Set<(ev: AndroidAttachmentCachedEvent) => void>();

export interface AndroidAttachmentCacheStats {
  bytes: number;
  files: number;
  budgetBytes: number;
}

export interface AndroidAttachmentCachedEvent {
  key: string;
  url: string;
  name: string;
  bytes: number;
  status: "ok" | "permanent_err" | "offline";
}

export function prefetchAndroidAttachments(
  items: Array<{ key: string; url: string; name: string; mime?: string; bytes?: number }>
): boolean {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.prefetchAttachmentsJson !== "function" ||
    !Array.isArray(items) ||
    items.length === 0
  ) {
    return false;
  }
  try {
    const payload = items
      .filter((it) => it && it.url && it.name)
      .slice(0, 12)
      .map((it) => ({
        key: it.key || "",
        url: stripAuthTokenFromUrl(it.url),
        name: it.name,
        mime: it.mime || "",
        bytes: Math.max(0, Math.floor(Number(it.bytes) || 0)),
      }));
    if (payload.length === 0) return false;
    return Boolean(window.CatLinkAndroid.prefetchAttachmentsJson(JSON.stringify(payload)));
  } catch {
    return false;
  }
}

export function getAndroidAttachmentCacheStats(): AndroidAttachmentCacheStats {
  const fallback: AndroidAttachmentCacheStats = {
    bytes: 0,
    files: 0,
    budgetBytes: 320 * 1024 * 1024,
  };
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.getAttachmentCacheStatsJson !== "function"
  ) {
    return fallback;
  }
  try {
    const raw = window.CatLinkAndroid.getAttachmentCacheStatsJson();
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      bytes: Math.max(0, Number(parsed.bytes) || 0),
      files: Math.max(0, Math.floor(Number(parsed.files) || 0)),
      budgetBytes: Math.max(0, Number(parsed.budget_bytes) || fallback.budgetBytes),
    };
  } catch {
    return fallback;
  }
}

export function clearAndroidAttachmentCache(): boolean {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.clearAttachmentCache !== "function"
  ) {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.clearAttachmentCache());
  } catch {
    return false;
  }
}

export function emitAndroidAttachmentCachedFromNative(rawData: unknown): void {
  if (attachmentCachedListeners.size === 0 || !rawData || typeof rawData !== "object") return;
  const obj = rawData as Record<string, unknown>;
  const rawStatus = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "ok";
  const status: "ok" | "permanent_err" | "offline" =
    rawStatus === "permanent_err" ? "permanent_err" : rawStatus === "offline" ? "offline" : "ok";
  const ev: AndroidAttachmentCachedEvent = {
    key: typeof obj.key === "string" ? obj.key.trim() : "",
    url: typeof obj.url === "string" ? obj.url.trim() : "",
    name: typeof obj.name === "string" ? obj.name.trim() : "",
    bytes: Math.max(0, Number(obj.bytes) || 0),
    status,
  };
  if (!ev.key && !ev.url) return;
  for (const listener of attachmentCachedListeners) {
    try {
      listener(ev);
    } catch {
      // isolate subscriber error
    }
  }
}

export function subscribeAndroidAttachmentCached(
  listener: (ev: AndroidAttachmentCachedEvent) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  attachmentCachedListeners.add(listener);
  return () => {
    attachmentCachedListeners.delete(listener);
  };
}

export function emitAndroidAttachmentProgressFromNative(rawData: unknown): void {
  if (attachmentProgressListeners.size === 0) return;
  const normalized = normalizeAttachmentProgress(rawData);
  if (!normalized) return;
  for (const listener of attachmentProgressListeners) {
    try {
      listener(normalized);
    } catch {
      // isolate subscriber error
    }
  }
}

export function subscribeAndroidAttachmentProgress(
  listener: (ev: AttachmentProgressEvent) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  attachmentProgressListeners.add(listener);
  return () => {
    attachmentProgressListeners.delete(listener);
  };
}

interface PendingAndroidIpGeoRequest {
  resolve: (payload: RawIpGeoPayload) => void;
  timer: number;
}

const pendingAndroidIpGeoRequests = new Map<string, PendingAndroidIpGeoRequest>();
let androidIpGeoRequestSeq = 0;
let inFlightIpGeoPromise: Promise<RawIpGeoPayload> | null = null;

function toFiniteCoordinate(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function makeFailedIpGeoPayload(source: string, error: string): RawIpGeoPayload {
  return {
    ok: false,
    latitude: null,
    longitude: null,
    city: "",
    region: "",
    country: "",
    source,
    fetched_at_ms: Date.now(),
    error,
  };
}

function normalizeRawIpGeoPayload(raw: unknown, fallbackSource: string): RawIpGeoPayload {
  if (!raw || typeof raw !== "object") {
    return makeFailedIpGeoPayload(fallbackSource, "定位响应格式无效");
  }
  const obj = raw as Record<string, unknown>;
  const ok = obj.ok !== false && obj.success !== false;
  const latitude = toFiniteCoordinate(obj.latitude ?? obj.lat);
  const longitude = toFiniteCoordinate(obj.longitude ?? obj.lon ?? obj.lng);
  const city = typeof obj.city === "string" ? obj.city.trim() : "";
  const region = typeof obj.region === "string" ? obj.region.trim() : "";
  const country = typeof obj.country === "string" ? obj.country.trim() : "";
  const source =
    typeof obj.source === "string" && obj.source.trim().length > 0
      ? obj.source.trim()
      : fallbackSource;
  const fetchedAtRaw = obj.fetched_at_ms;
  const fetchedAtMs =
    typeof fetchedAtRaw === "number" && Number.isFinite(fetchedAtRaw) && fetchedAtRaw > 0
      ? Math.round(fetchedAtRaw)
      : Date.now();
  const error =
    typeof obj.error === "string" && obj.error.trim().length > 0
      ? obj.error.trim()
      : typeof obj.message === "string" && !ok && obj.message.trim().length > 0
        ? obj.message.trim()
        : null;

  return {
    ok,
    latitude,
    longitude,
    city,
    region,
    country,
    source,
    fetched_at_ms: fetchedAtMs,
    error: ok ? null : error || "获取位置信息失败",
  };
}

export function emitAndroidIpGeoFromNative(rawMsg: unknown): void {
  let msgObj: Record<string, unknown> | null = null;
  if (typeof rawMsg === "string") {
    try {
      const parsed = JSON.parse(rawMsg) as unknown;
      if (parsed && typeof parsed === "object") {
        msgObj = parsed as Record<string, unknown>;
      }
    } catch {
      return;
    }
  } else if (rawMsg && typeof rawMsg === "object") {
    msgObj = rawMsg as Record<string, unknown>;
  }
  if (!msgObj) return;

  const dataCandidate =
    msgObj.data && typeof msgObj.data === "object"
      ? (msgObj.data as Record<string, unknown>)
      : msgObj;
  const reqIdRaw = msgObj.request_id ?? dataCandidate.request_id;
  const requestId = typeof reqIdRaw === "string" ? reqIdRaw.trim() : "";
  const payload = normalizeRawIpGeoPayload(dataCandidate, "android_native");

  if (requestId) {
    const pending = pendingAndroidIpGeoRequests.get(requestId);
    if (!pending) return;
    pendingAndroidIpGeoRequests.delete(requestId);
    window.clearTimeout(pending.timer);
    pending.resolve(payload);
    return;
  }

  if (pendingAndroidIpGeoRequests.size === 1) {
    const first = pendingAndroidIpGeoRequests.entries().next().value;
    if (first) {
      const [onlyId, pending] = first;
      pendingAndroidIpGeoRequests.delete(onlyId);
      window.clearTimeout(pending.timer);
      pending.resolve(payload);
    }
  }
}

function drainPendingAndroidIpGeoEvents(): void {
  if (typeof window === "undefined") return;
  const pending = window.__catlinkPendingEvents;
  if (!Array.isArray(pending) || pending.length === 0) return;

  const remaining: string[] = [];
  for (const item of pending) {
    if (typeof item === "string") {
      try {
        const parsed = JSON.parse(item) as { type?: unknown };
        if (parsed && parsed.type === "ip_geo_result") {
          emitAndroidIpGeoFromNative(parsed);
          continue;
        }
      } catch {
        // leave unparseable entries untouched for client.ts
      }
    }
    remaining.push(item);
  }
  if (remaining.length !== pending.length) {
    window.__catlinkPendingEvents = remaining;
  }
}

const MAX_PENDING_NATIVE_EVENTS = 128;

function preClientNativeEventBridge(rawJson: string): void {
  try {
    const parsed = JSON.parse(rawJson) as { type?: unknown };
    if (parsed && parsed.type === "ip_geo_result") {
      emitAndroidIpGeoFromNative(parsed);
      return;
    }
  } catch {
    // fall through so client.ts can handle or discard once mounted
  }
  if (!Array.isArray(window.__catlinkPendingEvents)) {
    window.__catlinkPendingEvents = [];
  }
  window.__catlinkPendingEvents.push(rawJson);
  if (window.__catlinkPendingEvents.length > MAX_PENDING_NATIVE_EVENTS) {
    window.__catlinkPendingEvents.splice(
      0,
      window.__catlinkPendingEvents.length - MAX_PENDING_NATIVE_EVENTS
    );
  }
}

function ensureAndroidIpGeoEventBridge(): void {
  if (typeof window === "undefined") return;
  drainPendingAndroidIpGeoEvents();
  // Install a lightweight pre-mount forwarder only if client.ts has not mounted __catlinkNativeEvent yet.
  // Never overwrite an already-mounted handler from client.ts.
  if (typeof window.__catlinkNativeEvent !== "function") {
    window.__catlinkNativeEvent = preClientNativeEventBridge;
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await resp.json();
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchBrowserIpGeoLocation(): Promise<RawIpGeoPayload> {
  if (typeof fetch !== "function") {
    return makeFailedIpGeoPayload("web", "当前运行环境不支持联网请求");
  }

  // Primary browser fallback: ipwho.is (5s timeout, strips IP field)
  try {
    const data = await fetchJsonWithTimeout("https://ipwho.is/", 5_000);
    const normalized = normalizeRawIpGeoPayload(data, "ipwho.is");
    if (
      normalized.ok &&
      ((normalized.latitude !== null && normalized.longitude !== null) ||
        normalized.city ||
        normalized.region)
    ) {
      return normalized;
    }
  } catch {
    // fall through to secondary endpoint
  }

  // Secondary browser fallback: geojs.io (5s timeout, strips IP field)
  try {
    const data = await fetchJsonWithTimeout("https://get.geojs.io/v1/ip/geo.json", 5_000);
    const normalized = normalizeRawIpGeoPayload(data, "geojs");
    if (
      normalized.ok &&
      ((normalized.latitude !== null && normalized.longitude !== null) ||
        normalized.city ||
        normalized.region)
    ) {
      return normalized;
    }
  } catch {
    // both browser fallbacks failed
  }

  return makeFailedIpGeoPayload("web", "暂无法获取大致位置，请检查网络连接");
}

function requestAndroidNativeIpGeoLocation(): Promise<RawIpGeoPayload | null> {
  if (
    typeof window === "undefined" ||
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.requestIpGeoLocation !== "function"
  ) {
    return Promise.resolve(null);
  }

  ensureAndroidIpGeoEventBridge();
  const requestId = `ipgeo_${Date.now()}_${++androidIpGeoRequestSeq}`;

  return new Promise<RawIpGeoPayload | null>((resolve) => {
    const timer = window.setTimeout(() => {
      if (pendingAndroidIpGeoRequests.delete(requestId)) {
        resolve(makeFailedIpGeoPayload("android_native", "定位请求超时，请检查网络连接"));
      }
    }, 15_000);

    pendingAndroidIpGeoRequests.set(requestId, {
      resolve: (payload) => resolve(payload),
      timer,
    });

    try {
      const started = window.CatLinkAndroid?.requestIpGeoLocation?.(requestId);
      if (started === false) {
        if (pendingAndroidIpGeoRequests.delete(requestId)) {
          window.clearTimeout(timer);
          resolve(null);
        }
        return;
      }
      drainPendingAndroidIpGeoEvents();
    } catch {
      if (pendingAndroidIpGeoRequests.delete(requestId)) {
        window.clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

async function fetchIpGeoLocationImpl(): Promise<RawIpGeoPayload> {
  const platform = detectPlatform();

  if (platform === "android") {
    const nativeResult = await requestAndroidNativeIpGeoLocation();
    if (nativeResult !== null) {
      return nativeResult;
    }
    return fetchBrowserIpGeoLocation();
  }

  if (platform === "tauri") {
    try {
      const raw = await new Promise<RawIpGeoPayload>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error("定位请求超时，请检查网络连接")),
          15_000
        );
        tauriInvoke<RawIpGeoPayload>("fetch_ip_geo_location")
          .then((res) => {
            window.clearTimeout(timer);
            resolve(res);
          })
          .catch((err) => {
            window.clearTimeout(timer);
            reject(err);
          });
      });
      return normalizeRawIpGeoPayload(raw, "tauri_native");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "桌面端定位请求失败");
      if (/not found|unknown command/i.test(msg)) {
        return fetchBrowserIpGeoLocation();
      }
      return makeFailedIpGeoPayload("tauri_native", msg);
    }
  }

  return fetchBrowserIpGeoLocation();
}

/**
 * Single-flight coarse IP geolocation lookup across Android native, Tauri desktop, and Web.
 * Concurrent callers share the same in-flight promise.
 */
export function fetchIpGeoLocation(): Promise<RawIpGeoPayload> {
  if (inFlightIpGeoPromise) {
    return inFlightIpGeoPromise;
  }
  const task = fetchIpGeoLocationImpl().finally(() => {
    if (inFlightIpGeoPromise === task) {
      inFlightIpGeoPromise = null;
    }
  });
  inFlightIpGeoPromise = task;
  return task;
}

interface BackStackEntry {
  id: number;
  priority: number;
  handler: () => boolean;
  isActive?: () => boolean;
}

let backHandlerSeq = 0;
const backHandlerStack: BackStackEntry[] = [];

/**
 * Returns true if any currently active back-stack entry has a strictly higher priority
 * than `priority`. Used by Escape-key listeners to yield cleanly to upper modals/overlays
 * regardless of React mount order or capture/bubble phase.
 */
export function hasCatLinkBackHandlerAbove(priority: number): boolean {
  for (const entry of backHandlerStack) {
    if (entry.priority <= priority) continue;
    try {
      if (!entry.isActive || entry.isActive()) {
        return true;
      }
    } catch {
      // ignore individual predicate errors
    }
  }
  return false;
}

function dispatchCatLinkBackStack(): boolean {
  if (backHandlerStack.length === 0) return false;
  // Sort by descending priority; within same priority, latest registered runs first (LIFO)
  const ordered = [...backHandlerStack].sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : b.id - a.id
  );
  for (const entry of ordered) {
    try {
      if (entry.isActive && !entry.isActive()) {
        continue;
      }
      if (entry.handler()) {
        return true;
      }
    } catch {
      // isolate individual back handler error
    }
  }
  return false;
}

export function registerCatLinkBackHandler(
  handler: () => boolean,
  priority = 0,
  isActive?: () => boolean
): () => void {
  if (typeof window === "undefined") return () => {};
  const entry: BackStackEntry = {
    id: ++backHandlerSeq,
    priority,
    handler,
    isActive,
  };
  backHandlerStack.push(entry);
  window.__catlinkHandleBack = dispatchCatLinkBackStack;

  return () => {
    const idx = backHandlerStack.findIndex((it) => it.id === entry.id);
    if (idx >= 0) {
      backHandlerStack.splice(idx, 1);
    }
    if (backHandlerStack.length === 0) {
      if (window.__catlinkHandleBack === dispatchCatLinkBackStack) {
        delete window.__catlinkHandleBack;
      }
    } else {
      window.__catlinkHandleBack = dispatchCatLinkBackStack;
    }
  };
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function getAndroidWirelessAdbStateRaw(): unknown {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getWirelessAdbStateJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getWirelessAdbStateJson();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function refreshAndroidWirelessAdbDiscovery(): boolean {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.refreshWirelessAdbDiscovery !== "function") {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.refreshWirelessAdbDiscovery());
  } catch {
    return false;
  }
}

export function approveAndroidWirelessAdb(
  sessionId: string,
  opts?: { connectPort?: number; pairPort?: number; pairCode?: string }
): { ok: boolean; status?: string; error?: string } {
  if (
    detectPlatform() !== "android" ||
    (typeof window.CatLinkAndroid?.approveWirelessAdbWithCode !== "function" &&
      typeof window.CatLinkAndroid?.approveWirelessAdb !== "function")
  ) {
    return { ok: false, error: "当前客户端不支持原生无线调试授权" };
  }
  try {
    const connectPort = typeof opts?.connectPort === "number" && Number.isInteger(opts.connectPort) ? opts.connectPort : 0;
    const pairPort = typeof opts?.pairPort === "number" && Number.isInteger(opts.pairPort) ? opts.pairPort : 0;
    const pairCode = typeof opts?.pairCode === "string" ? opts.pairCode.trim() : "";
    const raw =
      typeof window.CatLinkAndroid?.approveWirelessAdbWithCode === "function"
        ? window.CatLinkAndroid.approveWirelessAdbWithCode(sessionId, connectPort, pairPort, pairCode)
        : window.CatLinkAndroid!.approveWirelessAdb!(sessionId, connectPort, pairPort);
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; status?: string; error?: string; message?: string }) : null;
    if (parsed && typeof parsed.ok === "boolean") {
      return { ok: parsed.ok, status: parsed.status, error: parsed.error || parsed.message };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "批准无线调试失败" };
  }
}

export function startAndroidWirelessAdbPairAssist(
  sessionId: string
): { ok: boolean; error?: string } {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.startWirelessAdbPairAssist !== "function"
  ) {
    return { ok: false, error: "当前客户端版本不支持免切屏配对监听，请更新最新版" };
  }
  try {
    const raw = window.CatLinkAndroid.startWirelessAdbPairAssist(sessionId);
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; error?: string }) : null;
    return { ok: parsed?.ok !== false, error: parsed?.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "启动配对监听失败" };
  }
}

export function upgradeAndroidWirelessAdbToPair(
  sessionId: string
): { ok: boolean; error?: string } {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.upgradeWirelessAdbToPair !== "function"
  ) {
    return { ok: false, error: "当前客户端版本不支持一键重新配对，请更新最新版" };
  }
  try {
    const raw = window.CatLinkAndroid.upgradeWirelessAdbToPair(sessionId);
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; error?: string }) : null;
    return { ok: parsed?.ok !== false, error: parsed?.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "一键切换配对失败" };
  }
}

export function denyAndroidWirelessAdb(sessionId: string): { ok: boolean; error?: string } {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.denyWirelessAdb !== "function") {
    return { ok: false, error: "当前客户端不支持原生无线调试授权" };
  }
  try {
    const raw = window.CatLinkAndroid.denyWirelessAdb(sessionId);
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; error?: string }) : null;
    return { ok: parsed?.ok !== false, error: parsed?.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "拒绝无线调试失败" };
  }
}

export function revokeAndroidWirelessAdb(sessionId = ""): { ok: boolean; error?: string } {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.revokeWirelessAdb !== "function") {
    return { ok: false, error: "当前客户端不支持原生无线调试控制" };
  }
  try {
    const raw = window.CatLinkAndroid.revokeWirelessAdb(sessionId);
    const parsed = raw ? (JSON.parse(raw) as { ok?: boolean; error?: string }) : null;
    return { ok: parsed?.ok !== false, error: parsed?.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "断开无线调试失败" };
  }
}

export function openAndroidWirelessDebuggingSettings(): boolean {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.openWirelessDebuggingSettings !== "function") {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.openWirelessDebuggingSettings());
  } catch {
    return false;
  }
}

const pendingPhoneDiagRequests = new Map<
  string,
  {
    resolve: (value: Record<string, unknown> | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

export function handleAndroidPhoneDiagResultEvent(data: unknown): void {
  if (!data || typeof data !== "object") return;
  const obj = data as Record<string, unknown>;
  const reqId = typeof obj.request_id === "string" ? obj.request_id.trim() : "";
  if (!reqId) return;
  const waiter = pendingPhoneDiagRequests.get(reqId);
  if (!waiter) return;
  pendingPhoneDiagRequests.delete(reqId);
  clearTimeout(waiter.timer);
  if (obj.ok === false) {
    waiter.resolve({ ok: false, error: typeof obj.error === "string" ? obj.error : "本机网络探针采集失败" });
    return;
  }
  const probe = obj.probe;
  if (probe && typeof probe === "object" && !Array.isArray(probe)) {
    waiter.resolve(probe as Record<string, unknown>);
  } else {
    waiter.resolve(null);
  }
}

export function runAndroidPhoneDiagnosticProbeAsync(
  timeoutMs = 10_000
): Promise<Record<string, unknown> | null> {
  if (detectPlatform() !== "android") return Promise.resolve(null);
  if (typeof window.CatLinkAndroid?.startPhoneDiagnosticProbeAsync === "function") {
    const reqId = `self_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPhoneDiagRequests.delete(reqId);
        resolve({ ok: false, error: "本机网络探针采集超时，请稍后重试" });
      }, Math.max(3_000, timeoutMs));
      pendingPhoneDiagRequests.set(reqId, { resolve, timer });
      try {
        const started = Boolean(window.CatLinkAndroid?.startPhoneDiagnosticProbeAsync?.(reqId));
        if (!started) {
          clearTimeout(timer);
          pendingPhoneDiagRequests.delete(reqId);
          resolve(runAndroidPhoneDiagnosticProbe());
        }
      } catch {
        clearTimeout(timer);
        pendingPhoneDiagRequests.delete(reqId);
        resolve(runAndroidPhoneDiagnosticProbe());
      }
    });
  }
  return Promise.resolve(runAndroidPhoneDiagnosticProbe());
}

export function runAndroidPhoneDiagnosticProbe(): Record<string, unknown> | null {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.runPhoneDiagnosticProbeJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.runPhoneDiagnosticProbeJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function getAndroidPendingShareRaw(): unknown | null {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getPendingShareJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getPendingShareJson();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function consumeAndroidPendingShare(batchId: string): boolean {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.consumePendingShare !== "function") {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.consumePendingShare(batchId));
  } catch {
    return false;
  }
}

const SAFE_INLINE_DATA_IMAGE_RE =
  /^data:(image\/(?:png|jpe?g|webp|gif|bmp|avif));base64,([A-Za-z0-9+/=\s]+)$/i;

function decodeSafeDataImageToFile(dataUrl: string, name: string, fallbackMime: string): File {
  const match = SAFE_INLINE_DATA_IMAGE_RE.exec(dataUrl.trim());
  if (!match) {
    throw new Error(`不支持的内联图片格式：${name}`);
  }
  const mime = match[1].toLowerCase() || fallbackMime || "image/png";
  const b64 = match[2].replace(/\s+/g, "");
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i += 1) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return new File([bytes], name, { type: mime, lastModified: Date.now() });
}

export async function fetchSingleSharedFileAsBrowserFile(
  item: {
    name: string;
    mime_type: string;
    url: string;
  },
  signal?: AbortSignal,
  options?: {
    maxBytes?: number;
    limitErrorMessage?: string;
  }
): Promise<File> {
  const maxBytes =
    typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : undefined;
  const makeLimitError = () => {
    const err = new Error(
      options?.limitErrorMessage || `文件「${item.name}」体积超出上传上限`
    ) as Error & { status?: number; code?: string };
    err.status = 413;
    err.code = "FILE_TOO_LARGE";
    return err;
  };
  // Pure JS decode for inline raster data:image/ URLs (never calls fetch("data:...") so Tauri strict connect-src CSP stays intact)
  if (item.url.trim().toLowerCase().startsWith("data:image/")) {
    const decoded = decodeSafeDataImageToFile(item.url, item.name, item.mime_type);
    if (maxBytes !== undefined && decoded.size > maxBytes) {
      throw makeLimitError();
    }
    return decoded;
  }
  const controller = new AbortController();
  let externallyAborted = false;
  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      const abortErr = new Error("操作已取消");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(item.url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) {
      throw new Error(`读取分享文件「${item.name}」失败 (HTTP ${res.status})`);
    }
    let blob: Blob;
    if (maxBytes !== undefined) {
      const bounded = await readResponseBlobBounded(res, maxBytes);
      if (bounded.exceeded || !bounded.blob) {
        throw makeLimitError();
      }
      blob = bounded.blob;
    } else {
      blob = await res.blob();
    }
    const mime = item.mime_type || blob.type || "application/octet-stream";
    return new File([blob], item.name, { type: mime, lastModified: Date.now() });
  } catch (err) {
    if (externallyAborted || signal?.aborted) {
      const abortErr = new Error("操作已取消");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchSharedFilesAsBrowserFiles(
  items: Array<{ name: string; mime_type: string; url: string }>
): Promise<File[]> {
  const out: File[] = [];
  for (const item of items) {
    out.push(await fetchSingleSharedFileAsBrowserFile(item));
  }
  return out;
}

const pendingVoicePermWaiters: Array<(granted: boolean) => void> = [];

export function emitAndroidVoicePermissionFromNative(data: unknown): void {
  const granted = Boolean(
    data && typeof data === "object" && (data as Record<string, unknown>).granted === true
  );
  const copy = pendingVoicePermWaiters.splice(0, pendingVoicePermWaiters.length);
  for (const fn of copy) {
    try {
      fn(granted);
    } catch {
      // ignore waiter errors
    }
  }
}

function waitForAndroidVoicePermission(timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (granted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = pendingVoicePermWaiters.indexOf(finish);
      if (idx >= 0) pendingVoicePermWaiters.splice(idx, 1);
      resolve(granted);
    };
    const timer = setTimeout(() => finish(false), Math.max(3_000, timeoutMs));
    pendingVoicePermWaiters.push(finish);
  });
}

export function supportsNativeAndroidVoiceRecorder(): boolean {
  if (detectPlatform() !== "android") return false;
  const bridge = window.CatLinkAndroid;
  if (!bridge) return false;
  if (
    typeof bridge.startNativeVoiceRecording !== "function" ||
    typeof bridge.stopNativeVoiceRecording !== "function"
  ) {
    return false;
  }
  if (typeof bridge.hasNativeVoiceRecorder === "function") {
    try {
      return Boolean(bridge.hasNativeVoiceRecorder());
    } catch {
      return false;
    }
  }
  return true;
}

export async function startAndroidNativeVoiceRecording(): Promise<{
  ok: boolean;
  code?: string;
  error?: string;
}> {
  if (!supportsNativeAndroidVoiceRecorder()) {
    return { ok: false, code: "UNSUPPORTED", error: "当前版本不支持原生语音录制" };
  }
  const invokeStart = (): { ok: boolean; code?: string; error?: string } => {
    try {
      const raw = window.CatLinkAndroid?.startNativeVoiceRecording?.() || "";
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      return {
        ok: parsed.ok === true,
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        error: typeof parsed.error === "string" ? parsed.error : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        code: "BRIDGE_ERROR",
        error: err instanceof Error ? err.message : "调用原生录音失败",
      };
    }
  };

  const first = invokeStart();
  if (first.ok || first.code !== "PERMISSION_REQUESTING") {
    return first;
  }
  const granted = await waitForAndroidVoicePermission(30_000);
  if (!granted) {
    return {
      ok: false,
      code: "PERMISSION_DENIED",
      error: "未获得麦克风权限，请在系统设置中允许猫猫连线使用麦克风后重试",
    };
  }
  return invokeStart();
}

export function stopAndroidNativeVoiceRecording(): {
  ok: boolean;
  blob?: Blob;
  name?: string;
  mimeType?: string;
  durationMs?: number;
  code?: string;
  error?: string;
} {
  if (!supportsNativeAndroidVoiceRecorder()) {
    return { ok: false, code: "UNSUPPORTED", error: "当前版本不支持原生语音录制" };
  }
  try {
    const raw = window.CatLinkAndroid?.stopNativeVoiceRecording?.() || "";
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (parsed.ok !== true) {
      return {
        ok: false,
        code: typeof parsed.code === "string" ? parsed.code : "STOP_FAILED",
        error: typeof parsed.error === "string" ? parsed.error : "停止录音失败",
      };
    }
    const b64 = typeof parsed.base64 === "string" ? parsed.base64.replace(/\s+/g, "") : "";
    if (!b64) {
      return { ok: false, code: "EMPTY_AUDIO", error: "录音数据为空，请重试" };
    }
    const mimeType =
      typeof parsed.mime_type === "string" && parsed.mime_type.trim()
        ? parsed.mime_type.trim()
        : "audio/mp4";
    const name =
      typeof parsed.name === "string" && parsed.name.trim()
        ? parsed.name.trim()
        : `voice-${Date.now()}.m4a`;
    const durationMs =
      typeof parsed.duration_ms === "number" && Number.isFinite(parsed.duration_ms)
        ? Math.max(500, Math.round(parsed.duration_ms))
        : 1000;
    const binStr = atob(b64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return {
      ok: true,
      blob: new Blob([bytes], { type: mimeType }),
      name,
      mimeType,
      durationMs,
    };
  } catch (err) {
    return {
      ok: false,
      code: "DECODE_FAILED",
      error: err instanceof Error ? err.message : "解码语音文件失败",
    };
  }
}

export function cancelAndroidNativeVoiceRecording(): void {
  if (!supportsNativeAndroidVoiceRecorder()) return;
  try {
    window.CatLinkAndroid?.cancelNativeVoiceRecording?.();
  } catch {
    // ignore cancel errors
  }
}

export interface AndroidOnlineMachinesSnapshot {
  authoritative: boolean;
  source: string;
  online_machines: string[];
  online_peers: Array<{
    peer_id: string;
    machine_id: string;
    role?: string;
    rpc_entities?: string[];
    is_primary?: boolean;
  }>;
  observed_at_ms: number;
}

export function getAndroidLocalBridgeSecret(): string {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getLocalBridgeSecret !== "function") {
    return "";
  }
  try {
    return (window.CatLinkAndroid.getLocalBridgeSecret() || "").trim();
  } catch {
    return "";
  }
}

export function getAndroidOnlineMachinesSnapshot(): AndroidOnlineMachinesSnapshot | null {
  if (detectPlatform() !== "android" || typeof window.CatLinkAndroid?.getOnlineMachinesJson !== "function") {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getOnlineMachinesJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      authoritative: parsed.authoritative === true,
      source: typeof parsed.source === "string" ? parsed.source : "cloud_5g",
      online_machines: Array.isArray(parsed.online_machines)
        ? parsed.online_machines.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [],
      online_peers: Array.isArray(parsed.online_peers)
        ? (parsed.online_peers as AndroidOnlineMachinesSnapshot["online_peers"])
        : [],
      observed_at_ms:
        typeof parsed.observed_at_ms === "number" && Number.isFinite(parsed.observed_at_ms)
          ? parsed.observed_at_ms
          : Date.now(),
    };
  } catch {
    return null;
  }
}

export function supportsAndroidNativeOutboxVault(): boolean {
  return (
    detectPlatform() === "android" &&
    typeof window.CatLinkAndroid?.getLocalBridgeSecret === "function" &&
    typeof window.CatLinkAndroid?.deleteOutboxVaultFile === "function"
  );
}

export interface NativeVaultStagedFile {
  source_file_id?: string;
  vault_id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
}

export function buildAndroidOutboxVaultPreviewUrl(vaultId: string): string {
  return `https://appassets.androidplatform.net/outbox-vault/${encodeURIComponent(vaultId)}`;
}

export function adoptAndroidShareToOutboxVault(
  batchId: string,
  keptFileIds: string[]
): { ok: boolean; files: NativeVaultStagedFile[]; error?: string } {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.adoptIncomingShareToOutboxVault !== "function"
  ) {
    return { ok: false, files: [], error: "UNSUPPORTED" };
  }
  try {
    const raw = window.CatLinkAndroid.adoptIncomingShareToOutboxVault(
      batchId,
      JSON.stringify(keptFileIds)
    );
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (parsed.ok !== true) {
      return {
        ok: false,
        files: [],
        error: typeof parsed.error === "string" ? parsed.error : "ADOPT_FAILED",
      };
    }
    const files = Array.isArray(parsed.files)
      ? (parsed.files as NativeVaultStagedFile[]).filter(
          (f) => f && typeof f.vault_id === "string" && f.vault_id.trim().length > 0
        )
      : [];
    return { ok: true, files };
  } catch (err) {
    return {
      ok: false,
      files: [],
      error: err instanceof Error ? err.message : "ADOPT_FAILED",
    };
  }
}

export function deleteAndroidOutboxVaultFile(vaultId: string): boolean {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.deleteOutboxVaultFile !== "function"
  ) {
    return false;
  }
  try {
    return Boolean(window.CatLinkAndroid.deleteOutboxVaultFile(vaultId));
  } catch {
    return false;
  }
}

export function reconcileAndroidOutboxVault(activeVaultIds: string[]): number {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.reconcileOutboxVault !== "function"
  ) {
    return 0;
  }
  try {
    return Number(window.CatLinkAndroid.reconcileOutboxVault(JSON.stringify(activeVaultIds)) || 0);
  } catch {
    return 0;
  }
}

export function getAndroidOutboxVaultStats(): { total_bytes: number; file_count: number } | null {
  if (
    detectPlatform() !== "android" ||
    typeof window.CatLinkAndroid?.getOutboxVaultStatsJson !== "function"
  ) {
    return null;
  }
  try {
    const raw = window.CatLinkAndroid.getOutboxVaultStatsJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      total_bytes: Number(parsed.total_bytes || 0),
      file_count: Number(parsed.file_count || 0),
    };
  } catch {
    return null;
  }
}

export async function stageBlobToAndroidOutboxVault(
  file: Blob | File,
  fileName: string,
  mimeType: string
): Promise<NativeVaultStagedFile> {
  const base = getAndroidLocalBridgeUrl();
  const secret = getAndroidLocalBridgeSecret();
  if (!base || !secret) {
    throw new Error("本地离线保险箱通道尚未就绪");
  }
  const resp = await fetch(
    `${base}/_local/outbox/files?filename=${encodeURIComponent(fileName)}`,
    {
      method: "POST",
      headers: {
        "X-CatLink-Local-Secret": secret,
        "Content-Type": mimeType || file.type || "application/octet-stream",
        "X-Filename": encodeURIComponent(fileName),
      },
      body: file,
    }
  );
  const raw = await resp.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  const data = json?.data as NativeVaultStagedFile | undefined;
  if (!resp.ok || json?.ok !== true || !data?.vault_id) {
    const err = new Error(
      (typeof json?.error_message === "string" && json.error_message) ||
        (typeof json?.error_code === "string" && json.error_code) ||
        `离线暂存附件失败 (HTTP ${resp.status})`
    ) as Error & { status?: number; code?: string };
    err.status = resp.status;
    err.code = typeof json?.error_code === "string" ? json.error_code : undefined;
    throw err;
  }
  return data;
}

export async function uploadAndroidOutboxVaultFile(
  vaultId: string,
  options: {
    authToken: string;
    scope: "uploads" | "transfer";
    targetMachine?: string;
    includeThumb?: boolean;
    clientUploadId?: string;
    signal?: AbortSignal;
  }
): Promise<{
  file_id: string;
  name: string;
  mime_type?: string;
  bytes: number;
  preview_url?: string;
  sha256?: string;
  handled_by_machine?: string;
  status?: number;
}> {
  const base = getAndroidLocalBridgeUrl().replace(/\/+$/, "");
  const secret = getAndroidLocalBridgeSecret();
  const cleanClientUploadId = options.clientUploadId?.trim() || "";
  if (options.signal?.aborted) {
    if (base && secret && cleanClientUploadId) {
      dispatchAndroidLocalUploadCancel(base, secret, cleanClientUploadId);
    }
    const abortErr = new Error("操作已取消");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  if (!base || !secret) {
    throw new Error("本地离线保险箱通道尚未就绪");
  }
  const qs = new URLSearchParams();
  qs.set("scope", options.scope);
  if (options.includeThumb) qs.set("thumb", "1");

  let cancelDispatched = false;
  const onAbort = () => {
    if (cancelDispatched || !cleanClientUploadId) return;
    cancelDispatched = true;
    dispatchAndroidLocalUploadCancel(base, secret, cleanClientUploadId);
  };
  if (options.signal && cleanClientUploadId) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const resp = await fetch(
      `${base}/_local/outbox/upload/${encodeURIComponent(vaultId)}?${qs.toString()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.authToken.trim()}`,
          "X-CatLink-Local-Secret": secret,
          ...(options.targetMachine ? { "X-CatLink-Target-Machine": options.targetMachine } : {}),
          ...(cleanClientUploadId ? { "X-CatLink-Client-Upload-Id": cleanClientUploadId } : {}),
        },
        signal: options.signal,
      }
    );
    const handledByHeader = (resp.headers.get("X-CatLink-Handled-Machine") || "").trim() || undefined;
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    if (!resp.ok || json?.ok !== true || !json.data || typeof json.data !== "object") {
      const err = new Error(
        (typeof json?.error_message === "string" && json.error_message) ||
          (typeof json?.error_code === "string" && json.error_code) ||
          `离线附件补传失败 (HTTP ${resp.status})`
      ) as Error & { status?: number; code?: string; data?: Record<string, unknown> };
      err.status = resp.status;
      err.code = typeof json?.error_code === "string" ? json.error_code : undefined;
      if (json?.data && typeof json.data === "object" && !Array.isArray(json.data)) {
        err.data = json.data as Record<string, unknown>;
      }
      throw err;
    }
    const d = json.data as {
      file_id: string;
      name: string;
      mime_type?: string;
      bytes: number;
      preview_url?: string;
      sha256?: string;
      handled_by_machine?: string;
    };
    return {
      ...d,
      handled_by_machine: d.handled_by_machine || handledByHeader,
    };
  } catch (err) {
    if (options.signal?.aborted) {
      onAbort();
    }
    throw err;
  } finally {
    if (options.signal && cleanClientUploadId) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Streams a file directly from Android's native `shared-inbox` staging directory through the
 * local bridge using zero WebView heap memory. Cancellation is controlled exclusively via `signal`
 * (never killed prematurely by a fixed 300s timeout on multi-gigabyte uploads).
 */
export async function uploadAndroidSharedInboxFile(
  batchId: string,
  fileId: string,
  options: {
    authToken: string;
    scope: "uploads" | "transfer";
    targetMachine?: string;
    includeThumb?: boolean;
    clientUploadId?: string;
    signal?: AbortSignal;
  }
): Promise<{
  file_id: string;
  name: string;
  mime_type?: string;
  bytes: number;
  preview_url?: string;
  sha256?: string;
  handled_by_machine?: string;
  status?: number;
}> {
  const base = getAndroidLocalBridgeUrl().replace(/\/+$/, "");
  const secret = getAndroidLocalBridgeSecret();
  const cleanClientUploadId = options.clientUploadId?.trim() || "";
  if (options.signal?.aborted) {
    if (base && secret && cleanClientUploadId) {
      dispatchAndroidLocalUploadCancel(base, secret, cleanClientUploadId);
    }
    const abortErr = new Error("操作已取消");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  if (!base || !secret) {
    throw new Error("本地分享直传通道尚未就绪");
  }
  const cleanTargetMachine = options.targetMachine?.trim() || "";
  const qs = new URLSearchParams();
  qs.set("scope", options.scope);
  if (options.includeThumb) qs.set("thumb", "1");

  let cancelDispatched = false;
  const onAbort = () => {
    if (cancelDispatched || !cleanClientUploadId) return;
    cancelDispatched = true;
    dispatchAndroidLocalUploadCancel(base, secret, cleanClientUploadId);
  };
  if (options.signal && cleanClientUploadId) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const resp = await fetch(
      `${base}/_local/shared-inbox/upload/${encodeURIComponent(batchId)}/${encodeURIComponent(fileId)}?${qs.toString()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.authToken.trim()}`,
          "X-CatLink-Local-Secret": secret,
          ...(cleanTargetMachine ? { "X-CatLink-Target-Machine": cleanTargetMachine } : {}),
          ...(cleanClientUploadId ? { "X-CatLink-Client-Upload-Id": cleanClientUploadId } : {}),
        },
        signal: options.signal,
      }
    );
    const handledByHeader = (resp.headers.get("X-CatLink-Handled-Machine") || "").trim() || undefined;
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    if (!resp.ok || json?.ok !== true || !json.data || typeof json.data !== "object") {
      const err = new Error(
        (typeof json?.error_message === "string" && json.error_message) ||
          (typeof json?.error_code === "string" && json.error_code) ||
          `原生分享文件直传失败 (HTTP ${resp.status})`
      ) as Error & { status?: number; code?: string; data?: Record<string, unknown> };
      err.status = resp.status;
      err.code = typeof json?.error_code === "string" ? json.error_code : undefined;
      if (json?.data && typeof json.data === "object" && !Array.isArray(json.data)) {
        err.data = json.data as Record<string, unknown>;
      }
      throw err;
    }
    const d = json.data as {
      file_id: string;
      name: string;
      mime_type?: string;
      bytes: number;
      preview_url?: string;
      sha256?: string;
      handled_by_machine?: string;
    };
    return {
      ...d,
      handled_by_machine: d.handled_by_machine || handledByHeader,
    };
  } catch (err) {
    if (options.signal?.aborted) {
      onAbort();
    }
    throw err;
  } finally {
    if (options.signal && cleanClientUploadId) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

export function getAndroidLocalBridgeInfo(): { baseUrl: string; secret: string } | null {
  if (detectPlatform() !== "android") return null;
  const baseUrl = getAndroidLocalBridgeUrl().trim().replace(/\/+$/, "");
  const secret = getAndroidLocalBridgeSecret().trim();
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

export interface AndroidBackgroundOutboxUploadedFile {
  id: string;
  file_id: string;
  name: string;
  bytes: number;
  mime_type?: string;
  handled_by_machine?: string;
  preview_url?: string;
  sha256?: string;
}

export interface AndroidBackgroundOutboxTask {
  task_id: string;
  dedupe_key: string;
  target_entity_id: string;
  status: "running" | "delivered" | "failed" | "cancelled";
  handled_by_machine?: string;
  uploaded_files?: AndroidBackgroundOutboxUploadedFile[];
  message?: Record<string, unknown>;
  post?: Record<string, unknown>;
  error_status?: number;
  error_code?: string;
  error_message?: string;
  progress?: Record<string, unknown> | null;
  updated_at_ms?: number;
}

export interface AndroidBackgroundOutboxDispatchPayload {
  task_id: string;
  dedupe_key: string;
  target_entity_id: string;
  target_kind: "conversation" | "transfer" | "board" | "inbox";
  target_machine_id?: string;
  target_title?: string;
  scope: "uploads" | "transfer";
  body: string;
  in_reply_to?: string | null;
  recipients?: string[];
  mentions?: string[];
  context_refs?: unknown[];
  delivery_mode?: "auto" | "interrupt" | "queue";
  bundle_ref?: Record<string, unknown> | null;
  meta?: Record<string, unknown>;
  attachments: Array<{
    id: string;
    role: "attachment" | "voice";
    name: string;
    mime_type: string;
    size_bytes: number;
    vault_id?: string;
    uploaded_file_id?: string;
    uploaded_by_machine?: string;
    voice_meta?: { duration_ms: number; mime_type: string; name: string } | null;
  }>;
}

export type AndroidBackgroundOutboxDispatchResult =
  | { ok: true; task_id: string; status: string; already_delivered?: boolean }
  | {
      ok: false;
      unsupported: boolean;
      status?: number;
      errorCode?: string;
      errorMessage?: string;
    };

export function normalizeAndroidBackgroundOutboxTask(
  raw: unknown
): AndroidBackgroundOutboxTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const taskId = typeof r.task_id === "string" ? r.task_id.trim() : "";
  const rawStatus = typeof r.status === "string" ? r.status.trim().toLowerCase() : "";
  if (
    !taskId ||
    (rawStatus !== "running" &&
      rawStatus !== "delivered" &&
      rawStatus !== "failed" &&
      rawStatus !== "cancelled")
  ) {
    return null;
  }
  const uploadedFiles: AndroidBackgroundOutboxUploadedFile[] = [];
  if (Array.isArray(r.uploaded_files)) {
    for (const item of r.uploaded_files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const u = item as Record<string, unknown>;
      const fileId = typeof u.file_id === "string" ? u.file_id.trim() : "";
      if (!fileId) continue;
      uploadedFiles.push({
        id: typeof u.id === "string" ? u.id.trim() : "",
        file_id: fileId,
        name: typeof u.name === "string" ? u.name : "",
        bytes: typeof u.bytes === "number" && Number.isFinite(u.bytes) ? Math.max(0, Math.floor(u.bytes)) : 0,
        ...(typeof u.mime_type === "string" && u.mime_type.trim() ? { mime_type: u.mime_type.trim() } : {}),
        ...(typeof u.handled_by_machine === "string" && u.handled_by_machine.trim()
          ? { handled_by_machine: u.handled_by_machine.trim() }
          : {}),
        ...(typeof u.preview_url === "string" && u.preview_url.trim()
          ? { preview_url: u.preview_url.trim() }
          : {}),
        ...(typeof u.sha256 === "string" && u.sha256.trim() ? { sha256: u.sha256.trim() } : {}),
      });
    }
  }
  return {
    task_id: taskId,
    dedupe_key: typeof r.dedupe_key === "string" ? r.dedupe_key.trim() : "",
    target_entity_id: typeof r.target_entity_id === "string" ? r.target_entity_id.trim() : "",
    status: rawStatus,
    ...(typeof r.handled_by_machine === "string" && r.handled_by_machine.trim()
      ? { handled_by_machine: r.handled_by_machine.trim() }
      : {}),
    ...(uploadedFiles.length > 0 ? { uploaded_files: uploadedFiles } : {}),
    ...(r.message && typeof r.message === "object" && !Array.isArray(r.message)
      ? { message: r.message as Record<string, unknown> }
      : {}),
    ...(r.post && typeof r.post === "object" && !Array.isArray(r.post)
      ? { post: r.post as Record<string, unknown> }
      : {}),
    ...(typeof r.error_status === "number" && Number.isFinite(r.error_status)
      ? { error_status: Math.floor(r.error_status) }
      : {}),
    ...(typeof r.error_code === "string" && r.error_code.trim()
      ? { error_code: r.error_code.trim() }
      : {}),
    ...(typeof r.error_message === "string" && r.error_message.trim()
      ? { error_message: r.error_message.trim() }
      : {}),
    ...(r.progress && typeof r.progress === "object" && !Array.isArray(r.progress)
      ? { progress: r.progress as Record<string, unknown> }
      : {}),
    ...(typeof r.updated_at_ms === "number" && Number.isFinite(r.updated_at_ms)
      ? { updated_at_ms: Math.floor(r.updated_at_ms) }
      : {}),
  };
}

export function supportsAndroidBackgroundOutboxDispatch(): boolean {
  return supportsAndroidNativeOutboxVault() && getAndroidLocalBridgeInfo() !== null;
}

export async function dispatchAndroidBackgroundOutboxTask(
  payload: AndroidBackgroundOutboxDispatchPayload,
  options: {
    authToken: string;
    signal?: AbortSignal;
  }
): Promise<AndroidBackgroundOutboxDispatchResult> {
  const info = getAndroidLocalBridgeInfo();
  if (!info) {
    return { ok: false, unsupported: true };
  }
  const cleanToken = options.authToken.trim();
  if (!cleanToken) {
    return {
      ok: false,
      unsupported: false,
      status: 401,
      errorCode: "UNAUTHORIZED",
      errorMessage: "尚未配置访问令牌，请先完成网关配对",
    };
  }
  if (options.signal?.aborted) {
    const abortErr = new Error("操作已取消");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  try {
    const resp = await fetch(`${info.baseUrl}/_local/outbox/dispatch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        "X-CatLink-Local-Secret": info.secret,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    });
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const errCodeRaw = typeof json?.error_code === "string" ? json.error_code.trim() : "";
    const isRouteMissing404 =
      resp.status === 404 && (!errCodeRaw || errCodeRaw.toUpperCase() === "NOT_FOUND");
    if (resp.status === 405 || resp.status === 501 || isRouteMissing404) {
      return { ok: false, unsupported: true, status: resp.status };
    }
    const data =
      json?.data && typeof json.data === "object" && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : null;
    if (resp.ok && json?.ok === true) {
      return {
        ok: true,
        task_id:
          typeof data?.task_id === "string" && data.task_id.trim()
            ? data.task_id.trim()
            : payload.task_id,
        status:
          typeof data?.status === "string" && data.status.trim()
            ? data.status.trim()
            : "running",
        ...(data?.already_delivered === true ? { already_delivered: true } : {}),
      };
    }
    return {
      ok: false,
      unsupported: false,
      status: resp.status,
      errorCode: typeof json?.error_code === "string" ? json.error_code : undefined,
      errorMessage:
        (typeof json?.error_message === "string" && json.error_message) ||
        (typeof json?.error_code === "string" && json.error_code) ||
        `提交后台上传任务失败 (HTTP ${resp.status})`,
    };
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
    return {
      ok: false,
      unsupported: false,
      errorMessage: err instanceof Error ? err.message : "提交后台上传任务失败",
    };
  }
}

export async function listAndroidBackgroundOutboxTasks(options: {
  authToken?: string;
  signal?: AbortSignal;
} = {}): Promise<{ supported: boolean; tasks: AndroidBackgroundOutboxTask[] }> {
  const info = getAndroidLocalBridgeInfo();
  if (!info) {
    return { supported: false, tasks: [] };
  }
  const cleanToken = (options.authToken || "").trim();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      return { supported: false, tasks: [] };
    }
    options.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(), 8_000);
  try {
    const resp = await fetch(`${info.baseUrl}/_local/outbox/tasks`, {
      method: "GET",
      headers: {
        "X-CatLink-Local-Secret": info.secret,
        ...(cleanToken ? { Authorization: `Bearer ${cleanToken}` } : {}),
      },
      signal: controller.signal,
    });
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
      return { supported: false, tasks: [] };
    }
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    if (!resp.ok || json?.ok !== true) {
      return { supported: false, tasks: [] };
    }
    const data =
      json.data && typeof json.data === "object" && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : null;
    const rawTasks = Array.isArray(data?.tasks) ? data.tasks : [];
    const tasks: AndroidBackgroundOutboxTask[] = [];
    for (const item of rawTasks) {
      const normalized = normalizeAndroidBackgroundOutboxTask(item);
      if (normalized) tasks.push(normalized);
    }
    return { supported: true, tasks };
  } catch {
    return { supported: false, tasks: [] };
  } finally {
    globalThis.clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onOuterAbort);
    }
  }
}

export async function cancelAndroidBackgroundOutboxTask(
  taskId: string,
  options: { authToken?: string } = {}
): Promise<{ ok: boolean; cancelled: boolean }> {
  const cleanId = taskId.trim();
  const info = getAndroidLocalBridgeInfo();
  if (!cleanId || !info) {
    return { ok: false, cancelled: false };
  }
  const cleanToken = (options.authToken || "").trim();
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 5_000);
  try {
    const resp = await fetch(
      `${info.baseUrl}/_local/outbox/tasks/${encodeURIComponent(cleanId)}`,
      {
        method: "DELETE",
        headers: {
          "X-CatLink-Local-Secret": info.secret,
          ...(cleanToken ? { Authorization: `Bearer ${cleanToken}` } : {}),
        },
        signal: controller.signal,
      }
    );
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const data =
      json?.data && typeof json.data === "object" && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : null;
    const cancelled = Boolean(json?.cancelled ?? data?.cancelled);
    return {
      ok: resp.ok && json?.ok === true,
      cancelled,
    };
  } catch {
    return { ok: false, cancelled: false };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function ackAndroidBackgroundOutboxTask(
  taskId: string,
  options: { authToken?: string } = {}
): Promise<boolean> {
  const cleanId = taskId.trim();
  const info = getAndroidLocalBridgeInfo();
  if (!cleanId || !info) {
    return false;
  }
  const cleanToken = (options.authToken || "").trim();
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 5_000);
  try {
    const resp = await fetch(
      `${info.baseUrl}/_local/outbox/tasks/${encodeURIComponent(cleanId)}/ack`,
      {
        method: "POST",
        headers: {
          "X-CatLink-Local-Secret": info.secret,
          ...(cleanToken ? { Authorization: `Bearer ${cleanToken}` } : {}),
        },
        signal: controller.signal,
      }
    );
    const raw = await resp.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return Boolean(resp.ok && json?.ok === true);
  } catch {
    return false;
  } finally {
    globalThis.clearTimeout(timer);
  }
}
