import type {
  RemoteDeviceCard,
  RemoteDoubleTapDragMode,
  RemoteQualityPreset,
  RemoteSessionPrefs,
  RemoteSingleFingerDragMode,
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
  single_finger_drag_mode: "pan_screen",
  double_tap_drag_mode: "left_hold_drag",
  auto_keyboard_on_input: true,
  long_press_drag_enabled: true,
  virtual_mouse_enabled: true,
  view_only: false,
  audio_enabled: true,
  prefer_hevc: true,
  clipboard_auto_sync: true,
  rail_dock: "auto_opposite",
  transport_pref: "auto",
};

function sanitizeSingleFingerDragMode(raw: unknown): RemoteSingleFingerDragMode {
  if (raw === "pan_screen" || raw === "move_cursor" || raw === "left_drag") {
    return raw;
  }
  return DEFAULT_REMOTE_PREFS.single_finger_drag_mode;
}

function sanitizeDoubleTapDragMode(raw: unknown): RemoteDoubleTapDragMode {
  if (raw === "left_hold_drag" || raw === "off") {
    return raw;
  }
  return DEFAULT_REMOTE_PREFS.double_tap_drag_mode;
}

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
    ? Math.max(480, Math.min(4320, Math.round(Number(src.custom_height))))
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
    single_finger_drag_mode: sanitizeSingleFingerDragMode(src.single_finger_drag_mode),
    double_tap_drag_mode: sanitizeDoubleTapDragMode(src.double_tap_drag_mode),
    auto_keyboard_on_input:
      typeof src.auto_keyboard_on_input === "boolean"
        ? src.auto_keyboard_on_input
        : DEFAULT_REMOTE_PREFS.auto_keyboard_on_input,
    long_press_drag_enabled:
      typeof src.long_press_drag_enabled === "boolean"
        ? src.long_press_drag_enabled
        : DEFAULT_REMOTE_PREFS.long_press_drag_enabled,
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

export function mapTransportForGateway(transport: RemoteTransportKind): "auto" | "lan" | "relay" {
  if (transport === "relay_443" || transport === "p2p") return "relay";
  if (transport === "lan" || transport === "auto") return transport;
  return "auto";
}

function defaultMachineDisplayName(machineId: string, hostname?: string): string {
  const prefix = machineId === "development" ? "开发机" : machineId === "training" ? "训练机" : machineId;
  const host = (hostname || "").trim();
  if (!host) return prefix || "我的电脑";
  if (!prefix || host.toLowerCase() === prefix.toLowerCase()) return host;
  return `${prefix} · ${host}`;
}

export function normalizeRemoteDeviceCard(raw: Record<string, unknown>): RemoteDeviceCard {
  const deviceId = String(raw.device_id || raw.machine_id || "dev_local").trim() || "dev_local";
  const machineId = String(raw.machine_id || deviceId).trim();
  const hostname = typeof raw.hostname === "string" ? raw.hostname.trim() : "";
  const explicitName = typeof raw.name === "string" ? raw.name.trim() : "";
  const gpus = Array.isArray(raw.gpus)
    ? raw.gpus
        .map((g) => (typeof g === "string" ? g.trim() : ""))
        .filter((g) => Boolean(g) && !/virtual\s+display\s+adapter/i.test(g))
    : [];
  const apolloPorts =
    raw.apollo_ports && typeof raw.apollo_ports === "object"
      ? (raw.apollo_ports as { http?: number; https?: number })
      : null;
  const activeList = Array.isArray(raw.active_sessions)
    ? (raw.active_sessions as Array<Record<string, unknown>>)
    : [];
  const firstActive =
    raw.active_session && typeof raw.active_session === "object"
      ? (raw.active_session as Record<string, unknown>)
      : activeList[0] || null;

  const lanHostsRaw = Array.isArray(raw.lan_hosts)
    ? raw.lan_hosts
    : Array.isArray(raw.lan_ips)
      ? raw.lan_ips
      : [];

  return {
    device_id: deviceId,
    machine_id: machineId,
    name: explicitName || defaultMachineDisplayName(machineId, hostname),
    platform: typeof raw.platform === "string" ? raw.platform : typeof raw.os === "string" ? raw.os : "windows",
    online: raw.online !== false,
    apollo_installed: Boolean(raw.apollo_installed ?? raw.remote_ready),
    apollo_running: Boolean(raw.apollo_running),
    apollo_http_port:
      typeof raw.apollo_http_port === "number"
        ? raw.apollo_http_port
        : typeof apolloPorts?.http === "number"
          ? apolloPorts.http
          : 47989,
    apollo_https_port:
      typeof raw.apollo_https_port === "number"
        ? raw.apollo_https_port
        : typeof apolloPorts?.https === "number"
          ? apolloPorts.https
          : 47984,
    paired: typeof raw.paired === "boolean" ? raw.paired : undefined,
    gpu_name:
      typeof raw.gpu_name === "string" && raw.gpu_name.trim()
        ? raw.gpu_name.trim()
        : gpus.length > 0
          ? gpus.join(" / ")
          : undefined,
    gpu_encoders: Array.isArray(raw.gpu_encoders)
      ? raw.gpu_encoders.map((e) => String(e)).filter(Boolean)
      : undefined,
    displays: Array.isArray(raw.displays) ? (raw.displays as RemoteDeviceCard["displays"]) : undefined,
    active_session: firstActive
      ? {
          session_id: String(firstActive.session_id || ""),
          started_at_ms: Number(firstActive.started_at_ms ?? firstActive.created_at_ms ?? Date.now()),
          client_name: typeof firstActive.client_name === "string" ? firstActive.client_name : undefined,
          display_mode: firstActive.display_mode as RemoteDeviceCard["active_session"] extends {
            display_mode?: infer T;
          }
            ? T
            : undefined,
        }
      : null,
    wallpaper_etag: typeof raw.wallpaper_etag === "string" ? raw.wallpaper_etag : null,
    wallpaper_url: typeof raw.wallpaper_url === "string" ? raw.wallpaper_url : null,
    wallpaper_b64:
      typeof raw.wallpaper_b64 === "string"
        ? raw.wallpaper_b64
        : typeof raw.wallpaper_thumb_b64 === "string"
          ? raw.wallpaper_thumb_b64
          : null,
    lan_hosts: lanHostsRaw.map((ip) => String(ip).trim()).filter(Boolean),
    rtt_ms: typeof raw.rtt_ms === "number" ? raw.rtt_ms : null,
    last_seen_ms: typeof raw.last_seen_ms === "number" ? raw.last_seen_ms : null,
  };
}

export function normalizeRemotePrepareResponse(raw: Record<string, unknown>): import("../api/remoteTypes").RemotePrepareResponse {
  const apollo = (raw.apollo && typeof raw.apollo === "object" ? raw.apollo : {}) as {
    ports?: { http?: number; https?: number };
  };
  const pairing = (raw.pairing && typeof raw.pairing === "object" ? raw.pairing : {}) as {
    paired?: boolean;
    auto_paired?: boolean;
  };
  const endpoints = (raw.endpoints && typeof raw.endpoints === "object" ? raw.endpoints : {}) as {
    lan?: Array<{ host?: string; ports?: { http?: number; https?: number }; http_port?: number; https_port?: number }>;
    relay?: {
      sni?: string;
      nodes?: Array<{ node_id?: string; host?: string; port?: number; sni?: string; cert_sha256?: string }>;
    };
  };

  const apolloHttpPort = Number(raw.apollo_http_port ?? apollo.ports?.http ?? 47989) || 47989;
  const apolloHttpsPort = Number(raw.apollo_https_port ?? apollo.ports?.https ?? 47984) || 47984;

  const lanEndpoints = Array.isArray(raw.lan_endpoints)
    ? (raw.lan_endpoints as import("../api/remoteTypes").RemoteEndpointInfo[])
    : Array.isArray(endpoints.lan)
      ? endpoints.lan
          .filter((e) => typeof e?.host === "string" && e.host.trim().length > 0)
          .map((e) => ({
            host: String(e.host).trim(),
            http_port: Number(e.http_port ?? e.ports?.http ?? apolloHttpPort) || apolloHttpPort,
            https_port: Number(e.https_port ?? e.ports?.https ?? apolloHttpsPort) || apolloHttpsPort,
          }))
      : [];

  const relaySniDefault = typeof endpoints.relay?.sni === "string" ? endpoints.relay.sni : "catremote-v1.internal";
  const relayEndpoints = Array.isArray(raw.relay_endpoints)
    ? (raw.relay_endpoints as import("../api/remoteTypes").RemoteEndpointInfo[])
    : Array.isArray(endpoints.relay?.nodes)
      ? endpoints.relay.nodes
          .filter((n) => typeof n?.host === "string" && n.host.trim().length > 0)
          .map((n) => ({
            host: String(n.host).trim(),
            http_port: Number(n.port ?? 443) || 443,
            https_port: Number(n.port ?? 443) || 443,
            sni: typeof n.sni === "string" && n.sni.trim() ? n.sni.trim() : relaySniDefault,
            node_id: typeof n.node_id === "string" ? n.node_id : undefined,
            cert_sha256:
              typeof n.cert_sha256 === "string" && n.cert_sha256.trim()
                ? n.cert_sha256.trim().toLowerCase()
                : undefined,
          }))
      : [];

  const rawRelayTunnel =
    raw.relay_tunnel && typeof raw.relay_tunnel === "object"
      ? (raw.relay_tunnel as { spawned?: boolean; node_id?: string; port?: number; sni?: string; reason?: string })
      : null;

  return {
    session_id: String(raw.session_id || ""),
    ticket: String(raw.ticket || ""),
    device_id: String(raw.device_id || "dev_local"),
    host_name: String(raw.host_name || raw.hostname || ""),
    apollo_http_port: apolloHttpPort,
    apollo_https_port: apolloHttpsPort,
    paired: Boolean(raw.paired ?? pairing.paired),
    pin_accepted: typeof raw.pin_accepted === "boolean" ? raw.pin_accepted : pairing.auto_paired,
    display_mode: (raw.display_mode as import("../api/remoteTypes").RemoteDisplayMode) || "primary",
    width: Number(raw.width || 0),
    height: Number(raw.height || 0),
    fps: Number(raw.fps || 120),
    bitrate_kbps: Number(raw.bitrate_kbps || 30_000),
    clipboard_supported: raw.clipboard_supported !== false,
    lan_endpoints: lanEndpoints,
    relay_endpoints: relayEndpoints,
    relay_tunnel: rawRelayTunnel
      ? {
          spawned: Boolean(rawRelayTunnel.spawned),
          node_id: typeof rawRelayTunnel.node_id === "string" ? rawRelayTunnel.node_id : undefined,
          port: typeof rawRelayTunnel.port === "number" ? rawRelayTunnel.port : undefined,
          sni: typeof rawRelayTunnel.sni === "string" ? rawRelayTunnel.sni : undefined,
          reason: typeof rawRelayTunnel.reason === "string" ? rawRelayTunnel.reason : undefined,
        }
      : null,
  };
}
