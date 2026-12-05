import {
  AlertCircle,
  BatteryCharging,
  Bell,
  BellOff,
  Camera,
  Check,
  CheckCheck,
  Cloud,
  CloudOff,
  Copy,
  Eye,
  EyeOff,
  HardDrive,
  Image as ImageIcon,
  Inbox,
  Keyboard,
  Link2,
  Mic,
  MoonStar,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Timer,
  Trash2,
  Type,
  UserCircle2,
  Volume2,
  Wifi,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from "react";
import {
  detectPlatform,
  playSoftNotificationChime,
  readLocalGatewayBootstrap,
} from "../api/platform";
import type {
  BackendStorageStats,
  ConnectionProfile,
  NotifyMode,
  PairingQrPayload,
  RelayEndpointConfig,
  ResolvedTheme,
  UiPersonalization,
} from "../api/types";
import { NOTIFY_MODE_META } from "../utils/entityHelpers";
import { mergePairingIntoConnection, parseCatLinkPairingInput } from "../utils/pairing";
import {
  estimateLocalStorageFootprintBytes,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";
import { AvatarCropModal } from "./AvatarCropModal";

export type SettingsSectionId = "connection" | "notifications" | "general" | "profile" | "storage";

export interface SettingsPageProps {
  connection: ConnectionProfile;
  personalization: UiPersonalization;
  resolvedTheme: ResolvedTheme;
  connected: boolean;
  connectionDetail: string;
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  profileSyncStatus: "synced" | "syncing" | "local_only" | "error";
  lastProfileSyncedAtMs?: number | null;
  initialSection?: SettingsSectionId;
  sectionNavNonce?: number;
  onSaveConnection: (next: ConnectionProfile) => Promise<void>;
  onUpdatePersonalization: (patch: Partial<UiPersonalization>) => void;
  onTriggerProfileSync: () => Promise<void>;
  onClearMemoryCache: () => Promise<void>;
  onClearAllLocalMessages: () => void;
  onFetchPairingQr: () => Promise<PairingQrPayload | null>;
}

const SECTIONS: Array<{
  id: SettingsSectionId;
  label: string;
  shortLabel: string;
  desc: string;
  icon: (cls: string) => ReactNode;
}> = [
  {
    id: "connection",
    label: "连线与多云配对",
    shortLabel: "连线配对",
    desc: "网关节点、令牌与手机扫码",
    icon: (cls) => <Link2 className={cls} />,
  },
  {
    id: "notifications",
    label: "消息通知与免打扰",
    shortLabel: "消息通知",
    desc: "勿扰模式、提示音与四档提醒",
    icon: (cls) => <Bell className={cls} />,
  },
  {
    id: "general",
    label: "通用与聊天体验",
    shortLabel: "通用聊天",
    desc: "字号预览、发送键与连发聚合",
    icon: (cls) => <Sliders className={cls} />,
  },
  {
    id: "profile",
    label: "个人资料与云同步",
    shortLabel: "资料同步",
    desc: "昵称头像与跨端偏好同步",
    icon: (cls) => <UserCircle2 className={cls} />,
  },
  {
    id: "storage",
    label: "存储空间与零垃圾",
    shortLabel: "存储管理",
    desc: "环形占用仪表盘与一键清理",
    icon: (cls) => <HardDrive className={cls} />,
  },
];

const BURST_OPTIONS: Array<{ ms: number; label: string; tag: string; desc: string }> = [
  { ms: 0, label: "关闭聚合", tag: "逐条即发", desc: "每按一次发送立刻单独投递" },
  { ms: 1500, label: "1.5 秒", tag: "敏捷", desc: "适合短句快速连发合并" },
  { ms: 2000, label: "2.0 秒", tag: "推荐", desc: "自然停顿即发，防打碎回复" },
  { ms: 3500, label: "3.5 秒", tag: "宽松", desc: "边想边发多行说明更从容" },
];

const FONT_QUICK_PRESETS: Array<{ pct: number; label: string }> = [
  { pct: 90, label: "小 90%" },
  { pct: 100, label: "标准 100%" },
  { pct: 110, label: "大 110%" },
  { pct: 120, label: "特大 120%" },
];

const NOTIFY_MODE_ORDER: NotifyMode[] = ["notify", "quiet", "assistant", "mute"];
const NOTIFY_MODE_DOT_COLORS: Record<NotifyMode, string> = {
  notify: "var(--accent)",
  quiet: "#14b8a6",
  assistant: "#f59e0b",
  mute: "#94a3b8",
};

const PREVIEW_THEME_VARS: Record<ResolvedTheme, Record<string, string>> = {
  light: {
    "--surface-rgb": "255, 255, 255",
    "--bubble-in-rgb": "255, 255, 255",
    "--bubble-out-rgb": "205, 234, 255",
    "--dim-color": "245, 249, 255",
    "--text-primary": "#142033",
    "--text-secondary": "#485b74",
    "--accent": "#2f9bf4",
    "--accent-strong": "#177ee0",
    "--accent-soft": "rgba(47, 155, 244, 0.16)",
    "--accent-text": "#ffffff",
    "--border-color": "rgba(255, 255, 255, 0.65)",
    "--border-subtle": "rgba(15, 23, 42, 0.08)",
  },
  "warm-dark": {
    "--surface-rgb": "28, 29, 34",
    "--bubble-in-rgb": "36, 37, 43",
    "--bubble-out-rgb": "118, 86, 44",
    "--dim-color": "14, 14, 18",
    "--text-primary": "#f6efe4",
    "--text-secondary": "#cfc2af",
    "--accent": "#ebb05e",
    "--accent-strong": "#f3c178",
    "--accent-soft": "rgba(235, 176, 94, 0.18)",
    "--accent-text": "#1c1812",
    "--border-color": "rgba(246, 206, 148, 0.22)",
    "--border-subtle": "rgba(255, 245, 230, 0.10)",
  },
  "midnight-blue": {
    "--surface-rgb": "18, 27, 46",
    "--bubble-in-rgb": "25, 39, 66",
    "--bubble-out-rgb": "28, 92, 138",
    "--dim-color": "8, 14, 28",
    "--text-primary": "#edf6ff",
    "--text-secondary": "#a8c4e3",
    "--accent": "#5ac8fa",
    "--accent-strong": "#82d9ff",
    "--accent-soft": "rgba(90, 200, 250, 0.18)",
    "--accent-text": "#0a1929",
    "--border-color": "rgba(114, 206, 255, 0.24)",
    "--border-subtle": "rgba(186, 226, 255, 0.11)",
  },
};

const DEFAULT_TEMP_CACHE_BUDGET_BYTES = 128 * 1024 * 1024;
const DEFAULT_TRANSFER_BUDGET_BYTES = 512 * 1024 * 1024;

function formatBudgetMiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  const mib = bytes / (1024 * 1024);
  if (mib >= 1024 && Math.abs(mib / 1024 - Math.round(mib / 1024)) < 0.01) {
    return `${Math.round(mib / 1024)} GiB`;
  }
  if (Math.abs(mib - Math.round(mib)) < 0.01) {
    return `${Math.round(mib)} MiB`;
  }
  return `${mib.toFixed(1)} MiB`;
}

function formatSyncTimestamp(tsMs: number | null | undefined): string {
  if (!tsMs || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

export function SettingsPage({
  connection,
  personalization,
  resolvedTheme,
  connected,
  connectionDetail,
  imageCacheBytes,
  backendStorage,
  profileSyncStatus,
  lastProfileSyncedAtMs = null,
  initialSection = "connection",
  sectionNavNonce,
  onSaveConnection,
  onUpdatePersonalization,
  onTriggerProfileSync,
  onClearMemoryCache,
  onClearAllLocalMessages,
  onFetchPairingQr,
}: SettingsPageProps) {
  const platform = detectPlatform();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);

  // Connection section local form states
  const [endpoints, setEndpoints] = useState<RelayEndpointConfig[]>(
    connection.endpoints.length > 0
      ? connection.endpoints
      : [{ url: "http://127.0.0.1:19800", sni: "", cert_sha256: "", label: "本机网关" }]
  );
  const [authToken, setAuthToken] = useState(connection.auth_token);
  const [showToken, setShowToken] = useState(false);
  const [savingConn, setSavingConn] = useState(false);
  const [importText, setImportText] = useState("");
  const [pairingText, setPairingText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Profile & crop modal states
  const [displayNameDraft, setDisplayNameDraft] = useState(personalization.owner_display_name || "主人");
  const [pendingAvatarFile, setPendingAvatarFile] = useState<File | null>(null);
  const [syncingProfile, setSyncingProfile] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // Notifications & storage feedback states
  const [chimePulse, setChimePulse] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [confirmClearMessages, setConfirmClearMessages] = useState(false);
  const [tip, setTip] = useState<string | null>(null);

  useEffect(() => {
    setActiveSection(initialSection);
    setConfirmClearMessages(false);
  }, [initialSection, sectionNavNonce]);

  useEffect(() => {
    setConfirmClearMessages(false);
  }, [activeSection]);

  useEffect(() => {
    if (connection.endpoints.length > 0) {
      setEndpoints(connection.endpoints);
    }
    setAuthToken(connection.auth_token);
  }, [connection]);

  useEffect(() => {
    setDisplayNameDraft(personalization.owner_display_name || "主人");
  }, [personalization.owner_display_name]);

  const batteryIgnored =
    platform === "android" && window.CatLinkAndroid
      ? window.CatLinkAndroid.isIgnoringBatteryOptimizations()
      : null;

  const handleSaveConnectionForm = async () => {
    setSavingConn(true);
    try {
      const cleaned = endpoints
        .map((e) => ({
          ...e,
          url: e.url.trim().replace(/\/+$/, ""),
          sni: (e.sni || "").trim(),
          cert_sha256: (e.cert_sha256 || "").trim().replace(/[:\s]/g, "").toLowerCase(),
          label: (e.label || "").trim(),
        }))
        .filter((e) => e.url.length > 0);
      await onSaveConnection({
        ...connection,
        endpoints: cleaned,
        auth_token: authToken.trim(),
      });
      setTip("连接配置已保存并立即重新建立链路");
    } finally {
      setSavingConn(false);
    }
  };

  const handleToggleGlobalNotifications = async (enabled: boolean) => {
    await onSaveConnection({
      ...connection,
      notifications_enabled: enabled,
    });
    setTip(enabled ? "已开启全局新消息通知提醒" : "已关闭全局新消息通知提醒");
  };

  const handleAutoDetectDesktop = async () => {
    const info = await readLocalGatewayBootstrap();
    if (info.found && info.gateway_url && info.auth_token) {
      const nextEps: RelayEndpointConfig[] = [
        { url: info.gateway_url, sni: "", cert_sha256: "", label: info.source_label || "本机自动发现" },
      ];
      setEndpoints(nextEps);
      setAuthToken(info.auth_token);
      await onSaveConnection({
        ...connection,
        endpoints: nextEps,
        auth_token: info.auth_token,
      });
      setTip("已自动载入本机私有网关配置并建立直连");
    } else {
      setTip("未检测到本地自动引导文件，可手动填入网关地址（如 http://127.0.0.1:19800）与令牌");
    }
  };

  const handleImportPairing = async () => {
    const raw = importText.trim();
    if (!raw) return;
    try {
      const parsed = parseCatLinkPairingInput(raw);
      const nextConn = mergePairingIntoConnection(connection, parsed);
      setEndpoints(nextConn.endpoints);
      setAuthToken(nextConn.auth_token);
      await onSaveConnection(nextConn);
      setImportText("");
      setTip(`配对导入成功（${nextConn.endpoints.length} 条链路），正在建立加密连接`);
    } catch (err) {
      setTip(err instanceof Error ? err.message : "配对串格式不正确，请粘贴 catlink://pair/v1 链接或 JSON");
    }
  };

  const handleGeneratePairing = async () => {
    const qr = await onFetchPairingQr();
    if (qr) {
      setPairingText(qr.uri || qr.qr_text || JSON.stringify(qr, null, 2));
      setTip("已生成手机端 3 秒配对串（包含双云 443 指纹与局域网直连地址）");
    } else {
      const fallback = JSON.stringify(
        {
          version: 1,
          endpoints,
          auth_token: authToken,
          cluster_secret: connection.cluster_secret,
          owner_peer_id: connection.owner_peer_id,
        },
        null,
        2
      );
      setPairingText(fallback);
      setTip("已导出当前连接配对串，复制到手机端一键导入即可");
    }
  };

  const copyPairing = async () => {
    if (!pairingText) return;
    try {
      await navigator.clipboard.writeText(pairingText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard permission errors
    }
  };

  const handleTestChime = () => {
    playSoftNotificationChime();
    setChimePulse(true);
    window.setTimeout(() => setChimePulse(false), 550);
  };

  const handleAvatarSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPendingAvatarFile(file);
  };

  const handleSaveDisplayName = () => {
    const cleaned = displayNameDraft.trim() || "主人";
    setDisplayNameDraft(cleaned);
    onUpdatePersonalization({ owner_display_name: cleaned });
    setTip(`展示昵称已更新为「${cleaned}」`);
  };

  const handleTriggerSync = async () => {
    setSyncingProfile(true);
    try {
      await onTriggerProfileSync();
      setTip("已触发备注名、头像与跨端偏好同步");
    } catch (err) {
      setTip(err instanceof Error ? err.message : "跨端同步暂未完成，请稍后重试");
    } finally {
      setSyncingProfile(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      await onClearMemoryCache();
      setTip("已释放内存图片 LRU 与网关临时预览缓存（文件传输助手独立空间已自动保护）");
    } finally {
      setClearingCache(false);
    }
  };

  // Storage donut telemetry breakdown
  const storageSummary = useMemo(() => {
    const localConfigBytes = estimateLocalStorageFootprintBytes();
    const memImgBytes = Math.max(0, imageCacheBytes);
    const ringBytes = Math.max(0, backendStorage?.ring_store?.totalBytes ?? 0);
    const uploadBytes = Math.max(0, backendStorage?.uploads_cache?.bytes ?? 0);
    const bundleBytes = Math.max(0, backendStorage?.bundle_preview_cache?.bytes ?? 0);
    const gatewayCacheBytes = uploadBytes + bundleBytes;
    const rawTempBudget =
      (backendStorage?.uploads_cache?.budget_bytes ?? 0) +
      (backendStorage?.bundle_preview_cache?.budget_bytes ?? 0);
    const tempCacheBudgetBytes =
      rawTempBudget > 0 ? rawTempBudget : DEFAULT_TEMP_CACHE_BUDGET_BYTES;

    const transferBytes = Math.max(0, backendStorage?.transfer_store?.bytes ?? 0);
    const rawTransferBudget = backendStorage?.transfer_store?.budget_bytes ?? 0;
    const transferBudgetBytes =
      rawTransferBudget > 0 ? rawTransferBudget : DEFAULT_TRANSFER_BUDGET_BYTES;
    const transferFiles =
      backendStorage?.transfer_store?.files ?? backendStorage?.transfer_store?.tracked_items;

    const totalBytes =
      localConfigBytes + memImgBytes + ringBytes + gatewayCacheBytes + transferBytes;

    type StorageSegment = {
      id: string;
      label: string;
      bytes: number;
      color: string;
      detail: string;
      budgetBytes?: number;
      protectedBadge?: string;
      quotaBadge?: string;
    };

    const segments: StorageSegment[] = [
      {
        id: "transfer_store",
        label: "文件传输助手独立空间",
        bytes: transferBytes,
        color: "#10b981",
        budgetBytes: transferBudgetBytes,
        protectedBadge: "清缓存自动保护",
        detail: `已用 ${formatBytes(transferBytes)} / ${formatBudgetMiB(transferBudgetBytes)}${
          transferFiles !== undefined ? `（${transferFiles} 项）` : ""
        } · 清理临时缓存时自动保护，绝不误删`,
      },
      {
        id: "gateway_cache",
        label: "网关临时附件与预览缓存",
        bytes: gatewayCacheBytes,
        color: "#8b5cf6",
        budgetBytes: tempCacheBudgetBytes,
        quotaBadge: `临时上限 ${formatBudgetMiB(tempCacheBudgetBytes)} · 可清理`,
        detail:
          backendStorage?.uploads_cache || backendStorage?.bundle_preview_cache
            ? `上传 ${formatBytes(uploadBytes)} + 预览 ${formatBytes(bundleBytes)} · 临时缓存按 ${formatBudgetMiB(tempCacheBudgetBytes)} 自动轮换回收`
            : `临时文件按 ${formatBudgetMiB(tempCacheBudgetBytes)} 上限自动轮换回收，随时可一键清理`,
      },
      {
        id: "ring",
        label: "网关 7 天消息环库",
        bytes: ringBytes,
        color: "#f59e0b",
        detail: backendStorage?.ring_store
          ? `${backendStorage.ring_store.envelopes} 条消息 · ${backendStorage.ring_store.stateTracks} 条状态跟踪`
          : "连接网关后显示 7 天滚动环库大小",
      },
      {
        id: "memory",
        label: "内存图片 LRU 缓存",
        bytes: memImgBytes,
        color: "#06b6d4",
        detail: "双层 LRU 自动淘汰（气泡缩略图 64 张 / 24 MB + 灯箱原图 6 张 / 48 MB），退出即释放",
      },
      {
        id: "local",
        label: "本机配置与壁纸头像",
        bytes: localConfigBytes,
        color: "#2f9bf4",
        detail: "本地设置、自定义壁纸与裁剪头像（均自动压缩）",
      },
    ];

    return {
      totalBytes,
      tempCacheBudgetBytes,
      transferBytes,
      transferBudgetBytes,
      segments,
    };
  }, [imageCacheBytes, backendStorage]);

  const fontScalePct = Math.round(personalization.font_scale * 100);
  const fontPxPreview = Math.round(14 * personalization.font_scale);
  const safeCustomWallpaperUrl = sanitizeRasterImageDataUrl(personalization.custom_wallpaper_data_url);
  const safeOwnerAvatarUrl = sanitizeRasterImageDataUrl(personalization.owner_avatar_data_url);
  const isCustomWp = personalization.wallpaper_preset === "custom" && Boolean(safeCustomWallpaperUrl);
  const previewWpClass = isCustomWp
    ? ""
    : `catlink-wp-${personalization.wallpaper_preset === "custom" ? "sky-mist" : personalization.wallpaper_preset}`;

  const previewThemeVars = {
    ...PREVIEW_THEME_VARS[resolvedTheme],
    "--bubble-alpha": String(personalization.bubble_opacity),
    "--glass-blur": `${personalization.glass_blur_px}px`,
    "--wallpaper-dim": String(personalization.wallpaper_dim),
    "--font-scale": String(personalization.font_scale),
  } as CSSProperties;

  const syncBadgeMeta = {
    synced: {
      label: "已同步",
      detail: "电脑端与手机端的备注名、自定义头像及外观偏好已保持一致",
      color: "var(--ok)",
      bg: "rgba(18, 184, 134, 0.14)",
    },
    syncing: {
      label: "正在同步…",
      detail: "正在与云端加密配置通道交换最新快照",
      color: "var(--accent-strong)",
      bg: "var(--accent-soft)",
    },
    local_only: {
      label: "仅本地生效",
      detail: "当前尚未完成云端同步，连接在线网关后可一键同步到手机端",
      color: "var(--warn)",
      bg: "rgba(229, 153, 24, 0.14)",
    },
    error: {
      label: "同步异常",
      detail: "上次同步未能完成，请检查网关连通性后点击下方按钮重试",
      color: "var(--danger)",
      bg: "rgba(229, 72, 77, 0.14)",
    },
  }[profileSyncStatus];

  const ownerName = personalization.owner_display_name?.trim() || "主人";
  const ownerInitial = ownerName.slice(0, 1).toUpperCase();

  return (
    <main
      className="flex-1 overflow-y-auto px-3 sm:px-4 md:px-6 pb-28 md:pb-8 min-w-0"
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleAvatarSelected}
      />

      {pendingAvatarFile && (
        <AvatarCropModal
          file={pendingAvatarFile}
          title="裁剪我的气泡头像"
          onConfirm={(res) => {
            onUpdatePersonalization({ owner_avatar_data_url: res.dataUrl });
            setPendingAvatarFile(null);
            setTip(`我的气泡头像已更新（裁剪压缩后仅占 ${formatBytes(res.approxBytes)}）`);
          }}
          onCancel={() => setPendingAvatarFile(null)}
        />
      )}

      <div className="max-w-[1120px] mx-auto space-y-4">
        {/* Top Settings Center Header */}
        <div className="glass-panel rounded-[24px] p-4 sm:p-5 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h1 className="text-[16px] sm:text-[17.5px] font-bold flex items-center gap-2">
              <Sparkles className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
              <span className="truncate">全局设置中心</span>
            </h1>
            <p className="text-[12px] mt-0.5 leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              连线状态：{connected ? "已连线" : "未连接"}（{connectionDetail || "就绪"}） ·{" "}
              {platform === "tauri" ? "桌面客户端" : platform === "android" ? "安卓手机端" : "网页预览端"}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <span
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11.5px] font-medium"
              style={{
                background: connected ? "rgba(18, 184, 134, 0.14)" : "rgba(229, 153, 24, 0.14)",
                color: connected ? "var(--ok)" : "var(--warn)",
              }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{ background: connected ? "var(--ok)" : "var(--warn)" }}
              />
              <span>{connected ? "加密链路畅通" : "等待连线"}</span>
            </span>
            {personalization.global_notify_mode === "dnd" && (
              <span
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium"
                style={{ background: "rgba(229, 153, 24, 0.16)", color: "var(--warn)" }}
              >
                <MoonStar className="w-3 h-3" />
                <span>勿扰中</span>
              </span>
            )}
          </div>
        </div>

        {/* Feedback Toast Banner */}
        {tip && (
          <div
            className="anim-pop glass-panel rounded-2xl px-4 py-2.5 text-[12px] font-medium flex items-center justify-between gap-2"
            style={{ color: "var(--accent-strong)" }}
          >
            <span className="min-w-0 break-words">{tip}</span>
            <button
              type="button"
              onClick={() => setTip(null)}
              className="text-[11px] opacity-70 hover:opacity-100 shrink-0 cursor-pointer"
            >
              关闭
            </button>
          </div>
        )}

        {/* Mobile Top Horizontal Pill Category Bar (< md) */}
        <nav
          aria-label="设置分类"
          className="md:hidden flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1"
        >
          {SECTIONS.map((sec) => {
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => setActiveSection(sec.id)}
                className="spring-btn shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer"
                style={{
                  background: active ? "var(--accent)" : "rgba(var(--surface-elevated-rgb), var(--panel-alpha))",
                  color: active ? "var(--accent-text)" : "var(--text-primary)",
                  border: active ? "1px solid transparent" : "1px solid var(--border-color)",
                }}
              >
                {sec.icon("w-3.5 h-3.5 shrink-0")}
                <span>{sec.shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {/* Main Responsive Layout: Left Category Sidebar (md+) + Right Detail Content */}
        <div className="flex flex-col md:flex-row gap-4 items-start min-w-0">
          {/* Desktop Left Category Menu */}
          <aside className="hidden md:block md:w-[214px] lg:w-[236px] shrink-0 md:sticky md:top-3">
            <nav
              aria-label="设置分类导航"
              className="glass-panel rounded-[24px] p-2.5 space-y-1"
            >
              {SECTIONS.map((sec) => {
                const active = activeSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => setActiveSection(sec.id)}
                    className="spring-btn w-full text-left px-3 py-2.5 rounded-[16px] flex items-center gap-2.5 cursor-pointer"
                    style={{
                      background: active ? "var(--accent)" : "transparent",
                      color: active ? "var(--accent-text)" : "var(--text-primary)",
                    }}
                  >
                    <div
                      className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                      style={{
                        background: active ? "rgba(255,255,255,0.22)" : "rgba(var(--surface-rgb), 0.45)",
                      }}
                    >
                      {sec.icon("w-4 h-4")}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-semibold truncate">{sec.label}</div>
                      <div
                        className="text-[10.5px] truncate mt-0.5"
                        style={{ opacity: active ? 0.88 : 0.65 }}
                      >
                        {sec.desc}
                      </div>
                    </div>
                  </button>
                );
              })}
            </nav>
          </aside>

          {/* Right Active Section Content Area */}
          <div className="flex-1 min-w-0 w-full space-y-4">
            {/* ==================== 1. CONNECTION & MULTI-CLOUD PAIRING ==================== */}
            {activeSection === "connection" && (
              <>
                {/* Platform Quick Actions / Status Card */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
                        <Wifi className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>连线诊断与本机发现</span>
                      </h2>
                      <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        支持局域网毫秒直连与多云 443 加密通道自动故障切换
                      </p>
                    </div>
                    {platform === "tauri" && (
                      <button
                        type="button"
                        onClick={() => void handleAutoDetectDesktop()}
                        className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>自动读取本机网关</span>
                      </button>
                    )}
                  </div>

                  {/* Android Battery Optimization Keep-Alive Guide */}
                  {platform === "android" && (
                    <div
                      className="p-3.5 rounded-2xl flex items-center justify-between gap-3 flex-wrap"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.45)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="font-semibold text-[12.5px] flex items-center gap-1.5">
                          <BatteryCharging className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} />
                          <span>安卓后台保活与锁屏秒收提醒</span>
                        </div>
                        <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                          电池优化白名单：{batteryIgnored ? "已放行（锁屏可即时收信）" : "未放行，锁屏后可能延迟收信"}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => window.CatLinkAndroid?.openBatteryOptimizationSettings()}
                        className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer shrink-0"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        去放行保活
                      </button>
                    </div>
                  )}
                </section>

                {/* Endpoint List & Bearer Token */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[13.5px] font-semibold">网关与双云 443 端点列表</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEndpoints((prev) => [
                          ...prev,
                          { url: "", sni: "catrelay-v1.internal", cert_sha256: "", label: "备用云节点" },
                        ])
                      }
                      className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>新增节点</span>
                    </button>
                  </div>

                  <div className="space-y-2.5">
                    {endpoints.map((ep, idx) => (
                      <div
                        key={idx}
                        className="p-3 rounded-2xl space-y-2"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.42)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                          <input
                            type="text"
                            value={ep.label || ""}
                            onChange={(e) =>
                              setEndpoints((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, label: e.target.value } : item))
                              )
                            }
                            placeholder="备注名（如 局域网 / 云节点443）"
                            className="w-full sm:w-36 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[12px] min-w-0"
                            style={{ color: "var(--text-primary)" }}
                          />
                          <div className="flex items-center gap-2 flex-1 min-w-0">
                            <input
                              type="text"
                              value={ep.url}
                              onChange={(e) =>
                                setEndpoints((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, url: e.target.value } : item))
                                )
                              }
                              placeholder="http://127.0.0.1:19800 或 https://<云IP>:443"
                              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[12px]"
                              style={{ color: "var(--text-primary)" }}
                            />
                            {endpoints.length > 1 && (
                              <button
                                type="button"
                                aria-label="删除节点"
                                onClick={() => setEndpoints((prev) => prev.filter((_, i) => i !== idx))}
                                className="p-1.5 rounded-xl opacity-70 hover:opacity-100 cursor-pointer shrink-0"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={ep.sni || ""}
                            onChange={(e) =>
                              setEndpoints((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, sni: e.target.value } : item))
                              )
                            }
                            placeholder="可选 TLS SNI（如 catrelay-v1.internal）"
                            className="w-full min-w-0 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[11.5px]"
                            style={{ color: "var(--text-primary)" }}
                          />
                          <input
                            type="text"
                            value={ep.cert_sha256 || ""}
                            onChange={(e) =>
                              setEndpoints((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, cert_sha256: e.target.value } : item
                                )
                              )
                            }
                            placeholder="可选证书 SHA-256 指纹（64 位十六进制）"
                            className="w-full min-w-0 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[11.5px] font-mono"
                            style={{ color: "var(--text-primary)" }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Bearer Token */}
                  <div className="space-y-1.5">
                    <label className="text-[12px] font-medium flex items-center gap-1.5">
                      <Shield className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                      <span>访问令牌（Bearer Token · 仅存本机私有存储区）</span>
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type={showToken ? "text" : "password"}
                        value={authToken}
                        onChange={(e) => setAuthToken(e.target.value)}
                        placeholder="填入本机网关或云阵列访问令牌"
                        className="flex-1 min-w-0 px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12.5px] font-mono"
                        style={{ color: "var(--text-primary)" }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowToken((v) => !v)}
                        aria-label={showToken ? "隐藏令牌" : "显示令牌"}
                        className="glass-chrome spring-btn p-2 rounded-xl cursor-pointer shrink-0"
                      >
                        {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      disabled={savingConn}
                      onClick={() => void handleSaveConnectionForm()}
                      className="spring-btn px-5 py-2 rounded-full text-[12.5px] font-semibold cursor-pointer disabled:opacity-60"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      {savingConn ? "正在保存并重连…" : "保存连接并重连"}
                    </button>
                  </div>
                </section>

                {/* 3-Second Mobile Pairing Import / Export */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                      <QrCode className="w-4 h-4" style={{ color: "var(--accent)" }} />
                      <span>手机 3 秒一键配对（导入 / 导出）</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleGeneratePairing()}
                      className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer shrink-0"
                    >
                      导出配对配置串
                    </button>
                  </div>

                  <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                    在桌面端导出包含局域网直连、双云 443 证书指纹与访问令牌的配对串，在手机端粘贴即可 3 秒完成加密配对。
                  </p>

                  {pairingText && (
                    <div className="space-y-2">
                      <pre className="p-3 rounded-2xl bg-black/20 text-[11px] font-mono overflow-x-auto max-h-40 selectable-text">
                        {pairingText}
                      </pre>
                      <button
                        type="button"
                        onClick={() => void copyPairing()}
                        className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copied ? "已复制到剪贴板" : "复制配对串"}</span>
                      </button>
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={importText}
                      onChange={(e) => setImportText(e.target.value)}
                      placeholder="粘贴 catlink://pair/v1 配对链接或 JSON，一键导入…"
                      className="flex-1 min-w-0 px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12px]"
                      style={{ color: "var(--text-primary)" }}
                    />
                    <button
                      type="button"
                      onClick={() => void handleImportPairing()}
                      className="spring-btn px-4 py-2 rounded-full text-[12px] font-medium cursor-pointer shrink-0"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      一键导入
                    </button>
                  </div>
                </section>
              </>
            )}

            {/* ==================== 2. NOTIFICATIONS & DND ==================== */}
            {activeSection === "notifications" && (
              <>
                <section className="glass-panel rounded-[24px] p-4 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
                        <Bell className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>全局新消息通知总开关</span>
                      </h2>
                      <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        控制桌面系统通知、托盘提醒与移动端锁屏推送是否启用
                      </p>
                    </div>
                    <TogglePill
                      checked={connection.notifications_enabled}
                      onChange={(v) => void handleToggleGlobalNotifications(v)}
                    />
                  </div>

                  {/* Normal vs DND Mode Selector */}
                  <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                    <div className="text-[12.5px] font-semibold">提醒模式切换</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          onUpdatePersonalization({ global_notify_mode: "normal" });
                          setTip("已切换至「正常提醒模式」");
                        }}
                        className="spring-btn text-left p-3.5 rounded-2xl cursor-pointer space-y-1"
                        style={{
                          background:
                            personalization.global_notify_mode === "normal"
                              ? "rgba(var(--surface-rgb), 0.65)"
                              : "rgba(var(--surface-rgb), 0.36)",
                          border:
                            personalization.global_notify_mode === "normal"
                              ? "1.5px solid var(--accent)"
                              : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[13px] flex items-center gap-1.5">
                            <Bell className="w-4 h-4" style={{ color: "var(--accent)" }} />
                            <span>正常模式</span>
                          </span>
                          {personalization.global_notify_mode === "normal" && (
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px] font-medium"
                              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                            >
                              当前启用
                            </span>
                          )}
                        </div>
                        <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                          按各会话单独设定的提醒级别正常响铃、弹窗并显示未读红点。
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          onUpdatePersonalization({ global_notify_mode: "dnd" });
                          setTip("已开启「全局勿扰模式」，暂停响铃与系统弹窗");
                        }}
                        className="spring-btn text-left p-3.5 rounded-2xl cursor-pointer space-y-1"
                        style={{
                          background:
                            personalization.global_notify_mode === "dnd"
                              ? "rgba(var(--surface-rgb), 0.65)"
                              : "rgba(var(--surface-rgb), 0.36)",
                          border:
                            personalization.global_notify_mode === "dnd"
                              ? "1.5px solid var(--warn)"
                              : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[13px] flex items-center gap-1.5">
                            <BellOff className="w-4 h-4" style={{ color: "var(--warn)" }} />
                            <span>勿扰模式</span>
                          </span>
                          {personalization.global_notify_mode === "dnd" && (
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px] font-medium"
                              style={{ background: "rgba(229, 153, 24, 0.16)", color: "var(--warn)" }}
                            >
                              勿扰中
                            </span>
                          )}
                        </div>
                        <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                          全局暂停响铃与弹窗打扰，仍照常在后台接收消息并保留列表未读计数。
                        </p>
                      </button>
                    </div>
                  </div>

                  {/* Sound + Preview Toggles */}
                  <div className="space-y-2.5 pt-1 border-t border-[var(--border-subtle)]">
                    <div
                      className="p-3.5 rounded-2xl flex items-center justify-between gap-3 flex-wrap"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
                          <Volume2 className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                          <span>新消息清脆提示音</span>
                        </div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          收到重要会话消息时播放柔和轻音，不刺耳不扰人
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <button
                          type="button"
                          onClick={handleTestChime}
                          className={`glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer ${
                            chimePulse ? "scale-95" : ""
                          }`}
                          style={{ color: "var(--accent-strong)" }}
                        >
                          <Volume2 className={`w-3.5 h-3.5 ${chimePulse ? "animate-pulse" : ""}`} />
                          <span>试听一声</span>
                        </button>
                        <TogglePill
                          checked={personalization.sound_enabled}
                          onChange={(v) => onUpdatePersonalization({ sound_enabled: v })}
                        />
                      </div>
                    </div>

                    <div
                      className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold">通知栏与弹窗显示消息正文预览</div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          关闭后锁屏和系统通知仅提示「收到一条新消息」，防止旁人窥屏
                        </div>
                      </div>
                      <TogglePill
                        checked={personalization.show_notif_preview}
                        onChange={(v) => onUpdatePersonalization({ show_notif_preview: v })}
                      />
                    </div>
                  </div>
                </section>

                {/* 4-Tier Per-Conversation Rules + Message Assistant Explanation */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                      <Inbox className="w-4 h-4" style={{ color: "var(--accent)" }} />
                      <span>四档单会话提醒与「消息助手」收纳规则</span>
                    </div>
                    <span className="text-[11px] opacity-70">可在任意会话内随时切换</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {NOTIFY_MODE_ORDER.map((modeKey) => {
                      const meta = NOTIFY_MODE_META[modeKey];
                      return (
                        <div
                          key={modeKey}
                          className="p-3 rounded-2xl space-y-1"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.42)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-center gap-2 text-[12.5px] font-semibold">
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ background: NOTIFY_MODE_DOT_COLORS[modeKey] }}
                            />
                            <span>{meta.label}</span>
                            <span className="text-[10.5px] opacity-60 font-normal">({meta.shortLabel})</span>
                          </div>
                          <p className="text-[11.5px] leading-relaxed pl-4.5" style={{ color: "var(--text-secondary)" }}>
                            {meta.description}
                          </p>
                        </div>
                      );
                    })}
                  </div>

                  <div
                    className="p-3 rounded-2xl text-[11.5px] leading-relaxed"
                    style={{
                      background: "var(--accent-soft)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    小提示：将低频交流板或状态通知设为「收录到消息助手」后，它们会统一折叠进顶部消息助手入口，不再刷屏主消息列表，需要时一键点开集中阅览。
                  </div>
                </section>
              </>
            )}

            {/* ==================== 3. GENERAL & CHAT EXPERIENCE ==================== */}
            {activeSection === "general" && (
              <>
                {/* QQ-Inspired Real Dual-Bubble Font Size Preview + Slider */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                      <Type className="w-4 h-4" style={{ color: "var(--accent)" }} />
                      <span>全局聊天字体大小与实时双人气泡预览</span>
                    </div>
                    <span
                      className="px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold tabular-nums"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      {fontScalePct}% · {fontPxPreview}px
                    </span>
                  </div>

                  {/* Live Dual-Person Chat Font Preview Stage */}
                  <div
                    style={{
                      ...previewThemeVars,
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-color)",
                    }}
                    className="relative rounded-[20px] overflow-hidden p-3.5 sm:p-4 space-y-3"
                  >
                    <div
                      className={`absolute inset-0 ${previewWpClass}`}
                      style={
                        isCustomWp && safeCustomWallpaperUrl
                          ? {
                              backgroundImage: `url("${safeCustomWallpaperUrl}")`,
                              backgroundSize: "cover",
                              backgroundPosition: "center",
                            }
                          : undefined
                      }
                    />
                    <div
                      className="absolute inset-0 pointer-events-none"
                      style={{ background: "rgba(var(--dim-color), var(--wallpaper-dim))" }}
                    />

                    <div className="relative z-10 space-y-3">
                      {/* Incoming Bubble (top-aligned avatar) */}
                      <div className="flex items-start gap-2.5">
                        <div
                          className="w-8 h-8 rounded-full shrink-0 flex items-center justify-center font-bold text-[12px] shadow-sm mt-0.5"
                          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                        >
                          星
                        </div>
                        <div className="min-w-0 max-w-[82%]">
                          <div className="mb-1 flex items-center">
                            <span className="catlink-sender-chip px-2 py-0.5 rounded-full text-[11px] font-semibold">
                              星海助手
                            </span>
                          </div>
                          <div
                            className={`glass-bubble-in rounded-[18px] rounded-tl-[5px] ${
                              personalization.compact_bubbles ? "px-3 py-1.5" : "px-3.5 py-2.5"
                            }`}
                            style={{
                              fontSize: `calc(13.5px * var(--font-scale))`,
                              lineHeight: personalization.compact_bubbles ? 1.42 : 1.56,
                            }}
                          >
                            拖动下方字号滑块，这里的气泡文字会同步缩放，方便挑出最护眼舒适的阅读大小。
                          </div>
                        </div>
                      </div>

                      {/* Outgoing Bubble (top-aligned owner avatar) */}
                      <div className="flex items-start justify-end gap-2.5">
                        <div className="min-w-0 max-w-[80%] flex flex-col items-end">
                          <div
                            className={`glass-bubble-out rounded-[18px] rounded-tr-[5px] ${
                              personalization.compact_bubbles ? "px-3 py-1.5" : "px-3.5 py-2.5"
                            }`}
                            style={{
                              fontSize: `calc(13.5px * var(--font-scale))`,
                              lineHeight: personalization.compact_bubbles ? 1.42 : 1.56,
                            }}
                          >
                            这个大小刚刚好！长段落代码与消息读起来都很清楚。
                          </div>
                          <div className="flex items-center gap-1 mt-1 px-1 text-[10.5px] opacity-75">
                            <span>已送达</span>
                            <CheckCheck className="w-3 h-3" style={{ color: "var(--accent-strong)" }} />
                          </div>
                        </div>
                        {safeOwnerAvatarUrl ? (
                          <img
                            src={safeOwnerAvatarUrl}
                            alt={ownerName}
                            className="w-8 h-8 rounded-full object-cover shrink-0 shadow-sm mt-0.5"
                          />
                        ) : (
                          <div
                            className="w-8 h-8 rounded-full shrink-0 flex items-center justify-center font-bold text-[12px] shadow-sm mt-0.5"
                            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                          >
                            {ownerInitial}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Font Scale Slider + Quick Presets */}
                  <div className="space-y-2.5">
                    <div className="flex items-center gap-3">
                      <span className="text-[11px] font-semibold opacity-70 shrink-0">A</span>
                      <input
                        type="range"
                        min={85}
                        max={130}
                        step={5}
                        value={fontScalePct}
                        onChange={(e) =>
                          onUpdatePersonalization({ font_scale: Number(e.target.value) / 100 })
                        }
                        className="flex-1 accent-[var(--accent)] cursor-pointer"
                      />
                      <span className="text-[16px] font-bold opacity-85 shrink-0">A</span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {FONT_QUICK_PRESETS.map((preset) => {
                        const active = fontScalePct === preset.pct;
                        return (
                          <button
                            key={preset.pct}
                            type="button"
                            onClick={() => onUpdatePersonalization({ font_scale: preset.pct / 100 })}
                            className="spring-btn px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
                            style={{
                              background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                              color: active ? "var(--accent-text)" : "var(--text-secondary)",
                            }}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </section>

                {/* Send Key Shortcut + Burst Merge Window */}
                <section className="glass-panel rounded-[24px] p-4 space-y-4">
                  {/* Send Key Choice */}
                  <div className="space-y-2">
                    <div className="text-[13px] font-semibold flex items-center gap-1.5">
                      <Keyboard className="w-4 h-4" style={{ color: "var(--accent)" }} />
                      <span>发送消息快捷键</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => onUpdatePersonalization({ send_on_enter: true })}
                        className="spring-btn text-left p-3 rounded-2xl cursor-pointer"
                        style={{
                          background: personalization.send_on_enter
                            ? "rgba(var(--surface-rgb), 0.65)"
                            : "rgba(var(--surface-rgb), 0.36)",
                          border: personalization.send_on_enter
                            ? "1.5px solid var(--accent)"
                            : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="text-[12.5px] font-semibold">Enter 发送</div>
                        <div className="text-[11px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          按 Enter 立即发送，Shift + Enter 换行
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => onUpdatePersonalization({ send_on_enter: false })}
                        className="spring-btn text-left p-3 rounded-2xl cursor-pointer"
                        style={{
                          background: !personalization.send_on_enter
                            ? "rgba(var(--surface-rgb), 0.65)"
                            : "rgba(var(--surface-rgb), 0.36)",
                          border: !personalization.send_on_enter
                            ? "1.5px solid var(--accent)"
                            : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="text-[12.5px] font-semibold">Ctrl + Enter 发送</div>
                        <div className="text-[11px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          按 Enter 自然换行，Ctrl + Enter 发送（适合长文输入）
                        </div>
                      </button>
                    </div>
                  </div>

                  {/* Burst Merge Window */}
                  <div className="space-y-2.5 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-[13px] font-semibold flex items-center gap-1.5">
                        <Timer className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>连发短窗聚合时间（防打碎模型回复）</span>
                      </div>
                      <span
                        className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {personalization.burst_merge_ms <= 0
                          ? "已关闭"
                          : `${(personalization.burst_merge_ms / 1000).toFixed(1)} 秒短窗`}
                      </span>
                    </div>

                    <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                      习惯把一句话拆成两三条连发时，系统会在短窗内将连续消息自动聚合成一条完整上下文再投递给 AI 对话，避免模型抢答或把回复拆得支离破碎。
                    </p>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {BURST_OPTIONS.map((opt) => {
                        const active = personalization.burst_merge_ms === opt.ms;
                        return (
                          <button
                            key={opt.ms}
                            type="button"
                            onClick={() => onUpdatePersonalization({ burst_merge_ms: opt.ms })}
                            className="spring-btn text-left p-2.5 rounded-2xl cursor-pointer space-y-1"
                            style={{
                              background: active
                                ? "rgba(var(--surface-rgb), 0.68)"
                                : "rgba(var(--surface-rgb), 0.36)",
                              border: active
                                ? "1.5px solid var(--accent)"
                                : "1px solid var(--border-subtle)",
                            }}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="text-[12.5px] font-semibold">{opt.label}</span>
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                                style={{
                                  background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.55)",
                                  color: active ? "var(--accent-text)" : "var(--text-secondary)",
                                }}
                              >
                                {opt.tag}
                              </span>
                            </div>
                            <div className="text-[10.5px] leading-snug" style={{ color: "var(--text-secondary)" }}>
                              {opt.desc}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Media & Voice Switches */}
                  <div className="space-y-2.5 pt-2 border-t border-[var(--border-subtle)]">
                    <div
                      className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
                          <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                          <span>自动加载图片与媒体缩略图</span>
                        </div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          开启后在聊天流内自动渲染图片预览（非 Wi-Fi 省流可关闭，改为点击按需加载）
                        </div>
                      </div>
                      <TogglePill
                        checked={personalization.auto_download_media}
                        onChange={(v) => onUpdatePersonalization({ auto_download_media: v })}
                      />
                    </div>

                    <div
                      className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
                          <Mic className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                          <span>语音消息自动附带文字转写</span>
                        </div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          发送或接收语音条时自动附带转文字内容，便于静音阅读与对话理解
                        </div>
                      </div>
                      <TogglePill
                        checked={personalization.voice_to_text_enabled}
                        onChange={(v) => onUpdatePersonalization({ voice_to_text_enabled: v })}
                      />
                    </div>
                  </div>
                </section>
              </>
            )}

            {/* ==================== 4. PROFILE & CROSS-DEVICE SYNC ==================== */}
            {activeSection === "profile" && (
              <>
                <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4">
                  <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                    <UserCircle2 className="w-4 h-4" style={{ color: "var(--accent)" }} />
                    <span>我的个人资料</span>
                  </div>

                  {/* Avatar + Display Name Editor */}
                  <div
                    className="p-4 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center gap-4"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.42)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center gap-3.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => avatarInputRef.current?.click()}
                        title="点击裁剪更换我的头像"
                        className="relative group w-16 h-16 rounded-full overflow-hidden shrink-0 cursor-pointer shadow-md"
                        style={{ border: "2px solid var(--accent)" }}
                      >
                        {safeOwnerAvatarUrl ? (
                          <img
                            src={safeOwnerAvatarUrl}
                            alt={ownerName}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div
                            className="w-full h-full flex items-center justify-center text-[22px] font-bold"
                            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                          >
                            {ownerInitial}
                          </div>
                        )}
                        <div className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white">
                          <Camera className="w-5 h-5" />
                        </div>
                      </button>

                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => avatarInputRef.current?.click()}
                            className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                          >
                            <Camera className="w-3.5 h-3.5" />
                            <span>{personalization.owner_avatar_data_url ? "裁剪更换头像" : "上传头像"}</span>
                          </button>
                          {personalization.owner_avatar_data_url && (
                            <button
                              type="button"
                              onClick={() => {
                                onUpdatePersonalization({ owner_avatar_data_url: null });
                                setTip("已恢复默认气泡头像");
                              }}
                              className="glass-chrome spring-btn px-2.5 py-1.5 rounded-full text-[11.5px] cursor-pointer"
                            >
                              恢复默认
                            </button>
                          )}
                        </div>
                        <div className="text-[11px] opacity-70">
                          支持交互式圆形拖拽缩放裁剪，自动压缩同步至手机端
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Display Name Input */}
                  <div className="space-y-2">
                    <label className="text-[12px] font-semibold block">我的展示昵称</label>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={displayNameDraft}
                        maxLength={24}
                        onChange={(e) => setDisplayNameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleSaveDisplayName();
                        }}
                        placeholder="输入气泡与交流板中展示的昵称"
                        className="flex-1 min-w-0 px-3.5 py-2 rounded-2xl bg-black/5 outline-none text-[13px]"
                        style={{ color: "var(--text-primary)" }}
                      />
                      <button
                        type="button"
                        onClick={handleSaveDisplayName}
                        className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold cursor-pointer shrink-0"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        保存昵称
                      </button>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] opacity-70 flex-wrap">
                      <span>当前通信标识：</span>
                      <code className="px-2 py-0.5 rounded-md bg-black/10 font-mono text-[11px]">
                        {connection.owner_peer_id}
                      </code>
                    </div>
                  </div>
                </section>

                {/* Cross-Device Cloud Profile Sync Card */}
                <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="space-y-1 min-w-0">
                      <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                        {profileSyncStatus === "error" ? (
                          <AlertCircle className="w-4 h-4" style={{ color: "var(--danger)" }} />
                        ) : profileSyncStatus === "local_only" ? (
                          <CloudOff className="w-4 h-4" style={{ color: "var(--warn)" }} />
                        ) : (
                          <Cloud className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        )}
                        <span>跨端配置云同步（电脑 ↔ 手机）</span>
                      </div>
                      <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                        {syncBadgeMeta.detail}
                      </p>
                    </div>

                    <span
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11.5px] font-semibold shrink-0"
                      style={{ background: syncBadgeMeta.bg, color: syncBadgeMeta.color }}
                    >
                      <span
                        className={`w-2 h-2 rounded-full ${profileSyncStatus === "syncing" ? "animate-pulse" : ""}`}
                        style={{ background: syncBadgeMeta.color }}
                      />
                      <span>{syncBadgeMeta.label}</span>
                    </span>
                  </div>

                  <div
                    className="p-3.5 rounded-2xl space-y-2 text-[11.5px]"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.42)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-medium">已纳入同步清单的个人数据</span>
                      <span className="opacity-70 tabular-nums">
                        {lastProfileSyncedAtMs && lastProfileSyncedAtMs > 0
                          ? `最近同步：${formatSyncTimestamp(lastProfileSyncedAtMs)}`
                          : "当前仅本地生效，等待网关开启云漫游"}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {[
                        "我的昵称与头像",
                        `对话备注（${Object.keys(personalization.entity_aliases || {}).length} 项）`,
                        `对话头像（${Object.keys(personalization.entity_avatars || {}).length} 项）`,
                        `自定义表情（${personalization.custom_stickers.length} 个）`,
                        "置顶与四档提醒",
                        "主题与透明度偏好",
                        "发送键与连发短窗",
                      ].map((chip) => (
                        <span
                          key={chip}
                          className="px-2.5 py-1 rounded-full text-[11px]"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.55)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          {chip}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <span className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                      采用时间戳双向对比合并，绝不互相误覆盖最新修改
                    </span>
                    <button
                      type="button"
                      disabled={syncingProfile || profileSyncStatus === "syncing"}
                      onClick={() => void handleTriggerSync()}
                      className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          syncingProfile || profileSyncStatus === "syncing" ? "animate-spin" : ""
                        }`}
                      />
                      <span>立即同步备注 / 头像 / 偏好到手机</span>
                    </button>
                  </div>
                </section>
              </>
            )}

            {/* ==================== 5. STORAGE SPACE & ZERO JUNK ==================== */}
            {activeSection === "storage" && (
              <>
                <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
                        <HardDrive className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>存储空间分布与零垃圾管理</span>
                      </h2>
                      <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        全链路严格实行有界 LRU 封顶与 7 天环库滚动，绝不产生失控磁盘垃圾
                      </p>
                    </div>
                    <span
                      className="px-3 py-1 rounded-full text-[11.5px] font-semibold"
                      style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
                    >
                      轻量化健康运行
                    </span>
                  </div>

                  {/* QQ-Style SVG Donut Storage Dashboard */}
                  <div className="flex flex-col sm:flex-row items-center gap-5 sm:gap-6 min-w-0">
                    <StorageDonutGauge
                      totalBytes={storageSummary.totalBytes}
                      segments={storageSummary.segments}
                    />

                    {/* Breakdown Legend Cards */}
                    <div className="flex-1 w-full min-w-0 grid grid-cols-1 gap-2.5">
                      {storageSummary.segments.map((seg) => {
                        const isTransferSeg = seg.id === "transfer_store";
                        const hasBudget = Boolean(seg.budgetBytes && seg.budgetBytes > 0);
                        const sharePct =
                          storageSummary.totalBytes > 0
                            ? Math.round((seg.bytes / storageSummary.totalBytes) * 100)
                            : 0;
                        const quotaPctRaw = hasBudget
                          ? (seg.bytes / seg.budgetBytes!) * 100
                          : sharePct;
                        const barPct = Math.min(100, Math.max(0, quotaPctRaw));
                        const quotaPctLabel =
                          quotaPctRaw > 0 && quotaPctRaw < 1 ? "<1%" : `${Math.round(barPct)}%`;
                        const displayPctText = hasBudget
                          ? `占配额 ${quotaPctLabel}`
                          : `占当前占用 ${sharePct}%`;

                        return (
                          <div
                            key={seg.id}
                            className="p-3 rounded-2xl space-y-1.5 min-w-0"
                            style={{
                              background: isTransferSeg
                                ? "linear-gradient(135deg, rgba(6, 182, 212, 0.11) 0%, rgba(16, 185, 129, 0.09) 100%)"
                                : "rgba(var(--surface-rgb), 0.44)",
                              border: isTransferSeg
                                ? "1px solid rgba(20, 184, 166, 0.34)"
                                : "1px solid var(--border-subtle)",
                            }}
                          >
                            <div className="flex items-center justify-between gap-x-2 gap-y-1 flex-wrap">
                              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                <span
                                  className="w-2.5 h-2.5 rounded-full shrink-0"
                                  style={{ background: seg.color }}
                                />
                                <span className="text-[12.5px] font-semibold break-words">
                                  {seg.label}
                                </span>
                                {seg.protectedBadge && (
                                  <span
                                    className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                                    style={{
                                      background: "rgba(16, 185, 129, 0.16)",
                                      color: "var(--ok)",
                                    }}
                                  >
                                    <ShieldCheck className="w-2.5 h-2.5" />
                                    <span>{seg.protectedBadge}</span>
                                  </span>
                                )}
                                {seg.quotaBadge && (
                                  <span
                                    className="inline-flex items-center px-1.5 py-[1px] rounded-full text-[10px] font-medium shrink-0"
                                    style={{
                                      background: "rgba(139, 92, 246, 0.14)",
                                      color: "var(--text-secondary)",
                                    }}
                                  >
                                    {seg.quotaBadge}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                                <span className="text-[12px] sm:text-[12.5px] font-bold">
                                  {seg.budgetBytes
                                    ? `${formatBytes(seg.bytes)} / ${formatBudgetMiB(seg.budgetBytes)}`
                                    : formatBytes(seg.bytes)}
                                </span>
                                <span className="text-[10.5px] opacity-65">({displayPctText})</span>
                              </div>
                            </div>
                            <div className="h-1.5 rounded-full bg-black/10 overflow-hidden">
                              <div
                                className="h-full rounded-full transition-all duration-300"
                                style={{
                                  width: `${seg.bytes > 0 ? Math.max(4, barPct) : 0}%`,
                                  background: isTransferSeg
                                    ? "linear-gradient(90deg, #06b6d4 0%, #10b981 100%)"
                                    : seg.color,
                                }}
                              />
                            </div>
                            <div className="text-[11px] opacity-75 leading-relaxed break-words">
                              {seg.detail}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Storage Boundary Notice: Temp Cache (128 MiB) vs Transfer Assistant (512 MiB) */}
                  <div
                    className="p-3 rounded-2xl flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
                    style={{
                      background: "rgba(16, 185, 129, 0.10)",
                      border: "1px solid rgba(20, 184, 166, 0.26)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <ShieldCheck
                      className="w-4 h-4 shrink-0 mt-0.5"
                      style={{ color: "var(--ok)" }}
                    />
                    <span className="min-w-0 break-words">
                      <strong style={{ color: "var(--text-primary)" }}>清晰存储边界：</strong>
                      临时附件缓存（上限 {formatBudgetMiB(storageSummary.tempCacheBudgetBytes)}）支持随时一键清理；文件传输助手独立空间（{formatBudgetMiB(storageSummary.transferBudgetBytes)}）隔离存储，清理临时缓存时自动保护，绝不误删。
                    </span>
                  </div>

                  {/* Action Controls */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[var(--border-subtle)]">
                    <div
                      className="p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold">清理图片与临时附件预览缓存</div>
                        <p className="text-[11.5px] mt-1 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                          立刻释放前端内存图片 LRU 与网关临时预览缓存（上限{" "}
                          {formatBudgetMiB(storageSummary.tempCacheBudgetBytes)}），自动保护个人设置、聊天记录及{" "}
                          {formatBudgetMiB(storageSummary.transferBudgetBytes)} 文件传输助手独立空间。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={clearingCache}
                        onClick={() => void handleClearCache()}
                        className="spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>{clearingCache ? "正在清理…" : "一键清理临时缓存"}</span>
                      </button>
                    </div>

                    <div
                      className="p-3.5 rounded-2xl flex flex-col justify-between gap-3"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div>
                        <div className="text-[13px] font-semibold">清空当前窗口消息视图缓存</div>
                        <p className="text-[11.5px] mt-1 leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                          释放本窗口内存里已载入的消息列表（不会删除网关与云端 7 天历史，切回会话即可重新拉取）。
                        </p>
                      </div>
                      {!confirmClearMessages ? (
                        <button
                          type="button"
                          onClick={() => setConfirmClearMessages(true)}
                          className="glass-chrome spring-btn self-start px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                          style={{ color: "var(--danger)" }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>清空当前窗口缓存</span>
                        </button>
                      ) : (
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() => {
                              onClearAllLocalMessages();
                              setConfirmClearMessages(false);
                              setTip("已清空当前窗口内存消息缓存，重新点选会话即可刷新加载");
                            }}
                            className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer text-white"
                            style={{ background: "var(--danger)" }}
                          >
                            确认清空
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmClearMessages(false)}
                            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

function TogglePill({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="spring-btn w-11 h-6 rounded-full p-0.5 transition-colors cursor-pointer shrink-0"
      style={{ background: checked ? "var(--accent)" : "rgba(128,148,178,0.36)" }}
    >
      <span
        className="block w-5 h-5 rounded-full bg-white shadow transition-transform"
        style={{ transform: checked ? "translateX(20px)" : "translateX(0px)" }}
      />
    </button>
  );
}

function StorageDonutGauge({
  totalBytes,
  segments,
}: {
  totalBytes: number;
  segments: Array<{ id: string; label: string; bytes: number; color: string }>;
}) {
  const size = 188;
  const strokeWidth = 20;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  // Build non-overlapping arc segments with slight visual minimum slice when > 0
  let accumulated = 0;
  const arcs =
    totalBytes > 0
      ? segments
          .filter((s) => s.bytes > 0)
          .map((s) => {
            const fraction = s.bytes / totalBytes;
            const length = Math.max(4, fraction * circumference);
            const offset = accumulated;
            accumulated += length;
            return {
              ...s,
              length,
              offset,
            };
          })
      : [];

  // Normalize if visual min-slice pushed accumulated slightly over circumference
  const normFactor = accumulated > circumference ? circumference / accumulated : 1;

  return (
    <div className="relative flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="-rotate-90 drop-shadow-sm"
        aria-label="存储占用环形图"
      >
        {/* Background Track */}
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="rgba(128, 148, 178, 0.22)"
          strokeWidth={strokeWidth}
        />

        {arcs.length === 0 ? (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--ok)"
            strokeWidth={strokeWidth}
            strokeDasharray={`${circumference * 0.24} ${circumference}`}
            strokeLinecap="round"
            opacity={0.7}
          />
        ) : (
          arcs.map((arc) => {
            const dashLen = Math.max(2, arc.length * normFactor - (arcs.length > 1 ? 2.5 : 0));
            const dashOffset = -(arc.offset * normFactor);
            return (
              <circle
                key={arc.id}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={arc.color}
                strokeWidth={strokeWidth}
                strokeDasharray={`${dashLen} ${circumference}`}
                strokeDashoffset={dashOffset}
                strokeLinecap="butt"
                style={{ transition: "stroke-dasharray 0.35s ease, stroke-dashoffset 0.35s ease" }}
              />
            );
          })
        )}
      </svg>

      {/* Center Readout */}
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6">
        <span className="text-[10.5px] opacity-70">当前总占用</span>
        <span className="text-[18px] font-bold tracking-tight tabular-nums mt-0.5">
          {formatBytes(totalBytes)}
        </span>
        <span
          className="text-[10px] font-medium px-2 py-0.5 rounded-full mt-1"
          style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
        >
          自动封顶回收
        </span>
      </div>
    </div>
  );
}
