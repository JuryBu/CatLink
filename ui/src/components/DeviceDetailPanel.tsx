import { useState } from "react";
import {
  ArrowLeft,
  Check,
  Clock,
  Cpu,
  Eye,
  FolderSync,
  Gauge,
  Hand,
  Loader2,
  Monitor,
  Play,
  Sliders,
  Smartphone,
  Square,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import type {
  DesktopRemoteEvent,
  DesktopRemoteWindowMode,
  RemoteDeviceCard,
  RemoteDisplayMode,
  RemoteDoubleTapDragMode,
  RemoteIdleAutoDisconnectMin,
  RemoteQualityPreset,
  RemoteRailDockPref,
  RemoteSessionPrefs,
  RemoteSingleFingerDragMode,
  RemoteTouchMode,
  RemoteTransportKind,
  RemoteWarmupState,
} from "../api/remoteTypes";
import {
  QUALITY_PRESET_META,
  REMOTE_ALLOWED_FPS,
  estimateBandwidthMbPerMin,
  formatRemoteLaunchProgressLabel,
  resolveEffectiveBitrateKbps,
} from "../utils/remotePrefs";
import { isDeviceRemoteExplicitlyDisabled, isDeviceRemoteReady } from "../utils/multiMachineSync";

interface DeviceDetailPanelProps {
  device: RemoteDeviceCard;
  platform?: "tauri" | "android" | "web";
  prefs: RemoteSessionPrefs;
  busy?: boolean;
  loadingDevices?: boolean;
  launchElapsedSec?: number;
  warmupState?: RemoteWarmupState;
  desktopRemoteEvent?: DesktopRemoteEvent | null;
  desktopRemoteRunning?: boolean;
  desktopRemoteActiveDeviceId?: string | null;
  releasing?: boolean;
  releaseNotice?: string | null;
  error?: string | null;
  wallpaperSrc?: string | null;
  onBack: () => void;
  onChangePrefs: (patch: Partial<RemoteSessionPrefs>) => void;
  onLaunchDesktop: (device: RemoteDeviceCard, override?: { viewOnly?: boolean }) => Promise<void> | void;
  onCancelLaunch?: () => void;
  onStopSession?: (device: RemoteDeviceCard) => Promise<void> | void;
  onOpenTransferAssistant?: () => void;
}

const RAIL_DOCK_LABELS: Array<{ id: RemoteRailDockPref; label: string }> = [
  { id: "auto_opposite", label: "自动避开三大键" },
  { id: "left", label: "停靠左侧" },
  { id: "right", label: "停靠右侧" },
  { id: "top", label: "停靠顶部" },
  { id: "floating", label: "悬浮球" },
];

const DISPLAY_MODE_OPTIONS: Array<{ id: RemoteDisplayMode; title: string; desc: string }> = [
  { id: "primary", title: "跟随电脑主屏", desc: "与目标电脑屏幕一致，原画清晰" },
  { id: "virtual_20_9", title: "20:9 无黑边虚拟屏", desc: "贴合手机宽屏比例，退出自动回收" },
  { id: "virtual_custom", title: "自定义分辨率", desc: "按设定宽高创建独立画面" },
];

const DESKTOP_WINDOW_MODE_OPTIONS: Array<{
  id: DesktopRemoteWindowMode;
  title: string;
  desc: string;
}> = [
  { id: "windowed", title: "独立窗口", desc: "自由缩放移动，切窗最顺手" },
  { id: "borderless", title: "无边框全屏", desc: "沉浸大屏且随时 Alt+Tab 秒切" },
  { id: "fullscreen", title: "独占全屏", desc: "极致低延迟高刷原画" },
];

const TOUCH_MODE_OPTIONS: Array<{ id: RemoteTouchMode; label: string; desc: string }> = [
  { id: "direct", label: "屏幕直触", desc: "指哪点哪，零偏移对齐" },
  { id: "trackpad", label: "触控板指针", desc: "相对滑动，适合精细操作" },
];

const SINGLE_FINGER_DRAG_OPTIONS: Array<{
  id: RemoteSingleFingerDragMode;
  label: string;
  hint: string;
}> = [
  {
    id: "pan_screen",
    label: "平移屏幕",
    hint: "单指滑动平滑移动电脑画面（双指捏合放大或快捷倍档后可全向查看细节）",
  },
  {
    id: "move_cursor",
    label: "移动光标",
    hint: "单指滑动直接移动电脑鼠标指针（不按住左键）",
  },
  {
    id: "left_drag",
    label: "左键拖动",
    hint: "单指滑动直接按住鼠标左键拖动窗口、滑块或框选文字",
  },
];

const DOUBLE_TAP_DRAG_OPTIONS: Array<{ id: RemoteDoubleTapDragMode; label: string }> = [
  { id: "left_hold_drag", label: "左键选中/拖动" },
  { id: "off", label: "关闭" },
];

const TRANSPORT_PREF_OPTIONS: Array<{ id: RemoteTransportKind; label: string }> = [
  { id: "auto", label: "自动" },
  { id: "lan", label: "优先局域网" },
  { id: "relay_443", label: "强制双云 443" },
];

const IDLE_AUTO_DISCONNECT_OPTIONS: Array<{
  value: RemoteIdleAutoDisconnectMin;
  label: string;
}> = [
  { value: 5, label: "5 分钟" },
  { value: 10, label: "10 分钟" },
  { value: 15, label: "15 分钟(推荐)" },
  { value: 30, label: "30 分钟" },
  { value: 0, label: "关闭" },
];

export function DeviceDetailPanel({
  device,
  platform = "web",
  prefs,
  busy = false,
  loadingDevices = false,
  launchElapsedSec = 0,
  warmupState = "idle",
  desktopRemoteEvent = null,
  desktopRemoteRunning = false,
  desktopRemoteActiveDeviceId = null,
  releasing = false,
  releaseNotice = null,
  error = null,
  wallpaperSrc = null,
  onBack,
  onChangePrefs,
  onLaunchDesktop,
  onCancelLaunch,
  onStopSession,
  onOpenTransferAssistant,
}: DeviceDetailPanelProps) {
  const [showSettings, setShowSettings] = useState(false);

  const isFallbackSyncing = Boolean(device.is_fallback && loadingDevices);
  const remoteDisabled = isDeviceRemoteExplicitlyDisabled(device, loadingDevices);
  const remoteReady = isDeviceRemoteReady(device);
  const isDesktopClient = platform === "tauri";
  const isWebPreviewOnly = platform === "web";
  const isActiveDesktopThisDevice =
    isDesktopClient &&
    desktopRemoteRunning &&
    Boolean(desktopRemoteActiveDeviceId && desktopRemoteActiveDeviceId === device.device_id);
  const desktopStatusText =
    isDesktopClient &&
    desktopRemoteEvent?.message &&
    (!desktopRemoteEvent.device_id || desktopRemoteEvent.device_id === device.device_id)
      ? desktopRemoteEvent.message
      : null;
  const desktopProgressPercent =
    isDesktopClient &&
    busy &&
    typeof desktopRemoteEvent?.percent === "number" &&
    Number.isFinite(desktopRemoteEvent.percent)
      ? Math.max(0, Math.min(100, Math.round(desktopRemoteEvent.percent)))
      : null;
  const visibleDisplayOptions = isDesktopClient
    ? DISPLAY_MODE_OPTIONS.filter((opt) => opt.id !== "virtual_20_9")
    : DISPLAY_MODE_OPTIONS;
  const primaryDisplay = device.displays?.find((d) => d.primary) || device.displays?.[0];
  const effectiveLanKbps = resolveEffectiveBitrateKbps(prefs, "lan");
  const effective5gKbps = resolveEffectiveBitrateKbps(prefs, "relay_443");
  const estMbPerMin5g = estimateBandwidthMbPerMin(effective5gKbps);
  const encodersText =
    device.gpu_encoders && device.gpu_encoders.length > 0
      ? device.gpu_encoders.join(" / ")
      : device.gpu_name || "硬件零拷贝编码就绪";

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {/* Top Bar */}
      <div className="glass-panel rounded-[24px] px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="glass-chrome spring-btn w-9 h-9 rounded-full flex items-center justify-center cursor-pointer shrink-0"
            title="返回设备列表"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
                style={{
                  background: device.online ? "rgba(18, 184, 134, 0.18)" : "rgba(148, 163, 184, 0.2)",
                  color: device.online ? "var(--ok)" : "var(--text-secondary)",
                }}
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ background: device.online ? "var(--ok)" : "var(--text-secondary)" }}
                />
                {device.online ? "在线" : "离线"}
              </span>
              <h2 className="text-[15.5px] font-bold truncate">{device.name}</h2>
              {device.uac_service_installed ? (
                <span
                  className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                  style={{
                    background: "rgba(56, 189, 248, 0.16)",
                    color: "var(--accent-strong)",
                    border: "1px solid rgba(56, 189, 248, 0.3)",
                  }}
                  title="被控端已安装按需提权服务，支持直接操作 Windows 管理员弹窗"
                >
                  UAC 就绪
                </span>
              ) : null}
            </div>
            <p className="text-[11.5px] truncate mt-0.5" style={{ color: "var(--text-secondary)" }}>
              {isFallbackSyncing
                ? "正在同步显示器与硬件编码信息…"
                : remoteDisabled
                  ? device.online
                    ? "已在线 · 消息与文件同步模式（零占显存）"
                    : "当前离线 · 未启用远控被控端"
                  : `${
                      primaryDisplay
                        ? `${primaryDisplay.width}×${primaryDisplay.height} @ ${primaryDisplay.refresh_hz}Hz`
                        : "自适应高刷桌面"
                    } · ${encodersText}`}
            </p>
          </div>
        </div>

        {releasing ? (
          <span
            className="glass-chrome px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 shrink-0"
            style={{ color: "var(--accent-strong)" }}
            title="正在后台释放目标电脑远控显存，无需等待"
          >
            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
            <span>后台释显存中…</span>
          </span>
        ) : (device.apollo_running || device.active_session || isActiveDesktopThisDevice) && onStopSession ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void onStopSession(device)}
            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
            style={{ color: "var(--danger)" }}
            title={
              isActiveDesktopThisDevice
                ? "结束当前远控并后台回收显卡与虚拟屏"
                : "目标电脑远控服务正在运行（可能由另一台设备连接），点此可立即在后台停止并释放显存"
            }
          >
            <Square className="w-3 h-3 fill-current" />
            <span>{isActiveDesktopThisDevice ? "结束远控并释显存" : "远端运行中 · 释显存"}</span>
          </button>
        ) : null}
      </div>

      {/* Hero Wallpaper Preview Card */}
      <section className="glass-panel rounded-[26px] overflow-hidden">
        <div
          className="relative w-full aspect-[16/9] max-h-[260px] flex flex-col items-center justify-center overflow-hidden"
          style={{
            background:
              !remoteDisabled || device.wallpaper_b64
                ? wallpaperSrc
                  ? `url("${wallpaperSrc}") center/cover no-repeat, linear-gradient(135deg, rgba(56,189,248,0.34) 0%, rgba(99,102,241,0.42) 55%, rgba(236,72,153,0.28) 100%)`
                  : "linear-gradient(135deg, rgba(56,189,248,0.34) 0%, rgba(99,102,241,0.42) 55%, rgba(236,72,153,0.28) 100%)"
                : "linear-gradient(135deg, rgba(56,189,248,0.34) 0%, rgba(99,102,241,0.42) 55%, rgba(236,72,153,0.28) 100%)",
          }}
        >
          <div
            className="absolute inset-0"
            style={{
              background:
                "linear-gradient(180deg, rgba(10,14,24,0.12) 0%, rgba(10,14,24,0.48) 100%)",
            }}
          />

          <div className="relative z-10 flex flex-col items-center gap-2 px-4 text-center">
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={!remoteReady || busy || isWebPreviewOnly}
                onClick={() => void onLaunchDesktop(device, { viewOnly: false })}
                className="spring-btn px-6 py-2.5 rounded-full text-[14px] font-bold flex items-center gap-2 cursor-pointer shadow-lg disabled:opacity-75 disabled:cursor-not-allowed"
                style={{
                  background: remoteDisabled || isWebPreviewOnly ? "rgba(15, 23, 42, 0.72)" : "var(--accent)",
                  color: "#ffffff",
                  border: remoteDisabled || isWebPreviewOnly ? "1px solid rgba(255, 255, 255, 0.22)" : undefined,
                }}
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : remoteDisabled ? (
                  <Monitor className="w-4 h-4 shrink-0 opacity-85" />
                ) : isWebPreviewOnly ? (
                  <Smartphone className="w-4 h-4 shrink-0 opacity-90" />
                ) : (
                  <Play className="w-4 h-4 fill-current shrink-0" />
                )}
                <span>
                  {busy
                    ? isDesktopClient
                      ? "正在连接远控…"
                      : formatRemoteLaunchProgressLabel(launchElapsedSec)
                    : remoteDisabled
                      ? "未启用远控"
                      : isWebPreviewOnly
                        ? "客户端一键直连"
                        : isActiveDesktopThisDevice
                          ? "远控窗口运行中 · 重连"
                          : "进入桌面"}
                </span>
              </button>
              {busy && onCancelLaunch ? (
                <button
                  type="button"
                  onClick={() => onCancelLaunch()}
                  className="spring-btn px-3 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1 cursor-pointer shadow-md backdrop-blur-md"
                  style={{
                    background: "rgba(15, 23, 42, 0.72)",
                    color: "#f8fafc",
                    border: "1px solid rgba(255, 255, 255, 0.24)",
                  }}
                  title="取消当前连接等待"
                >
                  <X className="w-3.5 h-3.5 shrink-0" />
                  <span>取消</span>
                </button>
              ) : null}
            </div>
            {isDesktopClient && busy && (desktopStatusText || desktopProgressPercent !== null) ? (
              <div
                className="w-full max-w-[300px] px-3 py-2 rounded-2xl backdrop-blur-md space-y-1.5"
                style={{
                  background: "rgba(15, 23, 42, 0.72)",
                  border: "1px solid rgba(255, 255, 255, 0.16)",
                  color: "#f8fafc",
                }}
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate">{desktopStatusText || "正在准备电脑高刷拉流引擎…"}</span>
                  {desktopProgressPercent !== null ? (
                    <span className="font-mono shrink-0">{desktopProgressPercent}%</span>
                  ) : null}
                </div>
                {desktopProgressPercent !== null ? (
                  <div className="w-full h-1.5 rounded-full overflow-hidden bg-white/15">
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        width: `${desktopProgressPercent}%`,
                        background: "var(--accent)",
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            <div
              className="max-w-full px-3 py-1 rounded-2xl text-[11px] font-medium backdrop-blur-md leading-snug"
              style={{
                background: "rgba(15, 23, 42, 0.56)",
                color: "#f8fafc",
              }}
            >
              {remoteDisabled
                ? "消息与多机文件同步在线 · 零占 GPU 显存"
                : isWebPreviewOnly
                  ? "高刷被控已就绪 · 请在电脑版或手机版 CatLink 一键直连"
                  : isDesktopClient
                    ? `${prefs.fps} 帧 · ${
                        prefs.quality_preset === "custom"
                          ? `${Math.round(effectiveLanKbps / 1000)}M`
                          : `${QUALITY_PRESET_META[prefs.quality_preset].label} ${QUALITY_PRESET_META[prefs.quality_preset].badge}`
                      } · 电脑原生硬件解码（免 PIN · 关窗即释内存）`
                    : `${prefs.fps} 帧 · ${
                        prefs.quality_preset === "custom"
                          ? `${Math.round(effectiveLanKbps / 1000)}M`
                          : `${QUALITY_PRESET_META[prefs.quality_preset].label} ${QUALITY_PRESET_META[prefs.quality_preset].badge}`
                      } · 全解锁零会员墙`}
            </div>
            {releasing || releaseNotice ? (
              <div
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-medium backdrop-blur-md"
                style={{
                  background: "rgba(15, 23, 42, 0.58)",
                  color: releasing ? "#93c5fd" : "#86efac",
                  border: releasing
                    ? "1px solid rgba(147, 197, 253, 0.3)"
                    : "1px solid rgba(74, 222, 128, 0.3)",
                }}
              >
                {releasing ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    <span>{releaseNotice || "正在后台释放远端显存，可先进行其他操作…"}</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3 h-3 shrink-0" />
                    <span>{releaseNotice}</span>
                  </>
                )}
              </div>
            ) : !remoteDisabled &&
            device.online &&
            !busy &&
            (warmupState === "warming" ||
              warmupState === "ready" ||
              isFallbackSyncing) ? (
              <div
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-medium backdrop-blur-md"
                style={{
                  background: "rgba(15, 23, 42, 0.54)",
                  color: warmupState === "ready" ? "#86efac" : "#e2e8f0",
                  border:
                    warmupState === "ready"
                      ? "1px solid rgba(74, 222, 128, 0.28)"
                      : "1px solid rgba(255, 255, 255, 0.14)",
                }}
              >
                {warmupState === "ready" ? (
                  <>
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ background: "#4ade80" }}
                    />
                    <span>
                      {device.apollo_running && !isActiveDesktopThisDevice
                        ? "目标电脑远控服务运行中 · 可随时直连或右上角释放显存"
                        : "高刷引擎已待命 · 秒进"}
                    </span>
                  </>
                ) : warmupState === "warming" ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin shrink-0 opacity-85" />
                    <span>正在预热电脑高刷引擎…</span>
                  </>
                ) : (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin shrink-0 opacity-85" />
                    <span>正在同步设备远控状态…</span>
                  </>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {/* Quick Action Tiles (3-col on desktop without unsupported view-only; 4-col on mobile) */}
        <div
          className={`grid ${isDesktopClient ? "grid-cols-3" : "grid-cols-4"} gap-1 p-3`}
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          <button
            type="button"
            onClick={() => onOpenTransferAssistant?.()}
            className="spring-btn rounded-2xl py-2.5 px-1 flex flex-col items-center gap-1.5 cursor-pointer hover:bg-white/10 transition-colors"
          >
            <FolderSync className="w-4.5 h-4.5" style={{ color: "var(--accent)" }} />
            <span className="text-[11.5px] font-medium">文件传输</span>
          </button>

          {!isDesktopClient ? (
            <button
              type="button"
              disabled={!remoteReady || busy}
              onClick={() => void onLaunchDesktop(device, { viewOnly: true })}
              className="spring-btn rounded-2xl py-2.5 px-1 flex flex-col items-center gap-1.5 cursor-pointer hover:bg-white/10 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Eye className="w-4.5 h-4.5" style={{ color: "var(--ok)" }} />
              <span className="text-[11.5px] font-medium">仅观看</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => onChangePrefs({ audio_enabled: !prefs.audio_enabled })}
            className="spring-btn rounded-2xl py-2.5 px-1 flex flex-col items-center gap-1.5 cursor-pointer hover:bg-white/10 transition-colors"
            title={
              isDesktopClient
                ? prefs.audio_enabled
                  ? "远控窗口后台保持播放声音，点击切换为失焦自动静音"
                  : "远控窗口切走时自动静音，点击恢复后台常开声音"
                : undefined
            }
          >
            {prefs.audio_enabled ? (
              <Volume2 className="w-4.5 h-4.5" style={{ color: "var(--accent)" }} />
            ) : (
              <VolumeX className="w-4.5 h-4.5 opacity-60" />
            )}
            <span className="text-[11.5px] font-medium">
              {isDesktopClient
                ? prefs.audio_enabled
                  ? "声音常开"
                  : "失焦静音"
                : prefs.audio_enabled
                  ? "声音已开"
                  : "声音已关"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            className="spring-btn rounded-2xl py-2.5 px-1 flex flex-col items-center gap-1.5 cursor-pointer transition-colors"
            style={{
              background: showSettings ? "var(--accent-soft)" : undefined,
            }}
          >
            <Sliders className="w-4.5 h-4.5" style={{ color: "var(--accent)" }} />
            <span className="text-[11.5px] font-medium">画质与操控</span>
          </button>
        </div>
      </section>

      {error ? (
        <div
          className="rounded-2xl px-4 py-2.5 text-[12px]"
          style={{
            background: "rgba(229, 72, 77, 0.16)",
            color: "var(--danger)",
            border: "1px solid rgba(229, 72, 77, 0.35)",
          }}
        >
          {error}
        </div>
      ) : null}

      {/* Expandable Quality, Display & Anti-Misclick Preferences */}
      <section className="glass-panel rounded-[24px] p-4 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13.5px] font-bold flex items-center gap-1.5">
            <Gauge className="w-4 h-4" style={{ color: "var(--accent)" }} />
            <span>帧率、原画码率与操控偏好（全免费解锁）</span>
          </span>
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            className="text-[11.5px] cursor-pointer shrink-0 whitespace-nowrap"
            style={{ color: "var(--accent)" }}
          >
            {showSettings ? "收起" : "展开全部"}
          </button>
        </div>

        {/* FPS selector */}
        <div className="space-y-1.5">
          <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
            目标帧率（硬件零拷贝直出）
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {REMOTE_ALLOWED_FPS.map((fps) => {
              const active = prefs.fps === fps;
              return (
                <button
                  key={fps}
                  type="button"
                  onClick={() => onChangePrefs({ fps })}
                  className="spring-btn py-2 rounded-xl text-[12px] font-semibold cursor-pointer"
                  style={{
                    background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                    color: active ? "#ffffff" : "var(--text-primary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  {fps} 帧
                </button>
              );
            })}
          </div>
        </div>

        {/* Quality preset */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1 text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
            <span className="shrink-0 whitespace-nowrap">画质与码率</span>
            <span className="text-[11px]">5G 中继约 {estMbPerMin5g} MB/分（双云零额外费）</span>
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {(Object.keys(QUALITY_PRESET_META) as RemoteQualityPreset[]).map((preset) => {
              const meta = QUALITY_PRESET_META[preset];
              const active = prefs.quality_preset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onChangePrefs({ quality_preset: preset })}
                  className="spring-btn py-1.5 px-1 rounded-xl text-center cursor-pointer"
                  style={{
                    background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                    color: active ? "#ffffff" : "var(--text-primary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="text-[12px] font-semibold">{meta.label}</div>
                  <div className="text-[10px] opacity-80">{meta.badge}</div>
                </button>
              );
            })}
          </div>

          {prefs.quality_preset === "custom" ? (
            <div className="pt-1 space-y-1">
              <div className="flex items-center justify-between text-[11.5px]">
                <span style={{ color: "var(--text-secondary)" }}>局域网自定义码率</span>
                <span className="font-semibold tabular-nums">
                  {Math.round(prefs.custom_bitrate_kbps / 1000)} Mbps
                </span>
              </div>
              <input
                type="range"
                min={4000}
                max={80000}
                step={2000}
                value={prefs.custom_bitrate_kbps}
                onChange={(e) => onChangePrefs({ custom_bitrate_kbps: Number(e.target.value) })}
                className="w-full accent-[var(--accent)]"
              />
            </div>
          ) : null}
        </div>

        {showSettings ? (
          <div className="space-y-3.5 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
            {/* Display mode */}
            <div className="space-y-1.5">
              <div className="text-[11.5px] flex items-center gap-1.5" style={{ color: "var(--text-secondary)" }}>
                <Monitor className="w-3.5 h-3.5" />
                <span>画面比例模式</span>
              </div>
              <div className={`grid grid-cols-1 ${isDesktopClient ? "sm:grid-cols-2" : "sm:grid-cols-3"} gap-2`}>
                {visibleDisplayOptions.map((opt) => {
                  const active = prefs.display_mode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onChangePrefs({ display_mode: opt.id })}
                      className="spring-btn p-2.5 rounded-2xl text-left cursor-pointer"
                      style={{
                        background: active ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.42)",
                        border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="text-[12px] font-semibold flex items-center justify-between">
                        <span>{opt.title}</span>
                        {active ? <Check className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} /> : null}
                      </div>
                      <div className="text-[10.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        {opt.desc}
                      </div>
                    </button>
                  );
                })}
              </div>

              {prefs.display_mode === "virtual_custom" ? (
                <div
                  className="mt-2 p-2.5 rounded-2xl flex flex-wrap items-center gap-2 text-[11.5px]"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.4)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <span className="shrink-0" style={{ color: "var(--text-secondary)" }}>
                    分辨率（px）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={640}
                      max={7680}
                      step={2}
                      value={prefs.custom_width}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) {
                          onChangePrefs({ custom_width: Math.max(640, Math.min(7680, Math.round(v))) });
                        }
                      }}
                      className="w-20 px-2 py-1 rounded-lg text-center tabular-nums text-[12px]"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.7)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                      aria-label="自定义宽度"
                    />
                    <span className="opacity-65">×</span>
                    <input
                      type="number"
                      min={480}
                      max={4320}
                      step={2}
                      value={prefs.custom_height}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) {
                          onChangePrefs({ custom_height: Math.max(480, Math.min(4320, Math.round(v))) });
                        }
                      }}
                      className="w-20 px-2 py-1 rounded-lg text-center tabular-nums text-[12px]"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.7)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                      aria-label="自定义高度"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1 ml-auto">
                    {[
                      { label: "1080p", w: 1920, h: 1080 },
                      { label: "2K", w: 2560, h: 1440 },
                      { label: "20:9", w: 2480, h: 1116 },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => onChangePrefs({ custom_width: preset.w, custom_height: preset.h })}
                        className="px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.65)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {prefs.display_mode !== "primary" && device.sudovda_installed === false ? (
                <div
                  className="mt-1.5 px-2.5 py-1.5 rounded-xl text-[11px]"
                  style={{
                    background: "rgba(245, 158, 11, 0.14)",
                    color: "var(--warn)",
                    border: "1px solid rgba(245, 158, 11, 0.3)",
                  }}
                >
                  目标电脑尚未安装虚拟显示器驱动（SudoVDA），将自动回落主屏画面；运行一次三合一配置脚本后即可生效。
                </div>
              ) : null}
              {/* Desktop window presentation mode */}
              {isDesktopClient ? (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[11.5px] flex items-center gap-1.5" style={{ color: "var(--text-secondary)" }}>
                    <Monitor className="w-3.5 h-3.5" />
                    <span>电脑远控窗口形态</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {DESKTOP_WINDOW_MODE_OPTIONS.map((opt) => {
                      const active = (prefs.desktop_window_mode || "windowed") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangePrefs({ desktop_window_mode: opt.id })}
                          className="spring-btn p-2.5 rounded-2xl text-left cursor-pointer"
                          style={{
                            background: active ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.42)",
                            border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                          }}
                        >
                          <div className="text-[12px] font-semibold flex items-center justify-between">
                            <span>{opt.title}</span>
                            {active ? <Check className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} /> : null}
                          </div>
                          <div className="text-[10.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                            {opt.desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {/* Gesture & control habits (mobile touch controls vs desktop concise transport selector) */}
            {isDesktopClient ? (
              <div
                className="p-3 rounded-2xl space-y-2"
                style={{
                  background: "rgba(var(--surface-rgb), 0.32)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                  传输通道优先（默认自动优先局域网，出门热点自动切双云 443 加密隧道）
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {TRANSPORT_PREF_OPTIONS.map((opt) => {
                    const active =
                      prefs.transport_pref === opt.id ||
                      (opt.id === "relay_443" && prefs.transport_pref === "p2p");
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangePrefs({ transport_pref: opt.id })}
                        className="spring-btn py-1.5 px-2 rounded-xl text-[11.5px] font-medium cursor-pointer text-center"
                        style={{
                          background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.48)",
                          color: active ? "#ffffff" : "var(--text-primary)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
            <div
              className="p-3 rounded-2xl space-y-3"
              style={{
                background: "rgba(var(--surface-rgb), 0.32)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12px] font-semibold flex items-center gap-1.5">
                  <Hand className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                  <span>操控与手势习惯</span>
                </div>
                <span className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                  自动记忆，远控内也可随时调整
                </span>
              </div>

              {/* Touch mode */}
              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  触控模式
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {TOUCH_MODE_OPTIONS.map((opt) => {
                    const active = prefs.touch_mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangePrefs({ touch_mode: opt.id })}
                        className="spring-btn p-2 rounded-xl text-left cursor-pointer"
                        style={{
                          background: active ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.48)",
                          border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="text-[11.5px] font-semibold flex items-center justify-between">
                          <span>{opt.label}</span>
                          {active ? <Check className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} /> : null}
                        </div>
                        <div className="text-[10px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          {opt.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Single-finger drag mode */}
              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  单指拖动行为
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {SINGLE_FINGER_DRAG_OPTIONS.map((opt) => {
                    const active = prefs.single_finger_drag_mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangePrefs({ single_finger_drag_mode: opt.id })}
                        className="spring-btn py-1.5 px-2 rounded-xl text-[11.5px] font-semibold cursor-pointer text-center"
                        style={{
                          background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.48)",
                          color: active ? "#ffffff" : "var(--text-primary)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                  {
                    (
                      SINGLE_FINGER_DRAG_OPTIONS.find((o) => o.id === prefs.single_finger_drag_mode) ||
                      SINGLE_FINGER_DRAG_OPTIONS[0]
                    ).hint
                  }
                </div>
              </div>

              {/* Double-tap hold drag */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    双击按住拖动
                  </span>
                  <div className="flex items-center gap-1.5">
                    {DOUBLE_TAP_DRAG_OPTIONS.map((opt) => {
                      const active = prefs.double_tap_drag_mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangePrefs({ double_tap_drag_mode: opt.id })}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                          style={{
                            background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.48)",
                            color: active ? "#ffffff" : "var(--text-primary)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                  双击第二下不松手拖动即鼠标左键按住选中/拖动，轻点两下仍是标准双击
                </div>
              </div>

              {/* Auto keyboard & long-press drag switches */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label
                  className="p-2.5 rounded-2xl flex items-center justify-between gap-2 cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div>
                    <div className="text-[12px] font-semibold">点击输入区自动弹键盘</div>
                    <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                      点击可编辑区域自动唤起手机输入法，点空白可收起
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={prefs.auto_keyboard_on_input}
                    onChange={(e) => onChangePrefs({ auto_keyboard_on_input: e.target.checked })}
                    className="accent-[var(--accent)] w-4 h-4 shrink-0"
                  />
                </label>

                <label
                  className="p-2.5 rounded-2xl flex items-center justify-between gap-2 cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div>
                    <div className="text-[12px] font-semibold">长按划选文字</div>
                    <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                      长按 0.4 秒触发左键框选，习惯双击拖动时可关闭防误触
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={prefs.long_press_drag_enabled}
                    onChange={(e) => onChangePrefs({ long_press_drag_enabled: e.target.checked })}
                    className="accent-[var(--accent)] w-4 h-4 shrink-0"
                  />
                </label>
              </div>

              {/* Transport preference */}
              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  传输通道优先
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {TRANSPORT_PREF_OPTIONS.map((opt) => {
                    const active =
                      prefs.transport_pref === opt.id ||
                      (opt.id === "relay_443" && prefs.transport_pref === "p2p");
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangePrefs({ transport_pref: opt.id })}
                        className="spring-btn py-1.5 px-2 rounded-xl text-[11.5px] font-medium cursor-pointer text-center"
                        style={{
                          background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.48)",
                          color: active ? "#ffffff" : "var(--text-primary)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            )}

            {/* Anti-misclick rail dock (Android mobile only) */}
            {!isDesktopClient ? (
            <>
            <div className="space-y-1.5">
              <div className="text-[11.5px] flex items-center gap-1.5" style={{ color: "var(--text-secondary)" }}>
                <Smartphone className="w-3.5 h-3.5" />
                <span>横屏工具条防误触停靠位置（默认自动躲开手机三大键）</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {RAIL_DOCK_LABELS.map((item) => {
                  const active = prefs.rail_dock === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onChangePrefs({ rail_dock: item.id })}
                      className="spring-btn px-2.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                      style={{
                        background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                        color: active ? "#ffffff" : "var(--text-primary)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Control toggles */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label
                className="p-2.5 rounded-2xl flex items-center justify-between gap-2 cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div>
                  <div className="text-[12px] font-semibold">0 误差绝对虚拟鼠标</div>
                  <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                    尖端直接对齐电脑真光标，告别位置偏移
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.virtual_mouse_enabled}
                  onChange={(e) => onChangePrefs({ virtual_mouse_enabled: e.target.checked })}
                  className="accent-[var(--accent)] w-4 h-4"
                />
              </label>

              <label
                className="p-2.5 rounded-2xl flex items-center justify-between gap-2 cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div>
                  <div className="text-[12px] font-semibold">双向剪贴板秒同步</div>
                  <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                    手机/电脑复制内容互通，支持拖选气泡
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.clipboard_auto_sync}
                  onChange={(e) => onChangePrefs({ clipboard_auto_sync: e.target.checked })}
                  className="accent-[var(--accent)] w-4 h-4"
                />
              </label>
            </div>
            </>
            ) : null}

            {/* Idle & background auto-disconnect (Android mobile only; desktop releases automatically on Moonlight window close) */}
            {!isDesktopClient ? (
            <div
              className="p-3 rounded-2xl space-y-2"
              style={{
                background: "rgba(var(--surface-rgb), 0.36)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="space-y-0.5">
                <div className="text-[12px] font-semibold flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                  <span>无操作自动断开释电脑</span>
                </div>
                <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                  无操作或切后台超 {prefs.bg_auto_disconnect_sec} 秒将自动断开并关闭电脑远控释放显存与内存
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {IDLE_AUTO_DISCONNECT_OPTIONS.map((opt) => {
                  const active = prefs.idle_auto_disconnect_min === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onChangePrefs({ idle_auto_disconnect_min: opt.value })}
                      className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                      style={{
                        background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.5)",
                        color: active ? "#ffffff" : "var(--text-primary)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
            ) : null}

            {/* Hardware & Network quick summary */}
            <div
              className="p-3 rounded-2xl flex flex-wrap items-center gap-3 text-[11px]"
              style={{
                background: "rgba(var(--surface-rgb), 0.35)",
                color: "var(--text-secondary)",
              }}
            >
              <span className="inline-flex items-center gap-1">
                <Cpu className="w-3.5 h-3.5" />
                {device.gpu_name || "自动硬件编码"}
              </span>
              <span className="inline-flex items-center gap-1">
                <Wifi className="w-3.5 h-3.5" />
                在家局域网直连 · 出门 5G 零 VPN 穿透 + 双云 443 兜底
              </span>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
