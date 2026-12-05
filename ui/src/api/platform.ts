import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type ConnectionProfile,
  type ResolvedTheme,
  type StoredAppState,
  type ThemeMode,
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

export type DesktopTrayAction =
  | "toggle_dnd"
  | "toggle_sound"
  | "cycle_theme"
  | "open_settings"
  | "open_pairing"
  | "open_appearance"
  | "clear_cache";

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
