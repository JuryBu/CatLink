import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type ConnectionProfile,
  type ResolvedTheme,
  type StoredAppState,
  type UiPersonalization,
} from "./types";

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

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export async function getDesktopWindowApi() {
  if (detectPlatform() !== "tauri") return null;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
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

export async function loadStoredState(): Promise<StoredAppState> {
  const platform = detectPlatform();
  let connection: ConnectionProfile = { ...DEFAULT_CONNECTION_PROFILE };
  let personalization: UiPersonalization = {
    ...DEFAULT_PERSONALIZATION,
    theme_schedule: { ...DEFAULT_PERSONALIZATION.theme_schedule },
  };

  if (platform === "android" && window.CatLinkAndroid) {
    try {
      const connRaw = window.CatLinkAndroid.getConnectionConfig();
      if (connRaw) connection = { ...connection, ...JSON.parse(connRaw) };
    } catch {
      // ignore malformed
    }
    try {
      const uiRaw = window.CatLinkAndroid.loadUiPrefs();
      if (uiRaw) {
        const parsed = JSON.parse(uiRaw);
        personalization = {
          ...personalization,
          ...parsed,
          entity_wallpapers: parsed.entity_wallpapers || {},
          entity_avatars: parsed.entity_avatars || {},
          theme_schedule: { ...personalization.theme_schedule, ...(parsed.theme_schedule || {}) },
        };
      }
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
        if (parsed.connection) connection = { ...connection, ...parsed.connection };
        if (parsed.personalization) {
          personalization = {
            ...personalization,
            ...parsed.personalization,
            entity_wallpapers: parsed.personalization.entity_wallpapers || {},
            entity_avatars: parsed.personalization.entity_avatars || {},
            theme_schedule: {
              ...personalization.theme_schedule,
              ...(parsed.personalization.theme_schedule || {}),
            },
          };
        }
        return { connection, personalization };
      }
    } catch {
      // fallback to localStorage
    }
  }

  try {
    const connRaw = window.localStorage.getItem(STORAGE_KEY_CONN);
    if (connRaw) connection = { ...connection, ...JSON.parse(connRaw) };
    const uiRaw = window.localStorage.getItem(STORAGE_KEY_UI);
    if (uiRaw) {
      const parsed = JSON.parse(uiRaw);
      personalization = {
        ...personalization,
        ...parsed,
        theme_schedule: { ...personalization.theme_schedule, ...(parsed.theme_schedule || {}) },
      };
    }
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
      window.CatLinkAndroid.saveConnectionConfig(JSON.stringify(state.connection));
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
  unreadCount: number
): Promise<void> {
  if (detectPlatform() !== "tauri") return;
  try {
    await tauriInvoke("set_tray_state", { status, unreadCount });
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
