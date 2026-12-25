export type RemoteDisplayMode = "primary" | "virtual_20_9" | "virtual_custom";
export type DesktopRemoteWindowMode = "windowed" | "borderless" | "fullscreen";
export type RemotePrivacyMode = "none" | "virtual_exclusive" | "capture_exempt_curtain";
export type RemotePrivacyPrefMode = "none" | "auto" | "virtual_exclusive" | "capture_exempt_curtain";
export type RemoteTouchMode = "direct" | "trackpad";
export type RemoteSingleFingerDragMode = "pan_screen" | "move_cursor" | "left_drag";
export type RemoteDoubleTapDragMode = "left_hold_drag" | "off";
export type RemoteQualityPreset = "auto" | "smooth_2m" | "hd_8m" | "uhd_14m" | "raw_30m" | "custom";
export type RemoteTransportKind = "auto" | "lan" | "p2p" | "relay_443";
export type RemoteRailDockPref = "auto_opposite" | "left" | "right" | "top" | "floating";
export type RemoteIdleAutoDisconnectMin = 0 | 5 | 10 | 15 | 30;
export type RemoteWarmupState = "idle" | "warming" | "ready" | "unsupported";

export interface RemoteWarmupResult {
  ok: boolean;
  supported: boolean;
  warmed?: boolean;
  already_running?: boolean;
  apollo_installed?: boolean;
  apollo_running?: boolean;
  launching?: boolean;
  cancelled?: boolean;
  reason?: string;
  action?: string;
}

export interface RemoteDisplayInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  refresh_hz: number;
  primary?: boolean;
  scale_percent?: number;
  virtual?: boolean;
}

export interface RemoteActiveSessionSummary {
  session_id: string;
  started_at_ms: number;
  client_name?: string;
  display_mode?: RemoteDisplayMode;
  transport?: RemoteTransportKind;
}

export interface RemoteDeviceCard {
  device_id: string;
  machine_id: string;
  peer_id?: string;
  name: string;
  display_name?: string;
  platform?: "windows" | "linux" | "macos" | string;
  online: boolean;
  /** False when host is online for messaging/transfer only (zero GPU / no remote streaming daemon) */
  remote_ready?: boolean;
  apollo_installed?: boolean;
  apollo_running?: boolean;
  uac_service_installed?: boolean;
  /** True when the host is currently running the pre-logon lockscreen rescue daemon (Session 0) */
  lockscreen_rescue?: boolean;
  /** True when the host has the BootTrigger pre-logon rescue scheduled task installed */
  prelogon_rescue_installed?: boolean;
  sudovda_installed?: boolean;
  privacy_supported?: boolean;
  privacy_modes?: RemotePrivacyMode[];
  privacy_active?: boolean;
  privacy_mode?: RemotePrivacyMode;
  privacy_warning?: string | null;
  terminal_supported?: boolean;
  exec_supported?: boolean;
  ssh_supported?: boolean;
  ssh_port?: number;
  ssh_user?: string;
  os_shell?: string;
  apollo_https_port?: number;
  apollo_http_port?: number;
  paired?: boolean;
  gpu_name?: string;
  gpu_encoders?: string[];
  displays?: RemoteDisplayInfo[];
  active_session?: RemoteActiveSessionSummary | null;
  wallpaper_etag?: string | null;
  wallpaper_url?: string | null;
  wallpaper_b64?: string | null;
  lan_hosts?: string[];
  rtt_ms?: number | null;
  last_seen_ms?: number | null;
  /** True when synthesized locally from gateway status before /api/v1/remote/devices responds */
  is_fallback?: boolean;
}

export interface RemotePrepareRequest {
  device_id?: string;
  display_mode: RemoteDisplayMode;
  width?: number;
  height?: number;
  fps: number;
  bitrate_kbps: number;
  client_uuid?: string;
  client_name?: string;
  pin?: string;
  transport?: RemoteTransportKind;
  auto_spawn_relay_tunnel?: boolean;
  privacy_mode?: RemotePrivacyPrefMode;
}

export interface RemoteEndpointInfo {
  host: string;
  http_port: number;
  https_port: number;
  sni?: string;
  node_id?: string;
  cert_sha256?: string;
}

export interface RemoteRelayTunnelInfo {
  spawned: boolean;
  node_id?: string;
  port?: number;
  sni?: string;
  reason?: string;
}

export interface RemotePrepareResponse {
  session_id: string;
  ticket: string;
  device_id: string;
  host_name: string;
  apollo_http_port: number;
  apollo_https_port: number;
  paired: boolean;
  pin_accepted?: boolean;
  display_mode: RemoteDisplayMode;
  width: number;
  height: number;
  fps: number;
  bitrate_kbps: number;
  clipboard_supported?: boolean;
  privacy_active?: boolean;
  privacy_mode?: RemotePrivacyMode;
  privacy_warning?: string | null;
  recommended_app_name?: string | null;
  lan_endpoints?: RemoteEndpointInfo[];
  relay_endpoints?: RemoteEndpointInfo[];
  relay_tunnel?: RemoteRelayTunnelInfo | null;
}

export interface RemoteClipboardPayload {
  text: string;
  sha256?: string;
  seq?: number;
  origin_device_id?: string;
  updated_at_ms?: number;
}

export interface RemoteSessionPrefs {
  fps: 30 | 60 | 90 | 120 | 144;
  quality_preset: RemoteQualityPreset;
  custom_bitrate_kbps: number;
  display_mode: RemoteDisplayMode;
  desktop_window_mode?: DesktopRemoteWindowMode;
  custom_width: number;
  custom_height: number;
  touch_mode: RemoteTouchMode;
  single_finger_drag_mode: RemoteSingleFingerDragMode;
  double_tap_drag_mode: RemoteDoubleTapDragMode;
  auto_keyboard_on_input: boolean;
  long_press_drag_enabled: boolean;
  virtual_mouse_enabled: boolean;
  view_only: boolean;
  audio_enabled: boolean;
  prefer_hevc: boolean;
  clipboard_auto_sync: boolean;
  rail_dock: RemoteRailDockPref;
  transport_pref: RemoteTransportKind;
  idle_auto_disconnect_min: RemoteIdleAutoDisconnectMin;
  bg_auto_disconnect_sec: number;
  privacy_mode: RemotePrivacyPrefMode;
}

export interface RemotePrivacyToggleResult {
  ok: boolean;
  supported: boolean;
  device_id?: string;
  privacy_active: boolean;
  privacy_mode: RemotePrivacyMode;
  privacy_warning?: string | null;
  error?: string;
}

export interface RemotePrivacyStateEvent {
  device_id: string;
  privacy_active: boolean;
  privacy_mode: RemotePrivacyMode;
  privacy_lost?: boolean;
  reason?: string;
  warning?: string | null;
  ts?: number;
}

export interface NativeRemoteGesturePrefs {
  touch_mode?: RemoteTouchMode;
  single_finger_drag_mode?: RemoteSingleFingerDragMode;
  double_tap_drag_mode?: RemoteDoubleTapDragMode;
  auto_keyboard_on_input?: boolean;
  long_press_drag_enabled?: boolean;
  idle_auto_disconnect_min?: RemoteIdleAutoDisconnectMin;
  updated_at_ms?: number;
}

export interface RemoteLaunchPayload {
  device_id: string;
  device_name: string;
  host_address: string;
  https_port: number;
  http_port: number;
  session_id: string;
  ticket: string;
  transport: RemoteTransportKind;
  display_mode: RemoteDisplayMode;
  width: number;
  height: number;
  primary_width: number;
  primary_height: number;
  fps: number;
  bitrate_kbps: number;
  prefer_hevc: boolean;
  audio_enabled: boolean;
  view_only: boolean;
  touch_mode: RemoteTouchMode;
  single_finger_drag_mode: RemoteSingleFingerDragMode;
  double_tap_drag_mode: RemoteDoubleTapDragMode;
  auto_keyboard_on_input: boolean;
  long_press_drag_enabled: boolean;
  gesture_prefs_updated_at_ms?: number;
  virtual_mouse_enabled: boolean;
  clipboard_auto_sync: boolean;
  rail_dock: RemoteRailDockPref;
  idle_auto_disconnect_min: RemoteIdleAutoDisconnectMin;
  bg_auto_disconnect_sec: number;
  relay_host: string;
  relay_port: number;
  relay_sni: string;
  relay_cert_sha256: string;
  relay_node_id: string;
  privacy_supported?: boolean;
  privacy_active?: boolean;
  privacy_mode?: RemotePrivacyMode;
  privacy_modes?: RemotePrivacyMode[];
  recommended_app_name?: string | null;
}

export type AndroidRemoteLaunchSpec = RemoteLaunchPayload;

export interface DesktopRemoteRuntimeStatus {
  installed: boolean;
  version: string;
  install_dir: string;
  exe_path: string;
  expected_sha256: string;
  active_session_id?: string | null;
  active_device_id?: string | null;
  active_device_name?: string | null;
  active_transport?: string | null;
  running: boolean;
}

export interface DesktopRemoteLaunchSpec {
  device_id: string;
  device_name: string;
  host_address: string;
  lan_hosts?: string[];
  https_port: number;
  http_port: number;
  session_id: string;
  ticket: string;
  transport: RemoteTransportKind;
  display_mode: RemoteDisplayMode;
  window_mode: DesktopRemoteWindowMode;
  width: number;
  height: number;
  fps: number;
  bitrate_kbps: number;
  prefer_hevc: boolean;
  audio_enabled: boolean;
  view_only: boolean;
  relay_host: string;
  relay_port: number;
  relay_sni: string;
  relay_cert_sha256: string;
  relay_node_id: string;
  gateway_base_url: string;
  gateway_token: string;
  mirror_prefix?: string;
  theme_mode?: "light" | "warm-dark" | "midnight-blue";
  privacy_supported?: boolean;
  privacy_active?: boolean;
  privacy_mode?: RemotePrivacyMode;
  privacy_warning?: string | null;
  recommended_app_name?: string | null;
}

export interface DesktopRemoteToolbarState {
  device_id: string;
  device_name: string;
  transport: string;
  theme_mode: "light" | "warm-dark" | "midnight-blue";
  maximized: boolean;
  fullscreen: boolean;
  pinned: boolean;
  privacy_supported: boolean;
  privacy_active: boolean;
  privacy_mode: RemotePrivacyMode | string;
  privacy_warning?: string | null;
}

export interface DesktopRemoteEvent {
  phase:
    | "downloading"
    | "verifying"
    | "extracting"
    | "tunnel_connecting"
    | "pairing"
    | "launching"
    | "connected"
    | "exited"
    | "error";
  percent?: number;
  message?: string;
  device_id?: string;
  session_id?: string;
  transport?: string;
  exit_code?: number | null;
}

export type RemoteTerminalTransportMode = "ws" | "poll";

export interface RemoteTerminalOpenRequest {
  device_id: string;
  cols?: number;
  rows?: number;
  shell?: string;
}

export interface RemoteTerminalOpenResponse {
  ok: boolean;
  supported: boolean;
  session_id: string;
  device_id: string;
  cols: number;
  rows: number;
  transport: RemoteTerminalTransportMode;
  ws_path?: string | null;
  os_shell?: string | null;
  created_at_ms?: number;
  error?: string;
}

export interface RemoteTerminalOutputChunk {
  seq: number;
  data: string;
  ts_ms?: number;
}

export interface RemoteTerminalPollResponse {
  ok: boolean;
  supported: boolean;
  session_id: string;
  chunks: RemoteTerminalOutputChunk[];
  next_seq: number;
  closed: boolean;
  exit_code?: number | null;
  reason?: string | null;
  error?: string;
}
