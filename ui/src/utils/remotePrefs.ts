import type {
  DesktopRemoteWindowMode,
  NativeRemoteGesturePrefs,
  RemoteDeviceCard,
  RemoteDoubleTapDragMode,
  RemoteIdleAutoDisconnectMin,
  RemotePrivacyMode,
  RemotePrivacyPrefMode,
  RemoteQualityPreset,
  RemoteSessionPrefs,
  RemoteSingleFingerDragMode,
  RemoteTransportKind,
  RemoteWarmupResult,
} from "../api/remoteTypes";

const REMOTE_PREFS_STORAGE_KEY = "catlink.remote_prefs.v1";

export const REMOTE_ALLOWED_FPS: readonly (30 | 60 | 90 | 120 | 144)[] = [30, 60, 90, 120, 144];
export const REMOTE_ALLOWED_IDLE_AUTO_DISCONNECT_MIN: readonly RemoteIdleAutoDisconnectMin[] = [
  0, 5, 10, 15, 30,
];
export const REMOTE_BG_AUTO_DISCONNECT_MIN_SEC = 30;
export const REMOTE_BG_AUTO_DISCONNECT_MAX_SEC = 600;
export const REMOTE_BG_AUTO_DISCONNECT_DEFAULT_SEC = 60;
export const REMOTE_WARMUP_MAX_POLL_ATTEMPTS = 14;
export const REMOTE_WARMUP_POLL_INTERVAL_MS = 2_000;

export const QUALITY_PRESET_META: Record<
  RemoteQualityPreset,
  { label: string; badge: string; kbps: number }
> = {
  auto: { label: "自动", badge: "智能", kbps: 14_000 },
  smooth_2m: { label: "流畅", badge: "2M", kbps: 2_000 },
  hd_8m: { label: "高清", badge: "8M", kbps: 8_000 },
  uhd_14m: { label: "超清", badge: "14M", kbps: 14_000 },
  raw_30m: { label: "原画", badge: "30M", kbps: 30_000 },
  custom: { label: "自定义", badge: "1~80M", kbps: 45_000 },
};

export const CUSTOM_BITRATE_QUICK_STEPS_KBPS: readonly number[] = [
  1_000, 1_500, 2_000, 6_000, 12_000, 20_000, 45_000,
];

export function formatBitrateMbps(kbps: number): string {
  if (!Number.isFinite(kbps) || kbps <= 0) return "0";
  const mbps = kbps / 1000;
  const rounded = Math.round(mbps * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export const DEFAULT_REMOTE_PREFS: RemoteSessionPrefs = {
  fps: 120,
  quality_preset: "raw_30m",
  custom_bitrate_kbps: 45_000,
  display_mode: "primary",
  desktop_window_mode: "windowed",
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
  idle_auto_disconnect_min: 15,
  bg_auto_disconnect_sec: REMOTE_BG_AUTO_DISCONNECT_DEFAULT_SEC,
  privacy_mode: "none",
};

export function normalizeRemotePrivacyMode(raw: unknown): RemotePrivacyMode {
  if (raw === "virtual_exclusive" || raw === "capture_exempt_curtain") {
    return raw;
  }
  return "none";
}

export function normalizeRemotePrivacyPrefMode(raw: unknown): RemotePrivacyPrefMode {
  if (
    raw === "auto" ||
    raw === "virtual_exclusive" ||
    raw === "capture_exempt_curtain" ||
    raw === "none"
  ) {
    return raw;
  }
  return "none";
}

export function formatRemotePrivacyModeLabel(mode: RemotePrivacyMode | RemotePrivacyPrefMode | string | undefined): string {
  switch (mode) {
    case "auto":
      return "自动优选黑屏";
    case "virtual_exclusive":
      return "硬件真熄屏";
    case "capture_exempt_curtain":
      return "纯黑幕布";
    default:
      return "关闭";
  }
}

export function deviceSupportsVirtualExclusivePrivacy(
  device:
    | Pick<RemoteDeviceCard, "privacy_supported" | "privacy_modes" | "sudovda_installed" | "lockscreen_rescue">
    | null
    | undefined
): boolean {
  if (!device || device.lockscreen_rescue === true || device.privacy_supported === false) {
    return false;
  }
  if (Array.isArray(device.privacy_modes) && device.privacy_modes.length > 0) {
    return device.privacy_modes.includes("virtual_exclusive");
  }
  return Boolean(device.sudovda_installed);
}

export function deviceSupportsCurtainPrivacy(
  device: Pick<RemoteDeviceCard, "privacy_supported" | "privacy_modes" | "lockscreen_rescue"> | null | undefined
): boolean {
  if (!device || device.lockscreen_rescue === true || device.privacy_supported === false) {
    return false;
  }
  if (Array.isArray(device.privacy_modes) && device.privacy_modes.length > 0) {
    return device.privacy_modes.includes("capture_exempt_curtain");
  }
  return true;
}

/**
 * Resolves the effective privacy preference mode for a specific target device so a global
 * `virtual_exclusive` preference never triggers HTTP 409 on a host without SudoVDA.
 */
export function resolveEffectivePrivacyPrefMode(
  prefMode: RemotePrivacyPrefMode | string | undefined,
  device:
    | Pick<RemoteDeviceCard, "privacy_supported" | "privacy_modes" | "sudovda_installed" | "lockscreen_rescue">
    | null
    | undefined
): RemotePrivacyPrefMode {
  const norm = normalizeRemotePrivacyPrefMode(prefMode);
  if (norm === "none") return "none";
  if (!device || device.lockscreen_rescue === true || device.privacy_supported === false) {
    return "none";
  }
  const hasVirtual = deviceSupportsVirtualExclusivePrivacy(device);
  const hasCurtain = deviceSupportsCurtainPrivacy(device);
  if (!hasVirtual && !hasCurtain) return "none";
  if (norm === "virtual_exclusive" && !hasVirtual) {
    return hasCurtain ? "capture_exempt_curtain" : "none";
  }
  if (norm === "capture_exempt_curtain" && !hasCurtain) {
    return hasVirtual ? "virtual_exclusive" : "none";
  }
  return norm;
}

const PRIVACY_WARNING_CODE_MAP: Record<string, string> = {
  physical_display_active: "目标电脑物理屏已意外复亮，请注意屏幕隐私（可点击重试或切至纯黑幕布）",
  escaped_by_hotkey: "目标电脑已通过本地逃生热键退出隐私黑屏，实体屏幕已恢复显示",
  watchdog_timeout: "目标电脑隐私黑屏守护进程心跳超时，已自动恢复实体屏幕显示",
  curtain_exited: "目标电脑纯黑幕布进程已退出，实体屏幕已恢复显示",
  curtain_failed: "目标电脑未能创建纯黑幕布窗口，当前屏幕仍可见",
  sudovda_required: "目标电脑尚未安装虚拟显示器驱动（SudoVDA），无法启用硬件真熄屏",
  privacy_lost: "目标电脑隐私黑屏已失效，实体屏幕可能已恢复显示",
  privacy_config_failed: "目标电脑写入虚拟屏隐私配置失败，请重试或改用纯黑幕布",
  privacy_apply_failed: "目标电脑启用隐私黑屏失败，请重试或改用纯黑幕布",
  reconnect_required: "硬件真熄屏配置已更新，请断开并重新进入桌面生效",
};

export function isKnownPrivacyWarningCode(raw?: string | null): boolean {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return Boolean(clean && clean in PRIVACY_WARNING_CODE_MAP);
}

export function formatRemotePrivacyWarning(
  raw?: string | null,
  privacyLost = false
): string | null {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (clean) {
    const low = clean.toLowerCase();
    if (low in PRIVACY_WARNING_CODE_MAP) {
      return PRIVACY_WARNING_CODE_MAP[low];
    }
    return clean;
  }
  if (privacyLost) {
    return PRIVACY_WARNING_CODE_MAP.physical_display_active;
  }
  return null;
}

/**
 * Resolves a human-readable warning from a realtime `remote_privacy_state` event.
 * Benign lifecycle reasons (e.g. `session_stopped`, `disabled`, `idle_reclaimed`,
 * `enabled_virtual_exclusive`, `physical_display_dark`) MUST NOT trigger a downgrade/alert banner.
 */
export function resolveRemotePrivacyStateWarning(payload: {
  warning?: string | null;
  privacy_warning?: string | null;
  reason?: string | null;
  privacy_lost?: boolean;
}): string | null {
  const explicitWarning =
    (typeof payload.warning === "string" && payload.warning.trim()) ||
    (typeof payload.privacy_warning === "string" && payload.privacy_warning.trim()) ||
    null;
  const lost = Boolean(payload.privacy_lost);
  if (explicitWarning) {
    return formatRemotePrivacyWarning(explicitWarning, lost);
  }
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  if (lost) {
    return formatRemotePrivacyWarning(reason || null, true);
  }
  if (reason && isKnownPrivacyWarningCode(reason)) {
    return formatRemotePrivacyWarning(reason, false);
  }
  return null;
}

export function isCriticalPrivacyAlert(
  raw?: string | null,
  privacyLost = false
): boolean {
  if (privacyLost) return true;
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean) return false;
  const low = clean.toLowerCase();
  if (
    low === "physical_display_active" ||
    low === "escaped_by_hotkey" ||
    low === "watchdog_timeout" ||
    low === "curtain_exited" ||
    low === "curtain_failed" ||
    low === "privacy_lost"
  ) {
    return true;
  }
  return /复亮|失[效败]|中断|异常|意外|退出|热键|超时|仍可见/i.test(clean);
}

export function isValidIdleAutoDisconnectMin(raw: unknown): raw is RemoteIdleAutoDisconnectMin {
  return (
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    Number.isInteger(raw) &&
    REMOTE_ALLOWED_IDLE_AUTO_DISCONNECT_MIN.includes(raw as RemoteIdleAutoDisconnectMin)
  );
}

export function sanitizeIdleAutoDisconnectMin(raw: unknown): RemoteIdleAutoDisconnectMin {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    if (
      REMOTE_ALLOWED_IDLE_AUTO_DISCONNECT_MIN.includes(
        rounded as RemoteIdleAutoDisconnectMin
      )
    ) {
      return rounded as RemoteIdleAutoDisconnectMin;
    }
  }
  return DEFAULT_REMOTE_PREFS.idle_auto_disconnect_min;
}

export function sanitizeBgAutoDisconnectSec(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(
      REMOTE_BG_AUTO_DISCONNECT_MIN_SEC,
      Math.min(REMOTE_BG_AUTO_DISCONNECT_MAX_SEC, Math.round(raw))
    );
  }
  return DEFAULT_REMOTE_PREFS.bg_auto_disconnect_sec;
}

export function formatRemoteLaunchProgressLabel(elapsedSec: number): string {
  const sec = Number.isFinite(elapsedSec) ? Math.max(0, Math.floor(elapsedSec)) : 0;
  if (sec < 2) {
    return "正在连接电脑网关...";
  }
  if (sec < 8) {
    return `正在唤醒电脑高刷引擎 (${sec}s)...`;
  }
  return `首次冷启约需 10~15 秒，请稍候 (${sec}s)...`;
}

export function parseNativeRemoteGesturePrefs(raw: unknown): NativeRemoteGesturePrefs | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;

  const out: NativeRemoteGesturePrefs = {};
  let hasAnyField = false;

  if (obj.touch_mode === "direct" || obj.touch_mode === "trackpad") {
    out.touch_mode = obj.touch_mode;
    hasAnyField = true;
  }
  if (
    obj.single_finger_drag_mode === "pan_screen" ||
    obj.single_finger_drag_mode === "move_cursor" ||
    obj.single_finger_drag_mode === "left_drag"
  ) {
    out.single_finger_drag_mode = obj.single_finger_drag_mode;
    hasAnyField = true;
  }
  if (obj.double_tap_drag_mode === "left_hold_drag" || obj.double_tap_drag_mode === "off") {
    out.double_tap_drag_mode = obj.double_tap_drag_mode;
    hasAnyField = true;
  }
  if (typeof obj.auto_keyboard_on_input === "boolean") {
    out.auto_keyboard_on_input = obj.auto_keyboard_on_input;
    hasAnyField = true;
  }
  if (typeof obj.long_press_drag_enabled === "boolean") {
    out.long_press_drag_enabled = obj.long_press_drag_enabled;
    hasAnyField = true;
  }
  if (isValidIdleAutoDisconnectMin(obj.idle_auto_disconnect_min)) {
    out.idle_auto_disconnect_min = obj.idle_auto_disconnect_min;
    hasAnyField = true;
  }
  if (
    typeof obj.updated_at_ms === "number" &&
    Number.isFinite(obj.updated_at_ms) &&
    obj.updated_at_ms >= 0
  ) {
    out.updated_at_ms = Math.round(obj.updated_at_ms);
  }

  return hasAnyField ? out : null;
}

export function buildNativeRemoteGesturePrefsPayload(
  prefs: NativeRemoteGesturePrefs,
  nowMs = Date.now()
): Record<string, unknown> | null {
  const payload: Record<string, unknown> = {};
  if (prefs.touch_mode === "direct" || prefs.touch_mode === "trackpad") {
    payload.touch_mode = prefs.touch_mode;
  }
  if (
    prefs.single_finger_drag_mode === "pan_screen" ||
    prefs.single_finger_drag_mode === "move_cursor" ||
    prefs.single_finger_drag_mode === "left_drag"
  ) {
    payload.single_finger_drag_mode = prefs.single_finger_drag_mode;
  }
  if (prefs.double_tap_drag_mode === "left_hold_drag" || prefs.double_tap_drag_mode === "off") {
    payload.double_tap_drag_mode = prefs.double_tap_drag_mode;
  }
  if (typeof prefs.auto_keyboard_on_input === "boolean") {
    payload.auto_keyboard_on_input = prefs.auto_keyboard_on_input;
  }
  if (typeof prefs.long_press_drag_enabled === "boolean") {
    payload.long_press_drag_enabled = prefs.long_press_drag_enabled;
  }
  if (isValidIdleAutoDisconnectMin(prefs.idle_auto_disconnect_min)) {
    payload.idle_auto_disconnect_min = prefs.idle_auto_disconnect_min;
  }
  if (Object.keys(payload).length === 0) {
    return null;
  }
  payload.updated_at_ms =
    typeof prefs.updated_at_ms === "number" &&
    Number.isFinite(prefs.updated_at_ms) &&
    prefs.updated_at_ms > 0
      ? Math.round(prefs.updated_at_ms)
      : Math.round(nowMs);
  return payload;
}

export function normalizeRemoteWarmupResponse(
  raw: Record<string, unknown> | null | undefined,
  cancelRequested = false
): RemoteWarmupResult {
  const data = raw && typeof raw === "object" ? raw : {};
  const apolloObj =
    data.apollo && typeof data.apollo === "object" && data.apollo !== null
      ? (data.apollo as { running?: unknown; launching?: unknown; installed?: unknown })
      : null;
  const warmed = typeof data.warmed === "boolean" ? data.warmed : undefined;
  const alreadyRunning =
    typeof data.already_running === "boolean" ? data.already_running : undefined;
  const apolloInstalled =
    typeof data.apollo_installed === "boolean"
      ? data.apollo_installed
      : typeof apolloObj?.installed === "boolean"
        ? apolloObj.installed
        : undefined;
  const apolloRunning =
    typeof data.apollo_running === "boolean"
      ? data.apollo_running
      : typeof apolloObj?.running === "boolean"
        ? apolloObj.running
        : undefined;
  const launching =
    typeof data.launching === "boolean"
      ? data.launching
      : typeof apolloObj?.launching === "boolean"
        ? apolloObj.launching
        : undefined;
  const reason = typeof data.reason === "string" ? data.reason : undefined;
  const action = typeof data.action === "string" ? data.action : undefined;
  const cancelled =
    typeof data.cancelled === "boolean"
      ? data.cancelled
      : Boolean(cancelRequested) || action === "cancelled";

  const result: RemoteWarmupResult = {
    ok: true,
    supported: true,
    apollo_running: apolloRunning,
    launching,
    cancelled,
  };
  if (warmed !== undefined) result.warmed = warmed;
  if (alreadyRunning !== undefined) result.already_running = alreadyRunning;
  if (apolloInstalled !== undefined) result.apollo_installed = apolloInstalled;
  if (reason !== undefined) result.reason = reason;
  if (action !== undefined) result.action = action;
  return result;
}

export function isRemoteWarmupSkipped(res: RemoteWarmupResult): boolean {
  return res.warmed === false || res.apollo_installed === false;
}

export function isRemoteWarmupReady(res: RemoteWarmupResult): boolean {
  return (
    res.launching !== true &&
    (res.apollo_running === true ||
      res.already_running === true ||
      (res.warmed === true && res.launching === false))
  );
}

export function isUnsupportedWarmupStatus(
  status?: number,
  message?: string,
  errorCode?: string
): boolean {
  const normalizedCode = typeof errorCode === "string" ? errorCode.trim().toUpperCase() : "";
  if (normalizedCode === "DEVICE_NOT_FOUND") return false;
  if (
    typeof message === "string" &&
    /DEVICE_NOT_FOUND|Unknown remote device/i.test(message)
  ) {
    return false;
  }
  if (status === 404 || status === 405 || status === 501) return true;
  if (
    typeof message === "string" &&
    /404|405|501|NOT_FOUND|METHOD_NOT_ALLOWED|NOT_IMPLEMENTED/i.test(message)
  ) {
    return true;
  }
  return false;
}

export function formatRemoteMachineLabel(machineId?: string, displayName?: string): string {
  const explicit = typeof displayName === "string" ? displayName.trim() : "";
  if (explicit) return explicit;
  const clean = typeof machineId === "string" ? machineId.trim() : "";
  if (!clean) return "未连接";
  const lower = clean.toLowerCase();
  if (lower === "development") return "开发机";
  if (lower === "training") return "训练机";
  return clean;
}

export function resolveEffectiveRemoteDevices(
  remoteDevices: RemoteDeviceCard[],
  statusMachineId?: string | null,
  connected = false,
  onlinePeers?: ReadonlyArray<{ machine_id?: string; lockscreen_rescue?: boolean }> | null
): RemoteDeviceCard[] {
  if (remoteDevices.length > 0) return remoteDevices;
  const machineId = typeof statusMachineId === "string" ? statusMachineId.trim() : "";
  if (!machineId) return [];
  const lowerMid = machineId.toLowerCase();
  const isRescue = Boolean(
    onlinePeers?.some(
      (p) =>
        typeof p?.machine_id === "string" &&
        p.machine_id.trim().toLowerCase() === lowerMid &&
        p.lockscreen_rescue === true
    )
  );
  return [
    {
      device_id: machineId,
      machine_id: machineId,
      name: formatRemoteMachineLabel(machineId),
      platform: "windows",
      online: connected,
      apollo_running: false,
      ...(isRescue ? { lockscreen_rescue: true, privacy_supported: false } : {}),
      is_fallback: true,
    },
  ];
}

export function findEffectiveRemoteDevice(
  effectiveDevices: RemoteDeviceCard[],
  selectedDeviceId: string | null | undefined
): RemoteDeviceCard | null {
  if (!selectedDeviceId) return null;
  return (
    effectiveDevices.find((d) => d.device_id === selectedDeviceId) ||
    effectiveDevices.find((d) => d.machine_id === selectedDeviceId) ||
    null
  );
}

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
    desktop_window_mode: (
      src.desktop_window_mode === "windowed" ||
      src.desktop_window_mode === "borderless" ||
      src.desktop_window_mode === "fullscreen"
        ? src.desktop_window_mode
        : DEFAULT_REMOTE_PREFS.desktop_window_mode
    ) as DesktopRemoteWindowMode,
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
    idle_auto_disconnect_min: sanitizeIdleAutoDisconnectMin(src.idle_auto_disconnect_min),
    bg_auto_disconnect_sec: sanitizeBgAutoDisconnectSec(src.bg_auto_disconnect_sec),
    privacy_mode: normalizeRemotePrivacyPrefMode(src.privacy_mode),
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
  const byReadyThenName = (a: RemoteDeviceCard, b: RemoteDeviceCard) => {
    const aReady = a.remote_ready !== false && a.apollo_installed !== false ? 0 : 1;
    const bReady = b.remote_ready !== false && b.apollo_installed !== false ? 0 : 1;
    if (aReady !== bReady) return aReady - bReady;
    return a.name.localeCompare(b.name, "zh-CN");
  };
  online.sort(byReadyThenName);
  offline.sort(byReadyThenName);
  return { online, offline };
}

export function mapTransportForGateway(transport: RemoteTransportKind): "auto" | "lan" | "relay" {
  if (transport === "relay_443" || transport === "p2p") return "relay";
  if (transport === "lan" || transport === "auto") return transport;
  return "auto";
}

function defaultMachineDisplayName(machineId: string, hostname?: string, displayName?: string): string {
  const explicitDisplay = (displayName || "").trim();
  const host = (hostname || "").trim();
  if (explicitDisplay) {
    if (!host || explicitDisplay.toLowerCase().includes(host.toLowerCase())) {
      return explicitDisplay;
    }
    return `${explicitDisplay} · ${host}`;
  }
  const low = machineId.trim().toLowerCase();
  const prefix = low === "development" ? "开发机" : low === "training" ? "训练机" : machineId.trim();
  if (!host) return prefix || "我的电脑";
  if (!prefix || host.toLowerCase() === prefix.toLowerCase()) return host;
  return `${prefix} · ${host}`;
}

export function normalizeRemoteDeviceCard(raw: Record<string, unknown>): RemoteDeviceCard {
  const deviceId = String(raw.device_id || raw.machine_id || "dev_local").trim() || "dev_local";
  const machineId = String(raw.machine_id || deviceId).trim();
  const hostname = typeof raw.hostname === "string" ? raw.hostname.trim() : "";
  const displayName = typeof raw.display_name === "string" ? raw.display_name.trim() : "";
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

  const explicitRemoteReady =
    typeof raw.remote_ready === "boolean" ? raw.remote_ready : undefined;
  const apolloInstalled =
    typeof raw.apollo_installed === "boolean"
      ? raw.apollo_installed
      : explicitRemoteReady !== undefined
        ? explicitRemoteReady
        : true;
  const remoteReady = explicitRemoteReady !== undefined ? explicitRemoteReady : apolloInstalled;

  const rawPrivacyModes: RemotePrivacyMode[] = Array.isArray(raw.privacy_modes)
    ? Array.from(
        new Set(
          raw.privacy_modes
            .map((m) => normalizeRemotePrivacyMode(m))
            .filter((m): m is RemotePrivacyMode => m !== "none")
        )
      )
    : [];
  const isLockscreenRescue = raw.lockscreen_rescue === true;
  const privacySupported = isLockscreenRescue
    ? false
    : typeof raw.privacy_supported === "boolean"
      ? raw.privacy_supported
      : rawPrivacyModes.length > 0;
  const privacyActive = isLockscreenRescue ? false : Boolean(raw.privacy_active);
  const privacyMode = isLockscreenRescue ? "none" : normalizeRemotePrivacyMode(raw.privacy_mode);
  const rawPrivacyWarn =
    typeof raw.privacy_warning === "string" && raw.privacy_warning.trim()
      ? raw.privacy_warning.trim()
      : typeof raw.warning === "string" && raw.warning.trim()
        ? raw.warning.trim()
        : null;
  const privacyWarning = formatRemotePrivacyWarning(rawPrivacyWarn);

  return {
    device_id: deviceId,
    machine_id: machineId,
    peer_id: typeof raw.peer_id === "string" && raw.peer_id.trim() ? raw.peer_id.trim() : undefined,
    name: explicitName || defaultMachineDisplayName(machineId, hostname, displayName),
    display_name: displayName || undefined,
    platform: typeof raw.platform === "string" ? raw.platform : typeof raw.os === "string" ? raw.os : "windows",
    online: raw.online !== false,
    remote_ready: remoteReady,
    apollo_installed: apolloInstalled,
    apollo_running: Boolean(raw.apollo_running),
    uac_service_installed:
      typeof raw.uac_service_installed === "boolean" ? raw.uac_service_installed : undefined,
    lockscreen_rescue:
      typeof raw.lockscreen_rescue === "boolean" ? raw.lockscreen_rescue : undefined,
    prelogon_rescue_installed:
      typeof raw.prelogon_rescue_installed === "boolean"
        ? raw.prelogon_rescue_installed
        : undefined,
    sudovda_installed:
      typeof raw.sudovda_installed === "boolean" ? raw.sudovda_installed : undefined,
    privacy_supported: privacySupported,
    privacy_modes: rawPrivacyModes,
    privacy_active: privacyActive,
    privacy_mode: privacyMode,
    privacy_warning: privacyWarning,
    terminal_supported:
      typeof raw.terminal_supported === "boolean" ? raw.terminal_supported : undefined,
    exec_supported:
      typeof raw.exec_supported === "boolean" ? raw.exec_supported : undefined,
    ssh_supported:
      typeof raw.ssh_supported === "boolean" ? raw.ssh_supported : undefined,
    ssh_port:
      typeof raw.ssh_port === "number" && Number.isFinite(raw.ssh_port)
        ? raw.ssh_port
        : undefined,
    ssh_user:
      typeof raw.ssh_user === "string" && raw.ssh_user.trim() ? raw.ssh_user.trim() : undefined,
    os_shell:
      typeof raw.os_shell === "string" && raw.os_shell.trim() ? raw.os_shell.trim() : undefined,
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
    privacy_active: typeof raw.privacy_active === "boolean" ? raw.privacy_active : undefined,
    privacy_mode:
      typeof raw.privacy_mode === "string" ? normalizeRemotePrivacyMode(raw.privacy_mode) : undefined,
    privacy_warning: formatRemotePrivacyWarning(
      typeof raw.privacy_warning === "string"
        ? raw.privacy_warning
        : typeof raw.warning === "string"
          ? raw.warning
          : null
    ),
    recommended_app_name:
      typeof raw.recommended_app_name === "string" && raw.recommended_app_name.trim()
        ? raw.recommended_app_name.trim()
        : null,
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
