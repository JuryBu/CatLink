import type {
  RemoteDeviceCard,
  RemoteQualityPreset,
  RemoteSessionPrefs,
  RemoteTransportKind,
} from "../api/remoteTypes";

const REMOTE_PREFS_STORAGE_KEY = "catlink.remote_prefs.v1";

export const REMOTE_ALLOWED_FPS: readonly (30 | 60 | 90 | 120 | 144)[] = [30, 60, 90, 120, 144];

export const QUALITY_PRESET_META: Record<
  RemoteQualityPreset,
  { label: string; badge: string; kbps: number }
> = {
  auto: { label: "自动", badge: "智能", kbps: 14_000 },
  hd_8m: { label: "高清", badge: "8M", kbps: 8_000 },
  uhd_14m: { label: "超清", badge: "14M", kbps: 14_000 },
  raw_30m: { label: "原画", badge: "30M", kbps: 30_000 },
  custom: { label: "自定义", badge: "最高80M", kbps: 45_000 },
};

export const DEFAULT_REMOTE_PREFS: RemoteSessionPrefs = {
  fps: 120,
  quality_preset: "raw_30m",
  custom_bitrate_kbps: 45_000,
  display_mode: "primary",
  custom_width: 2480,
  custom_height: 1116,
  touch_mode: "direct",
  virtual_mouse_enabled: true,
  view_only: false,
  audio_enabled: true,
  prefer_hevc: true,
  clipboard_auto_sync: true,
  rail_dock: "auto_opposite",
  transport_pref: "auto",
};

export function sanitizeRemotePrefs(raw: Partial<RemoteSessionPrefs> | null | undefined): RemoteSessionPrefs {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawFps = Number(src.fps);
  const fps = (REMOTE_ALLOWED_FPS.includes(rawFps as 30 | 60 | 90 | 120 | 144)
    ? rawFps
    : DEFAULT_REMOTE_PREFS.fps) as 30 | 60 | 90 | 120 | 144;
  const preset: RemoteQualityPreset =
    src.quality_preset && src.quality_preset in QUALITY_PRESET_META
      ? src.quality_preset
      : DEFAULT_REMOTE_PREFS.quality_preset;
  const customBitrate = Number.isFinite(Number(src.custom_bitrate_kbps))
    ? Math.max(1_000, Math.min(80_000, Math.round(Number(src.custom_bitrate_kbps))))
    : DEFAULT_REMOTE_PREFS.custom_bitrate_kbps;
  const customW = Number.isFinite(Number(src.custom_width))
    ? Math.max(640, Math.min(7680, Math.round(Number(src.custom_width))))
    : DEFAULT_REMOTE_PREFS.custom_width;
  const customH = Number.isFinite(Number(src.custom_height))
    ? Math.max(360, Math.min(4320, Math.round(Number(src.custom_height))))
    : DEFAULT_REMOTE_PREFS.custom_height;

  return {
    fps,
    quality_preset: preset,
    custom_bitrate_kbps: customBitrate,
    display_mode:
      src.display_mode === "primary" ||
      src.display_mode === "virtual_20_9" ||
      src.display_mode === "virtual_custom"
        ? src.display_mode
        : DEFAULT_REMOTE_PREFS.display_mode,
    custom_width: customW,
    custom_height: customH,
    touch_mode: src.touch_mode === "trackpad" ? "trackpad" : "direct",
    virtual_mouse_enabled:
      typeof src.virtual_mouse_enabled === "boolean"
        ? src.virtual_mouse_enabled
        : DEFAULT_REMOTE_PREFS.virtual_mouse_enabled,
    view_only: typeof src.view_only === "boolean" ? src.view_only : false,
    audio_enabled: typeof src.audio_enabled === "boolean" ? src.audio_enabled : true,
    prefer_hevc: typeof src.prefer_hevc === "boolean" ? src.prefer_hevc : true,
    clipboard_auto_sync:
      typeof src.clipboard_auto_sync === "boolean" ? src.clipboard_auto_sync : true,
    rail_dock:
      src.rail_dock === "left" ||
      src.rail_dock === "right" ||
      src.rail_dock === "top" ||
      src.rail_dock === "floating" ||
      src.rail_dock === "auto_opposite"
        ? src.rail_dock
        : "auto_opposite",
    transport_pref:
      src.transport_pref === "lan" ||
      src.transport_pref === "p2p" ||
      src.transport_pref === "relay_443" ||
      src.transport_pref === "auto"
        ? src.transport_pref
        : "auto",
  };
}

export function loadRemotePrefs(): RemoteSessionPrefs {
  if (typeof localStorage === "undefined") return { ...DEFAULT_REMOTE_PREFS };
  try {
    const raw = localStorage.getItem(REMOTE_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_REMOTE_PREFS };
    return sanitizeRemotePrefs(JSON.parse(raw) as Partial<RemoteSessionPrefs>);
  } catch {
    return { ...DEFAULT_REMOTE_PREFS };
  }
}

export function saveRemotePrefs(prefs: RemoteSessionPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(REMOTE_PREFS_STORAGE_KEY, JSON.stringify(sanitizeRemotePrefs(prefs)));
  } catch {
    // ignore storage quota errors
  }
}

export function resolveEffectiveBitrateKbps(
  prefs: RemoteSessionPrefs,
  transport: RemoteTransportKind
): number {
  const requested =
    prefs.quality_preset === "custom"
      ? prefs.custom_bitrate_kbps
      : QUALITY_PRESET_META[prefs.quality_preset].kbps;
  if (transport === "relay_443") {
    const base = prefs.quality_preset === "auto" ? 10_000 : requested;
    return Math.max(1_000, Math.min(20_000, base));
  }
  if (transport === "p2p") {
    return Math.max(1_000, Math.min(25_000, requested));
  }
  return Math.max(1_000, Math.min(80_000, requested));
}

export function estimateBandwidthMbPerMin(bitrateKbps: number): number {
  if (!Number.isFinite(bitrateKbps) || bitrateKbps <= 0) return 0;
  return Math.max(1, Math.round((bitrateKbps * 60) / (8 * 1024)));
}

export function groupRemoteDevices(devices: RemoteDeviceCard[]): {
  online: RemoteDeviceCard[];
  offline: RemoteDeviceCard[];
} {
  const online: RemoteDeviceCard[] = [];
  const offline: RemoteDeviceCard[] = [];
  for (const d of devices) {
    if (d.online) online.push(d);
    else offline.push(d);
  }
  const byName = (a: RemoteDeviceCard, b: RemoteDeviceCard) => a.name.localeCompare(b.name, "zh-CN");
  online.sort(byName);
  offline.sort(byName);
  return { online, offline };
}
