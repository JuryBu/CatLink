import type { RemoteDeviceCard } from "../api/remoteTypes";

export interface FetchRemoteDevicesOptions {
  forceRefresh?: boolean;
  includeWallpaperB64?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FetchRemoteDevicesResult {
  supported: boolean;
  ok: boolean;
  devices: RemoteDeviceCard[];
  error?: string;
  aborted?: boolean;
}

export type DevicesEmptyBannerKind =
  | "disconnected"
  | "unsupported"
  | "loading"
  | "error"
  | "syncing_known_online"
  | "empty";

export interface DevicesEmptyBannerState {
  kind: DevicesEmptyBannerKind;
  message: string;
  showRetry: boolean;
}

function normKey(value?: string | null): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Merges a freshly fetched remote-device snapshot over the previous list.
 * Preserves cached inline `wallpaper_b64` when the device's `wallpaper_etag` is unchanged
 * so fast-path refreshes (without `include_wallpaper_b64=1`) never flash-clear thumbnails on 5G.
 */
export function mergeRemoteDeviceLists(
  prev: readonly RemoteDeviceCard[],
  incoming: readonly RemoteDeviceCard[]
): RemoteDeviceCard[] {
  const prevByDeviceId = new Map<string, RemoteDeviceCard>();
  for (const d of prev) {
    if (!d || d.is_fallback) continue;
    const idKey = normKey(d.device_id);
    if (idKey) prevByDeviceId.set(idKey, d);
  }

  const out: RemoteDeviceCard[] = [];
  for (const raw of incoming) {
    if (!raw || raw.is_fallback) continue;
    const idKey = normKey(raw.device_id);
    const prevDev = idKey ? prevByDeviceId.get(idKey) : undefined;
    if (raw.lockscreen_rescue === true) {
      out.push({
        ...raw,
        wallpaper_b64: null,
        wallpaper_url: null,
      });
    } else if (
      !raw.wallpaper_b64 &&
      prevDev?.wallpaper_b64 &&
      raw.wallpaper_etag &&
      prevDev.wallpaper_etag &&
      raw.wallpaper_etag === prevDev.wallpaper_etag
    ) {
      out.push({
        ...raw,
        wallpaper_b64: prevDev.wallpaper_b64,
      });
    } else {
      out.push(raw);
    }
  }
  return out;
}

/**
 * Applies background-hydrated `wallpaper_b64` payloads onto the current live device list
 * without adding/removing devices or clobbering fresher `online`/`apollo_running`/`privacy_*` state.
 */
export function mergeRemoteDeviceWallpapers(
  prev: readonly RemoteDeviceCard[],
  incomingWithWallpapers: readonly RemoteDeviceCard[]
): RemoteDeviceCard[] {
  if (prev.length === 0 || incomingWithWallpapers.length === 0) {
    return prev as RemoteDeviceCard[];
  }
  const wpByDeviceId = new Map<string, { b64: string; etag: string | null }>();
  for (const item of incomingWithWallpapers) {
    if (!item || item.is_fallback) continue;
    const b64 = typeof item.wallpaper_b64 === "string" ? item.wallpaper_b64.trim() : "";
    if (!b64) continue;
    const idKey = normKey(item.device_id);
    if (!idKey) continue;
    wpByDeviceId.set(idKey, {
      b64,
      etag: typeof item.wallpaper_etag === "string" && item.wallpaper_etag.trim() ? item.wallpaper_etag.trim() : null,
    });
  }
  if (wpByDeviceId.size === 0) {
    return prev as RemoteDeviceCard[];
  }

  let changed = false;
  const next = prev.map((dev) => {
    if (dev.lockscreen_rescue === true) return dev;
    const idKey = normKey(dev.device_id);
    const wp = idKey ? wpByDeviceId.get(idKey) : undefined;
    if (!wp) return dev;
    if (dev.wallpaper_etag && wp.etag && dev.wallpaper_etag !== wp.etag) {
      return dev;
    }
    if (dev.wallpaper_b64 === wp.b64 && (!wp.etag || dev.wallpaper_etag === wp.etag)) {
      return dev;
    }
    changed = true;
    return {
      ...dev,
      wallpaper_b64: wp.b64,
      wallpaper_etag: dev.wallpaper_etag || wp.etag,
    };
  });
  return changed ? next : (prev as RemoteDeviceCard[]);
}

/**
 * Desktop (Tauri) and Web clients load device card wallpapers asynchronously via HTTP `<img>` URLs
 * (`buildRemoteWallpaperUrl`), so they never need inline Base64 wallpapers in `GET /remote/devices`.
 * On Android (especially 5G JSON-RPC mode), inline Base64 hydration runs in the background after
 * the fast-path device list has already rendered.
 */
export function needsInlineWallpaperHydration(
  devices: readonly RemoteDeviceCard[],
  platform: "tauri" | "android" | "web",
  opts?: { androidLanConnected?: boolean }
): boolean {
  if (platform !== "android") return false;
  // On Android LAN mode, HTTP `/wallpaper` loads directly via local bridge without JSON Base64 overhead.
  if (opts?.androidLanConnected === true) return false;
  return devices.some(
    (d) =>
      Boolean(d) &&
      !d.is_fallback &&
      !d.lockscreen_rescue &&
      d.online === true &&
      typeof d.wallpaper_etag === "string" &&
      d.wallpaper_etag.trim().length > 0 &&
      !d.wallpaper_b64
  );
}

/**
 * Deterministic signature for devices currently missing an inline wallpaper,
 * used to deduplicate background hydration attempts on Android.
 */
export function computeWallpaperHydrationSignature(devices: readonly RemoteDeviceCard[]): string {
  const parts: string[] = [];
  for (const d of devices) {
    const etag = typeof d?.wallpaper_etag === "string" ? d.wallpaper_etag.trim() : "";
    if (!d || d.is_fallback || d.lockscreen_rescue || d.online !== true || !etag || d.wallpaper_b64) {
      continue;
    }
    parts.push(`${normKey(d.device_id)}:${etag}`);
  }
  parts.sort();
  return parts.join("|");
}

/**
 * Canonical sorted set key for online machine IDs so order differences between
 * `/api/v1/status` and `machine_presence` events never trigger spurious re-fetches.
 */
export function normalizeOnlineMachinesKey(
  onlineMachines: readonly string[] | null | undefined
): string {
  if (!Array.isArray(onlineMachines) || onlineMachines.length === 0) return "";
  const unique = new Set<string>();
  for (const raw of onlineMachines) {
    const clean = normKey(raw);
    if (clean) unique.add(clean);
  }
  return Array.from(unique).sort().join(",");
}

/**
 * Counts how many other machines the cloud array already knows are online from `/api/v1/status`.
 * On desktop (`tauri`), excludes the local host machine itself.
 */
export function countExpectedOtherOnlineMachines(
  onlineMachines: readonly string[] | null | undefined,
  opts: {
    platform: "tauri" | "android" | "web";
    localMachineId?: string | null;
  }
): number {
  if (!Array.isArray(onlineMachines) || onlineMachines.length === 0) return 0;
  const localNorm = opts.platform === "tauri" ? normKey(opts.localMachineId) : "";
  const unique = new Set<string>();
  for (const raw of onlineMachines) {
    const clean = normKey(raw);
    if (!clean) continue;
    if (localNorm && clean === localNorm) continue;
    unique.add(clean);
  }
  return unique.size;
}

/**
 * Decides what to display in the online devices empty slot so users never see a misleading
 * "0 online devices" message while the list is still loading, failed to fetch, or waiting for
 * peer device metadata despite the cloud array reporting online machines.
 */
export function deriveDevicesEmptyBannerState(params: {
  connected: boolean;
  supported?: boolean;
  loading: boolean;
  loadError?: string | null;
  hasLocalHost: boolean;
  expectedOtherOnlineCount: number;
}): DevicesEmptyBannerState {
  const {
    connected,
    supported = true,
    loading,
    loadError,
    hasLocalHost,
    expectedOtherOnlineCount,
  } = params;
  const errText = typeof loadError === "string" ? loadError.trim() : "";

  if (!connected && !loading) {
    return {
      kind: "disconnected",
      message: "当前未连接网关，请等待自动重连或在设置页核对连接配置。",
      showRetry: false,
    };
  }

  if (supported === false) {
    return {
      kind: "unsupported",
      message: "当前连接的网关版本暂不支持远控设备列表，升级底座即可自动解锁。",
      showRetry: false,
    };
  }

  if (loading) {
    return {
      kind: "loading",
      message:
        connected && expectedOtherOnlineCount > 0
          ? `云阵列已检测到 ${expectedOtherOnlineCount} 台${hasLocalHost ? "其他" : ""}在线设备，正在同步设备详情…`
          : "正在同步在线设备列表…",
      showRetry: false,
    };
  }

  if (errText) {
    return {
      kind: "error",
      message: `设备列表同步失败：${errText}`,
      showRetry: true,
    };
  }

  if (connected && expectedOtherOnlineCount > 0) {
    return {
      kind: "syncing_known_online",
      message: `云阵列已检测到 ${expectedOtherOnlineCount} 台${hasLocalHost ? "其他" : ""}在线机器，设备详情同步中，可点击「重新获取」刷新。`,
      showRetry: true,
    };
  }

  return {
    kind: "empty",
    message: hasLocalHost
      ? "暂未检测到其他在线设备，确认对端网关已上线后点击右上角「立即对账」。"
      : "暂未检测到在线远控设备，确认网关已连线后点击右上角「立即对账」。",
    showRetry: false,
  };
}
