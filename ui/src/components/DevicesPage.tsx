import { useEffect, useMemo, useState } from "react";
import { registerCatLinkBackHandler } from "../api/platform";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Cpu,
  EyeOff,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wifi,
} from "lucide-react";
import type { GatewayStatusSnapshot } from "../api/types";
import type {
  DesktopRemoteEvent,
  RemoteDeviceCard,
  RemotePrivacyPrefMode,
  RemoteSessionPrefs,
  RemoteWarmupState,
} from "../api/remoteTypes";
import { formatBytes } from "../utils/themeSchedule";
import {
  findEffectiveRemoteDevice,
  formatRemoteMachineLabel,
  groupRemoteDevices,
  loadRemotePrefs,
  resolveEffectiveRemoteDevices,
  sanitizeRemotePrefs,
  saveRemotePrefs,
} from "../utils/remotePrefs";
import { isDeviceRemoteExplicitlyDisabled, isDeviceRemoteReady } from "../utils/multiMachineSync";
import { canDeviceOpenTerminal } from "../utils/remoteTerminal";
import { partitionDevicesForPlatform } from "../utils/profileSyncGuard";
import {
  countExpectedOtherOnlineMachines,
  deriveDevicesEmptyBannerState,
} from "../utils/remoteDeviceList";
import { MOBILE_FLOATING_NAV_SAFE_PB_CLASS } from "../utils/navigationStack";
import { DeviceDetailPanel } from "./DeviceDetailPanel";

interface DevicesPageProps {
  connected: boolean;
  platform?: "tauri" | "android" | "web";
  status: GatewayStatusSnapshot | null;
  onlineMachines?: readonly string[];
  onSyncNow: () => Promise<void>;
  remoteDevices?: RemoteDeviceCard[];
  remoteDevicesLoading?: boolean;
  remoteDevicesSupported?: boolean;
  remoteDevicesError?: string | null;
  onRetryFetchDevices?: () => Promise<void> | void;
  remoteBusy?: boolean;
  remoteLaunchElapsedSec?: number;
  remoteWarmupState?: RemoteWarmupState;
  desktopRemoteEvent?: DesktopRemoteEvent | null;
  desktopRemoteRunning?: boolean;
  desktopRemoteActiveDeviceId?: string | null;
  remoteReleasingByDevice?: Record<string, boolean>;
  remoteReleaseNoticeByDevice?: Record<string, string>;
  remotePrivacyTogglingByDevice?: Record<string, boolean>;
  remotePrivacyAlertByDevice?: Record<string, string>;
  remoteError?: string | null;
  selectedDeviceId?: string | null;
  onSelectDevice?: (deviceId: string | null) => void;
  remotePrefs?: RemoteSessionPrefs;
  onChangeRemotePrefs?: (patch: Partial<RemoteSessionPrefs>) => void;
  resolveWallpaperUrl?: (device: RemoteDeviceCard) => string | null;
  onLaunchRemoteDesktop?: (
    device: RemoteDeviceCard,
    prefs: RemoteSessionPrefs,
    override?: { viewOnly?: boolean }
  ) => Promise<void> | void;
  onCancelRemoteLaunch?: () => void;
  onStopRemoteSession?: (device: RemoteDeviceCard) => Promise<void> | void;
  onToggleRemotePrivacy?: (
    device: RemoteDeviceCard,
    enabled: boolean,
    mode?: RemotePrivacyPrefMode
  ) => Promise<void> | void;
  onDismissRemotePrivacyAlert?: (deviceId: string) => void;
  onOpenRemoteTerminal?: (device: RemoteDeviceCard) => void;
  onOpenTransferAssistant?: () => void;
  prelogonRescueInstalled?: boolean | null;
}

function formatNodeState(state: string): string {
  switch (state) {
    case "ACTIVE":
      return "在线";
    case "DRAINING":
      return "排空中";
    case "IDLE":
      return "待命";
    case "JOINING":
      return "接入中";
    case "RETIRED":
      return "已退场";
    default:
      return state;
  }
}

export function DevicesPage({
  connected,
  platform = "web",
  status,
  onlineMachines,
  onSyncNow,
  remoteDevices = [],
  remoteDevicesLoading = false,
  remoteDevicesSupported = true,
  remoteDevicesError = null,
  onRetryFetchDevices,
  remoteBusy = false,
  remoteLaunchElapsedSec = 0,
  remoteWarmupState = "idle",
  desktopRemoteEvent = null,
  desktopRemoteRunning = false,
  desktopRemoteActiveDeviceId = null,
  remoteReleasingByDevice = {},
  remoteReleaseNoticeByDevice = {},
  remotePrivacyTogglingByDevice = {},
  remotePrivacyAlertByDevice = {},
  remoteError = null,
  selectedDeviceId: controlledDeviceId,
  onSelectDevice,
  remotePrefs: controlledRemotePrefs,
  onChangeRemotePrefs,
  resolveWallpaperUrl,
  onLaunchRemoteDesktop,
  onCancelRemoteLaunch,
  onStopRemoteSession,
  onToggleRemotePrivacy,
  onDismissRemotePrivacyAlert,
  onOpenRemoteTerminal,
  onOpenTransferAssistant,
  prelogonRescueInstalled = null,
}: DevicesPageProps) {
  const [uncontrolledDeviceId, setUncontrolledDeviceId] = useState<string | null>(null);
  const selectedDeviceId = controlledDeviceId !== undefined ? controlledDeviceId : uncontrolledDeviceId;
  const setSelectedDeviceId = (nextId: string | null) => {
    if (onSelectDevice) {
      onSelectDevice(nextId);
    }
    if (controlledDeviceId === undefined) {
      setUncontrolledDeviceId(nextId);
    }
  };
  const [showOnline, setShowOnline] = useState(true);
  const [showOffline, setShowOffline] = useState(true);
  const [showTopology, setShowTopology] = useState(false);
  const [uncontrolledRemotePrefs, setUncontrolledRemotePrefs] = useState<RemoteSessionPrefs>(() =>
    loadRemotePrefs()
  );
  const remotePrefs = controlledRemotePrefs ?? uncontrolledRemotePrefs;

  const effectiveDevices = useMemo<RemoteDeviceCard[]>(
    () =>
      resolveEffectiveRemoteDevices(
        remoteDevices,
        status?.machine_id,
        connected,
        status?.online_peers
      ),
    [remoteDevices, status?.machine_id, connected, status?.online_peers]
  );

  const { remoteTargets, localHost } = useMemo(
    () =>
      partitionDevicesForPlatform(effectiveDevices, {
        platform,
        localMachineId: status?.machine_id,
        localPeerId: status?.peer_id,
      }),
    [effectiveDevices, platform, status?.machine_id, status?.peer_id]
  );

  const grouped = useMemo(() => groupRemoteDevices(remoteTargets), [remoteTargets]);
  const expectedOtherOnlineCount = useMemo(
    () =>
      connected
        ? countExpectedOtherOnlineMachines(onlineMachines ?? status?.online_machines, {
            platform,
            localMachineId: status?.machine_id,
          })
        : 0,
    [connected, onlineMachines, status?.online_machines, platform, status?.machine_id]
  );
  const emptyBannerState = useMemo(
    () =>
      deriveDevicesEmptyBannerState({
        connected,
        supported: remoteDevicesSupported,
        loading: remoteDevicesLoading,
        loadError: remoteDevicesError,
        hasLocalHost: Boolean(localHost),
        expectedOtherOnlineCount,
      }),
    [
      connected,
      remoteDevicesSupported,
      remoteDevicesLoading,
      remoteDevicesError,
      localHost,
      expectedOtherOnlineCount,
    ]
  );
  const selectedDevice = useMemo(
    () => findEffectiveRemoteDevice(remoteTargets, selectedDeviceId),
    [remoteTargets, selectedDeviceId]
  );

  const topologyVisible = showTopology && !selectedDevice;
  useEffect(() => {
    if (!topologyVisible) return;
    return registerCatLinkBackHandler(() => {
      setShowTopology(false);
      return true;
    }, 10);
  }, [topologyVisible]);

  const handleUpdatePrefs = (patch: Partial<RemoteSessionPrefs>) => {
    if (onChangeRemotePrefs) {
      onChangeRemotePrefs(patch);
      return;
    }
    setUncontrolledRemotePrefs((prev) => {
      const next = sanitizeRemotePrefs({ ...prev, ...patch });
      saveRemotePrefs(next);
      return next;
    });
  };

  if (selectedDevice) {
    const wpSrc =
      selectedDevice.lockscreen_rescue || selectedDevice.is_fallback
        ? null
        : (selectedDevice.wallpaper_b64 ? `data:image/webp;base64,${selectedDevice.wallpaper_b64}` : null) ||
          resolveWallpaperUrl?.(selectedDevice) ||
          null;
    return (
      <main
        className={`catlink-mobile-page-fade flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-4 md:px-6 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-6`}
        style={{ paddingTop: "calc(14px + var(--safe-top))" }}
      >
        <DeviceDetailPanel
          device={selectedDevice}
          platform={platform}
          prefs={remotePrefs}
          busy={remoteBusy}
          loadingDevices={remoteDevicesLoading}
          launchElapsedSec={remoteLaunchElapsedSec}
          warmupState={remoteWarmupState}
          desktopRemoteEvent={desktopRemoteEvent}
          desktopRemoteRunning={desktopRemoteRunning}
          desktopRemoteActiveDeviceId={desktopRemoteActiveDeviceId}
          releasing={Boolean(remoteReleasingByDevice[selectedDevice.device_id])}
          releaseNotice={remoteReleaseNoticeByDevice[selectedDevice.device_id] ?? null}
          privacyToggling={Boolean(remotePrivacyTogglingByDevice[selectedDevice.device_id])}
          privacyAlert={remotePrivacyAlertByDevice[selectedDevice.device_id] ?? null}
          error={remoteError}
          wallpaperSrc={wpSrc}
          onBack={() => setSelectedDeviceId(null)}
          onChangePrefs={handleUpdatePrefs}
          onLaunchDesktop={(dev, override) =>
            onLaunchRemoteDesktop?.(dev, remotePrefs, override)
          }
          onCancelLaunch={onCancelRemoteLaunch}
          onStopSession={onStopRemoteSession}
          onTogglePrivacy={onToggleRemotePrivacy}
          onDismissPrivacyAlert={
            onDismissRemotePrivacyAlert
              ? () => onDismissRemotePrivacyAlert(selectedDevice.device_id)
              : undefined
          }
          onOpenRemoteTerminal={onOpenRemoteTerminal}
          onOpenTransferAssistant={onOpenTransferAssistant}
        />
      </main>
    );
  }

  const renderDeviceCard = (dev: RemoteDeviceCard) => {
    const primaryDisp = dev.displays?.find((d) => d.primary) || dev.displays?.[0];
    const isLockscreenRescue = Boolean(dev.lockscreen_rescue);
    const remoteReady = isDeviceRemoteReady(dev);
    const remoteDisabled = isDeviceRemoteExplicitlyDisabled(dev, remoteDevicesLoading);
    const wpSrc =
      isLockscreenRescue || dev.is_fallback
        ? null
        : (dev.wallpaper_b64 ? `data:image/webp;base64,${dev.wallpaper_b64}` : null) ||
          (!remoteDisabled ? resolveWallpaperUrl?.(dev) || null : null);
    const fallbackBg = isLockscreenRescue
      ? "linear-gradient(135deg, rgba(14,116,144,0.72), rgba(30,64,175,0.78))"
      : dev.online
        ? "linear-gradient(135deg, rgba(56,189,248,0.48), rgba(129,140,248,0.52))"
        : "linear-gradient(135deg, rgba(100,116,139,0.35), rgba(71,85,105,0.42))";
    const canOpenTerminal = Boolean(onOpenRemoteTerminal && canDeviceOpenTerminal(dev));
    return (
      <div
        key={dev.device_id}
        className="glass-panel w-full rounded-[22px] p-3 flex items-center gap-2.5"
      >
        <button
          type="button"
          onClick={() => setSelectedDeviceId(dev.device_id)}
          className="spring-btn flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer rounded-2xl"
        >
          <div
            className="relative w-[96px] sm:w-[112px] h-[62px] sm:h-[66px] rounded-2xl overflow-hidden shrink-0"
            style={{
              background: wpSrc ? `url("${wpSrc}") center/cover no-repeat, ${fallbackBg}` : fallbackBg,
              border: "1px solid var(--border-subtle)",
            }}
          >
            {!wpSrc ? (
              isLockscreenRescue ? (
                <ShieldCheck className="w-5 h-5 absolute bottom-2 right-2.5 text-amber-200/90 pointer-events-none" />
              ) : (
                <Monitor className="w-5 h-5 absolute bottom-2 right-2.5 text-white/75 pointer-events-none" />
              )
            ) : null}
            <span
              className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold flex items-center gap-1 backdrop-blur-md"
              style={{
                background: dev.online ? "rgba(15, 23, 42, 0.62)" : "rgba(15, 23, 42, 0.55)",
                color: dev.online ? "#4ade80" : "#cbd5e1",
              }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: dev.online ? "#4ade80" : "#94a3b8" }}
              />
              {dev.online ? "在线" : "离线"}
            </span>
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-bold text-[14.5px] truncate max-w-full">{dev.name}</span>
              {isLockscreenRescue && !remoteDisabled ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 whitespace-nowrap"
                  style={{
                    background: "rgba(245, 158, 11, 0.18)",
                    color: "var(--warn)",
                    border: "1px solid rgba(245, 158, 11, 0.38)",
                  }}
                  title="目标电脑已开机但尚未登录 Windows 桌面，可直接点击远控输入密码解锁"
                >
                  <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                  <span>锁屏救援 · 可直连输密码</span>
                </span>
              ) : null}
              {dev.privacy_active ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 whitespace-nowrap"
                  style={{
                    background: "rgba(139, 92, 246, 0.16)",
                    color: "#8b5cf6",
                    border: "1px solid rgba(139, 92, 246, 0.35)",
                  }}
                >
                  <EyeOff className="w-2.5 h-2.5 shrink-0" />
                  <span>隐私黑屏中</span>
                </span>
              ) : null}
              {dev.is_fallback && remoteDevicesLoading ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                  <span>同步中</span>
                </span>
              ) : remoteDisabled ? (
                <span
                  className="px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  未开远控
                </span>
              ) : dev.apollo_running && remoteReady ? (
                <span
                  className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  高刷待命
                </span>
              ) : null}
              {dev.uac_service_installed && remoteReady ? (
                <span
                  className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0"
                  style={{
                    background: "rgba(56, 189, 248, 0.14)",
                    color: "var(--accent-strong)",
                    border: "1px solid rgba(56, 189, 248, 0.28)",
                  }}
                >
                  UAC 就绪
                </span>
              ) : null}
            </div>
            <div className="text-[11.5px] mt-1 truncate" style={{ color: "var(--text-secondary)" }}>
              {dev.is_fallback && remoteDevicesLoading
                ? "正在同步设备规格与远控状态…"
                : isLockscreenRescue
                  ? "已开机停在 Windows 锁屏界面 · 点击直连输入密码解锁"
                  : remoteDisabled
                    ? dev.online
                      ? primaryDisp
                        ? `已在线 · 未开远控 · ${primaryDisp.width}×${primaryDisp.height}`
                        : "已在线 · 消息与文件同步就绪"
                      : "当前离线 · 未启用远控"
                    : primaryDisp
                      ? `${primaryDisp.width}×${primaryDisp.height} · ${primaryDisp.refresh_hz}Hz`
                      : dev.online
                        ? "点击进入高刷原画桌面"
                        : "当前离线"}
              {!isLockscreenRescue && dev.gpu_name ? ` · ${dev.gpu_name}` : ""}
            </div>
          </div>

          <ChevronRight className="w-4.5 h-4.5 opacity-55 shrink-0" />
        </button>

        {canOpenTerminal ? (
          <button
            type="button"
            onClick={() => onOpenRemoteTerminal?.(dev)}
            aria-label={`打开 ${dev.name} 远程终端`}
            title="零显存远程终端（不唤醒远控服务）"
            className="glass-chrome spring-btn h-9 w-9 sm:w-auto sm:px-3 rounded-full flex items-center justify-center gap-1.5 text-[11.5px] font-semibold cursor-pointer shrink-0 whitespace-nowrap"
            style={{
              color: "var(--accent-strong)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Terminal className="w-4 h-4 shrink-0" />
            <span className="hidden sm:inline">终端</span>
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <main
      className={`catlink-mobile-page-fade flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-4 md:px-6 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-6`}
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <div className="max-w-3xl mx-auto space-y-4">
        {/* Header */}
        <div className="glass-panel rounded-[24px] p-5 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h1 className="text-[17px] font-bold flex items-center gap-2">
              <Monitor className="w-5 h-5" style={{ color: "var(--accent)" }} />
              <span>可控设备与多云远控</span>
            </h1>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
              高刷原画零会员墙 · 在家局域网直连满速，出门 5G 零 VPN 穿透与云阵列 443 兜底。
            </p>
          </div>
          <button
            type="button"
            disabled={remoteDevicesLoading}
            onClick={() => void onSyncNow()}
            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-70"
          >
            <RefreshCw className={remoteDevicesLoading ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
            <span>{remoteDevicesLoading ? "对账中…" : "立即对账"}</span>
          </button>
        </div>

        {/* Background release progress or error banner visible on device list page too */}
        {remoteError ? (
          <div
            className="rounded-2xl px-4 py-2.5 text-[12px]"
            style={{
              background: "rgba(229, 72, 77, 0.16)",
              color: "var(--danger)",
              border: "1px solid rgba(229, 72, 77, 0.35)",
            }}
          >
            {remoteError}
          </div>
        ) : remoteDevicesError && (grouped.online.length > 0 || !showOnline) ? (
          <div
            className="glass-panel rounded-2xl px-4 py-2.5 text-[12px] flex items-center justify-between gap-2.5 flex-wrap"
            style={{
              border: "1px solid rgba(245, 158, 11, 0.35)",
              color: "var(--text-primary)",
            }}
          >
            <span className="min-w-0 flex-1 break-words">设备列表刷新遇到波动：{remoteDevicesError}</span>
            <button
              type="button"
              disabled={remoteDevicesLoading}
              onClick={() => void (onRetryFetchDevices ? onRetryFetchDevices() : onSyncNow())}
              className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer shrink-0 disabled:opacity-60"
              style={{ color: "var(--accent-strong)" }}
            >
              重新获取
            </button>
          </div>
        ) : Object.keys(remoteReleaseNoticeByDevice).length > 0 ? (
          <div
            className="glass-panel rounded-2xl px-4 py-2.5 text-[12px] flex items-center gap-2"
            style={{
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          >
            {Object.values(remoteReleasingByDevice).some(Boolean) ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: "var(--accent)" }} />
            ) : null}
            <span className="truncate">
              {Object.values(remoteReleaseNoticeByDevice).filter(Boolean).join(" · ")}
            </span>
          </div>
        ) : null}

        {/* Compact local host status bar on desktop (excludes self from remote target cards) */}
        {localHost ? (
          <div className="glass-panel rounded-[20px] px-4 py-2.5 flex items-center justify-between gap-2.5 flex-wrap">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: localHost.online ? "var(--ok)" : "var(--text-secondary)" }}
              />
              <span className="text-[12.5px] font-semibold truncate max-w-full">
                当前本机 · {localHost.name}
              </span>
              {localHost.is_fallback && remoteDevicesLoading ? (
                <span
                  className="inline-flex items-center gap-1 text-[10.5px] px-2 py-0.5 rounded-full shrink-0"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                  <span>同步中</span>
                </span>
              ) : (
                <span
                  className="text-[11px] px-2 py-0.5 rounded-full shrink-0"
                  style={{
                    background: isDeviceRemoteReady(localHost)
                      ? "rgba(18, 184, 134, 0.14)"
                      : "rgba(var(--surface-rgb), 0.65)",
                    color: isDeviceRemoteReady(localHost) ? "var(--ok)" : "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  {isDeviceRemoteReady(localHost)
                    ? localHost.apollo_running
                      ? "被控高刷运行中"
                      : "被控端待命 · 手机/电脑可直连"
                    : "仅消息与文件同步"}
                </span>
              )}
              {localHost.uac_service_installed ? (
                <span
                  className="text-[10.5px] px-2 py-0.5 rounded-full shrink-0"
                  style={{
                    background: "rgba(56, 189, 248, 0.14)",
                    color: "var(--accent-strong)",
                    border: "1px solid rgba(56, 189, 248, 0.28)",
                  }}
                >
                  UAC 就绪
                </span>
              ) : null}
              {localHost.prelogon_rescue_installed ?? prelogonRescueInstalled ? (
                <span
                  className="inline-flex items-center gap-1 text-[10.5px] px-2 py-0.5 rounded-full shrink-0"
                  style={{
                    background: "rgba(18, 184, 134, 0.14)",
                    color: "var(--ok)",
                    border: "1px solid rgba(18, 184, 134, 0.3)",
                  }}
                  title="重启停在 Windows 锁屏界面时也支持猫猫连线直连输密码"
                >
                  <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                  <span>锁屏救援就绪</span>
                </span>
              ) : null}
              {localHost.privacy_active ? (
                <span
                  className="inline-flex items-center gap-1 text-[10.5px] px-2 py-0.5 rounded-full font-semibold shrink-0 whitespace-nowrap"
                  style={{
                    background: "rgba(139, 92, 246, 0.16)",
                    color: "#8b5cf6",
                    border: "1px solid rgba(139, 92, 246, 0.35)",
                  }}
                >
                  <EyeOff className="w-2.5 h-2.5 shrink-0" />
                  <span>隐私黑屏中</span>
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {canDeviceOpenTerminal(localHost) && onOpenRemoteTerminal ? (
                <button
                  type="button"
                  onClick={() => onOpenRemoteTerminal(localHost)}
                  className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                  style={{ color: "var(--accent-strong)" }}
                  title="打开本机零显存终端"
                >
                  <Terminal className="w-3 h-3 shrink-0" />
                  <span>终端</span>
                </button>
              ) : null}
              {remoteReleasingByDevice[localHost.device_id] ? (
                <span
                  className="glass-chrome px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 shrink-0"
                  style={{ color: "var(--accent-strong)" }}
                >
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  <span>后台释显存中…</span>
                </span>
              ) : (localHost.apollo_running || localHost.active_session) && onStopRemoteSession ? (
                <button
                  type="button"
                  disabled={remoteBusy}
                  onClick={() => void onStopRemoteSession(localHost)}
                  className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer shrink-0"
                  style={{ color: "var(--danger)" }}
                >
                  停止并释显存
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Online devices section */}
        <section className="space-y-2.5">
          <button
            type="button"
            onClick={() => setShowOnline((v) => !v)}
            className="glass-chrome px-3 py-1 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold cursor-pointer"
          >
            <span>
              {localHost ? "其他在线设备" : "在线设备"}
              {grouped.online.length > 0 || emptyBannerState.kind === "empty"
                ? ` ${grouped.online.length}`
                : ""}
            </span>
            {grouped.online.length === 0 && remoteDevicesLoading ? (
              <Loader2 className="w-3 h-3 animate-spin" style={{ color: "var(--accent)" }} />
            ) : null}
            {showOnline ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>

          {showOnline ? (
            grouped.online.length > 0 ? (
              <div className="space-y-2.5">{grouped.online.map(renderDeviceCard)}</div>
            ) : (
              <div
                className="glass-panel rounded-[22px] p-4 text-[12px] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5"
                style={{
                  color:
                    emptyBannerState.kind === "error"
                      ? "var(--danger)"
                      : "var(--text-secondary)",
                }}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  {emptyBannerState.kind === "loading" ? (
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin shrink-0"
                      style={{ color: "var(--accent)" }}
                    />
                  ) : null}
                  <span className="min-w-0 break-words leading-relaxed">{emptyBannerState.message}</span>
                </div>
                {emptyBannerState.showRetry ? (
                  <button
                    type="button"
                    disabled={remoteDevicesLoading}
                    onClick={() =>
                      void (onRetryFetchDevices ? onRetryFetchDevices() : onSyncNow())
                    }
                    className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11.5px] font-semibold cursor-pointer shrink-0 self-start sm:self-center disabled:opacity-60"
                    style={{ color: "var(--accent-strong)" }}
                  >
                    重新获取
                  </button>
                ) : null}
              </div>
            )
          ) : null}
        </section>

        {/* Offline devices section */}
        {grouped.offline.length > 0 ? (
          <section className="space-y-2.5">
            <button
              type="button"
              onClick={() => setShowOffline((v) => !v)}
              className="glass-chrome px-3 py-1 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold cursor-pointer"
            >
              <span>离线设备 {grouped.offline.length}</span>
              {showOffline ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            {showOffline ? <div className="space-y-2.5">{grouped.offline.map(renderDeviceCard)}</div> : null}
          </section>
        ) : null}

        {/* Collapsible Active Machine & Multi-Cloud Topology */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <button
            type="button"
            onClick={() => setShowTopology((v) => !v)}
            className="w-full flex items-center justify-between gap-2 flex-wrap cursor-pointer"
          >
            <span className="text-[13px] font-semibold flex items-center gap-1.5">
              <Cloud className="w-4 h-4" style={{ color: "var(--accent)" }} />
              <span>局域网快道与多云加速节点阵列</span>
            </span>
            <div className="flex items-center gap-2">
              <span
                className="text-[11px] font-medium px-2.5 py-0.5 rounded-full"
                style={{
                  background: connected ? "rgba(18, 184, 134, 0.16)" : "rgba(229, 72, 77, 0.16)",
                  color: connected ? "var(--ok)" : "var(--danger)",
                }}
              >
                {connected ? `Epoch ${status?.epoch ?? 1} · 实时在线` : "未连接网关"}
              </span>
              {showTopology ? (
                <ChevronDown className="w-4 h-4 opacity-70" />
              ) : (
                <ChevronRight className="w-4 h-4 opacity-70" />
              )}
            </div>
          </button>

          {showTopology ? (
            <div className="space-y-3 pt-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div
                  className="p-3.5 rounded-2xl space-y-1.5"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[13px] flex items-center gap-1.5">
                      <Cpu className="w-4 h-4" style={{ color: "var(--accent)" }} />
                      <span>当前接入机 · {formatRemoteMachineLabel(status?.machine_id)}</span>
                    </span>
                    <span className="text-[11px] opacity-75">{connected ? "已认证" : "离线"}</span>
                  </div>
                  <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                    订阅频道：{status?.subscribed_entities?.length ?? 0} 个 ｜ 90 天环库：
                    {status?.ring_stats
                      ? `${status.ring_stats.envelopes} 条 / ${formatBytes(status.ring_stats.totalBytes)}`
                      : "-"}
                  </div>
                </div>

                <div
                  className="p-3.5 rounded-2xl space-y-1.5"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[13px] flex items-center gap-1.5">
                      <Wifi className="w-4 h-4" style={{ color: "var(--ok)" }} />
                      <span>局域网加密快道</span>
                    </span>
                    <span className="text-[11px] font-semibold" style={{ color: "var(--ok)" }}>
                      {status?.lan_mesh?.enabled ? `:${status.lan_mesh.port ?? 19443}` : "异网自动切 443"}
                    </span>
                  </div>
                  <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                    已直连设备：{status?.lan_mesh?.connected_peers?.join("、") || "暂未检测到同网段设备"}
                  </div>
                </div>
              </div>

              {(status?.nodes || []).filter((n) => n.state !== "RETIRED" && n.state !== "IDLE").length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {(status?.nodes || [])
                    .filter((n) => n.state !== "RETIRED" && n.state !== "IDLE")
                    .map((n) => (
                    <div
                      key={n.node_id}
                      className="p-3 rounded-2xl flex items-center justify-between"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div>
                        <div className="font-semibold text-[12.5px]">{n.node_id}</div>
                        <div className="text-[11px] opacity-70">
                          {formatNodeState(n.state)}
                          {n.high_bandwidth ? " · 443 满速通道" : ""}
                        </div>
                      </div>
                      <div className="text-right">
                        <div
                          className="text-[13px] font-bold tabular-nums"
                          style={{ color: n.state === "ACTIVE" ? "var(--ok)" : "var(--warn)" }}
                        >
                          {n.ewma_rtt_ms != null ? `${Math.round(n.ewma_rtt_ms)} ms` : "--"}
                        </div>
                        <div className="text-[10.5px] opacity-65">成功 {n.success_count ?? 0}</div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </main>
  );
}
