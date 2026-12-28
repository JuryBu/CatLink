import {
  AlertCircle,
  BatteryCharging,
  Bell,
  BellOff,
  Bot,
  Camera,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Cloud,
  CloudOff,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Inbox,
  Keyboard,
  Link2,
  Maximize2,
  Mic,
  MoonStar,
  Music,
  Plus,
  QrCode,
  RefreshCw,
  ScanLine,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Timer,
  Trash2,
  Type,
  Upload,
  UserCircle2,
  Volume2,
  Wifi,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from "react";
import { formatSyncDateTime } from "../utils/dateFormat";
import {
  detectPlatform,
  getAndroidBackgroundKeepAlive,
  getAndroidConnectionState,
  getAndroidNotificationAudioStatus,
  getDesktopAutostartStatus,
  openAndroidNotificationSettings,
  playSoftNotificationChime,
  readLocalGatewayBootstrap,
  readNativeClipboardText,
  reloadAndroidConnectionConfig,
  setAndroidBackgroundKeepAlive,
  setDesktopAutostart,
  syncAndroidNotificationSound,
  type AndroidNotificationAudioStatus,
  type AppRuntimeInfo,
  type DesktopAutostartStatus,
} from "../api/platform";
import type {
  BackendStorageStats,
  ClearBackendCacheResult,
  ClearUploadsMode,
  ConnectionProfile,
  NotificationSoundPreset,
  NotifyMode,
  PairingQrPayload,
  RelayEndpointConfig,
  ResolvedTheme,
  UiPersonalization,
} from "../api/types";
import { NOTIFY_MODE_META } from "../utils/entityHelpers";
import {
  buildCompactPairingUri,
  mergePairingIntoConnection,
  parseCatLinkPairingInput,
} from "../utils/pairing";
import {
  SOUND_PRESET_LIST,
  sanitizeCustomAudioDataUrl,
} from "../utils/soundEffects";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";
import { MOBILE_FLOATING_NAV_SAFE_PB_CLASS } from "../utils/navigationStack";
import type { UpdateCheckResult, UpdateProgressEvent } from "../utils/updater";
import { AvatarCropModal } from "./AvatarCropModal";
import { PairingQrModal, PairingQrSvg } from "./PairingQrModal";
import { QrScannerModal } from "./QrScannerModal";
import {
  SettingsStorageSection,
  type LocalOfflineCacheSummary,
} from "./settings/SettingsStorageSection";
import { SettingsAgentGuideSection } from "./settings/SettingsAgentGuideSection";
import { DesktopAutostartCard } from "./settings/DesktopAutostartCard";
import { SettingsLogicalArraySection } from "./settings/SettingsLogicalArraySection";
import { SettingsUpdatesSection } from "./settings/SettingsUpdatesSection";
import type { FeedbackEnvironmentSummary } from "../utils/offlineFeedback";
import {
  summarizePhoneDiagProbe,
  type AndroidAdbStateSnapshot,
  type PhoneDiagProbeReport,
} from "../utils/phoneAdb";
import { classifyCatLinkUri } from "../social/cardUri";
import type { CatLinkLogicalArrayClient } from "../social/logicalArrayClient";
import type { CatLinkSocialClient } from "../social/socialClient";
import type {
  SocialFriendRecord,
  SocialIdentityProfile,
  SocialQuotaSummary,
} from "../social/socialTypes";
import { FriendOnboardingCard } from "./social/FriendOnboardingCard";
import { IdentityCenterSection } from "./social/IdentityCenterSection";

export type SettingsSectionId =
  | "connection"
  | "logical_array"
  | "identity"
  | "notifications"
  | "general"
  | "profile"
  | "storage"
  | "agent_guide"
  | "updates";

export interface SettingsPageProps {
  connection: ConnectionProfile;
  personalization: UiPersonalization;
  resolvedTheme: ResolvedTheme;
  connected: boolean;
  connectionDetail: string;
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  outboxBytes?: number;
  outboxItemCount?: number;
  localOfflineCache?: LocalOfflineCacheSummary | null;
  profileSyncStatus: "synced" | "syncing" | "local_only" | "error";
  profileSyncError?: string | null;
  lastProfileSyncedAtMs?: number | null;
  appRuntimeInfo: AppRuntimeInfo;
  updateCheckResult: UpdateCheckResult | null;
  checkingUpdate: boolean;
  updateProgress: UpdateProgressEvent | null;
  initialSection?: SettingsSectionId;
  sectionNavNonce?: number;
  onSaveConnection: (next: ConnectionProfile, options?: { forceReconnect?: boolean }) => Promise<void>;
  onForceReconnect?: (reason?: string) => Promise<void>;
  onSyncDiagnosticLogs?: (note?: string) => Promise<{ ok: boolean; message: string }>;
  androidAdbState?: AndroidAdbStateSnapshot;
  onRefreshAndroidAdb?: () => void;
  onOpenWirelessDebugging?: () => void;
  onRunLocalPhoneProbe?: () => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  onRequestRemotePhoneProbe?: () => Promise<{
    ok: boolean;
    message: string;
    report?: PhoneDiagProbeReport | null;
  }>;
  onFetchLatestPhoneProbe?: () => Promise<PhoneDiagProbeReport | null>;
  onUpdatePersonalization: (
    patch: Partial<UiPersonalization>,
    opts?: { skipCloudSync?: boolean }
  ) => void;
  onTriggerProfileSync: () => Promise<{ ok: boolean; message?: string } | void>;
  onClearMemoryCache: (options?: {
    clearUploads?: boolean;
    clearUploadsMode?: ClearUploadsMode;
    minAgeMs?: number;
    clearOfflineMedia?: boolean;
  }) => Promise<{
    backendCleared?: boolean;
    backendError?: string;
    clearResult?: ClearBackendCacheResult;
  } | void>;
  onClearAllLocalMessages: () => void;
  onFetchPairingQr: () => Promise<PairingQrPayload | null>;
  onCheckForUpdates: (mirrorPrefixOverride?: string) => Promise<void>;
  onStartSelfUpdate: (mirrorPrefixOverride?: string) => Promise<void>;
  onResumeAndroidInstall: () => void;
  onDismissUpdateProgress: () => void;
  feedbackEnv?: FeedbackEnvironmentSummary;
  capabilitiesLoaded?: boolean;
  onOpenFeedbackModal?: () => void;
  onRefreshCapabilities?: () => Promise<void> | void;
  socialClient?: CatLinkSocialClient;
  arrayClient?: CatLinkLogicalArrayClient;
  socialIdentity?: SocialIdentityProfile | null;
  socialFriends?: SocialFriendRecord[];
  socialQuota?: SocialQuotaSummary | null;
  socialLoading?: boolean;
  supportsLogicalArrayV3?: boolean;
  arrayRefreshNonce?: number;
  onRefreshSocial?: () => Promise<void>;
  onOpenFriendCard?: () => void;
  onOpenAddFriend?: (initialUri?: string) => void;
  onOpenJoinArrayPass?: (initialUri?: string) => void;
  onAfterLeaveArray?: () => Promise<void> | void;
  onHandleScannedCatLinkUri?: (rawUri: string) => boolean;
  prelogonRescueInstalled?: boolean | null;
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
    label: "我的电脑连接与配对",
    shortLabel: "电脑连线",
    desc: "自用电脑网关、令牌与扫码（勿发他人）",
    icon: (cls) => <Link2 className={cls} />,
  },
  {
    id: "logical_array",
    label: "逻辑阵列",
    shortLabel: "逻辑阵列",
    desc: "接入分享阵列、空间配额与日常管理",
    icon: (cls) => <Cloud className={cls} />,
  },
  {
    id: "identity",
    label: "好友名片与电子身份证",
    shortLabel: "好友名片",
    desc: "扫码加好友、多设备漫游与应急恢复码",
    icon: (cls) => <QrCode className={cls} />,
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
  {
    id: "agent_guide",
    label: "Agent 接入与反馈",
    shortLabel: "Agent生态",
    desc: "能力自检、对接指令与离线反馈",
    icon: (cls) => <Bot className={cls} />,
  },
  {
    id: "updates",
    label: "关于与版本更新",
    shortLabel: "版本更新",
    desc: "一键覆盖更新与 SHA-256 验签",
    icon: (cls) => <Download className={cls} />,
  },
];

const BURST_OPTIONS: Array<{ ms: number; label: string; tag: string; desc: string }> = [
  { ms: 0, label: "关闭", tag: "即发", desc: "每条立刻单独投递" },
  { ms: 2000, label: "2 秒", tag: "敏捷", desc: "适合短句快速连发" },
  { ms: 5000, label: "5 秒", tag: "均衡", desc: "边打字边补充刚好" },
  { ms: 10000, label: "10 秒", tag: "从容", desc: "多段思考自然合并" },
  { ms: 15000, label: "15 秒", tag: "长思考", desc: "组织长文多条补充" },
];

const MAX_BURST_SECONDS = 30;
const MAX_CUSTOM_SOUND_FILE_BYTES = 1_200_000;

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

function summarizeEndpointCompact(ep: RelayEndpointConfig): {
  badge: string;
  badgeColor: string;
  badgeBg: string;
  title: string;
  hostText: string;
  hasPin: boolean;
} {
  const isCloud = ep.mode === "cloud_rpc" || Boolean(ep.node_id);
  let hostText = ep.url || "未填写地址";
  try {
    const parsed = new URL(ep.url);
    hostText = parsed.host || ep.url;
  } catch {
    // keep raw text
  }
  const hasPin = Boolean((ep.cert_sha256 || "").trim());
  if (isCloud) {
    return {
      badge: "云端 443",
      badgeColor: "#8b5cf6",
      badgeBg: "rgba(139, 92, 246, 0.14)",
      title: ep.label || (ep.node_id ? `云节点 ${ep.node_id}` : "云中继节点"),
      hostText,
      hasPin,
    };
  }
  const isHttps = /^https:/i.test(ep.url);
  return {
    badge: isHttps ? "局域网 TLS" : "本机直连",
    badgeColor: isHttps ? "var(--ok)" : "var(--accent-strong)",
    badgeBg: isHttps ? "rgba(16, 185, 129, 0.14)" : "var(--accent-soft)",
    title: ep.label || (isHttps ? "局域网加密直连" : "本机网关"),
    hostText,
    hasPin,
  };
}

function formatSyncTimestamp(tsMs: number | null | undefined): string {
  return formatSyncDateTime(tsMs);
}

export function SettingsPage({
  connection,
  personalization,
  resolvedTheme,
  connected,
  connectionDetail,
  imageCacheBytes,
  backendStorage,
  outboxBytes = 0,
  outboxItemCount = 0,
  localOfflineCache = null,
  profileSyncStatus,
  profileSyncError = null,
  lastProfileSyncedAtMs = null,
  appRuntimeInfo,
  updateCheckResult,
  checkingUpdate,
  updateProgress,
  initialSection = "connection",
  sectionNavNonce,
  onSaveConnection,
  onForceReconnect,
  onSyncDiagnosticLogs,
  androidAdbState,
  onRefreshAndroidAdb,
  onOpenWirelessDebugging,
  onRunLocalPhoneProbe,
  onRequestRemotePhoneProbe,
  onFetchLatestPhoneProbe,
  onUpdatePersonalization,
  onTriggerProfileSync,
  onClearMemoryCache,
  onClearAllLocalMessages,
  onFetchPairingQr,
  onCheckForUpdates,
  onStartSelfUpdate,
  onResumeAndroidInstall,
  onDismissUpdateProgress,
  feedbackEnv,
  capabilitiesLoaded = true,
  onOpenFeedbackModal,
  onRefreshCapabilities,
  socialClient,
  arrayClient,
  socialIdentity = null,
  socialFriends = [],
  socialQuota = null,
  socialLoading = false,
  supportsLogicalArrayV3 = false,
  arrayRefreshNonce = 0,
  onRefreshSocial,
  onOpenFriendCard,
  onOpenAddFriend,
  onOpenJoinArrayPass,
  onAfterLeaveArray,
  onHandleScannedCatLinkUri,
  prelogonRescueInstalled = null,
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
  const [reconnecting, setReconnecting] = useState(false);
  const [syncingDiag, setSyncingDiag] = useState(false);
  const [probingPhone, setProbingPhone] = useState(false);
  const [phoneProbeReport, setPhoneProbeReport] = useState<PhoneDiagProbeReport | null>(null);
  const [phoneProbeError, setPhoneProbeError] = useState<string | null>(null);
  const [hasPendingAndroidCrash, setHasPendingAndroidCrash] = useState(() =>
    Boolean(getAndroidConnectionState()?.has_pending_crash)
  );
  const [androidKeepAlive, setAndroidKeepAlive] = useState(() => getAndroidBackgroundKeepAlive());
  const [desktopAutostart, setDesktopAutostartState] = useState<DesktopAutostartStatus | null>(null);
  const [desktopAutostartLoading, setDesktopAutostartLoading] = useState(platform === "tauri");
  const [desktopAutostartSaving, setDesktopAutostartSaving] = useState(false);
  const [desktopAutostartError, setDesktopAutostartError] = useState<string | null>(null);
  const desktopAutostartSavingRef = useRef(false);
  const desktopAutostartReqSeqRef = useRef(0);
  const desktopAutostartRef = useRef<DesktopAutostartStatus | null>(null);
  desktopAutostartRef.current = desktopAutostart;
  const settingsMountedRef = useRef(true);
  useEffect(() => {
    settingsMountedRef.current = true;
    return () => {
      settingsMountedRef.current = false;
    };
  }, []);
  const [endpointsExpanded, setEndpointsExpanded] = useState(false);
  const [manualInputExpanded, setManualInputExpanded] = useState(false);
  const [androidPairingExpanded, setAndroidPairingExpanded] = useState(false);
  const [importText, setImportText] = useState("");
  const [pairingText, setPairingText] = useState<string | null>(null);
  const [pairingSummary, setPairingSummary] = useState<string>("");
  const [loadingQr, setLoadingQr] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // Profile & crop modal states
  const [displayNameDraft, setDisplayNameDraft] = useState(personalization.owner_display_name || "主人");
  const [pendingAvatarFile, setPendingAvatarFile] = useState<File | null>(null);
  const [syncingProfile, setSyncingProfile] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const customSoundInputRef = useRef<HTMLInputElement | null>(null);
  const mobileSectionBtnRefs = useRef<Partial<Record<SettingsSectionId, HTMLButtonElement | null>>>({});

  // Notifications & general feedback states
  const [chimePulse, setChimePulse] = useState(false);
  const [burstCustomSecDraft, setBurstCustomSecDraft] = useState(() =>
    String(Math.round((personalization.burst_merge_ms / 1000) * 10) / 10)
  );
  const [tip, setTip] = useState<string | null>(null);

  useEffect(() => {
    setBurstCustomSecDraft(String(Math.round((personalization.burst_merge_ms / 1000) * 10) / 10));
  }, [personalization.burst_merge_ms]);

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection, sectionNavNonce]);

  const loadDesktopAutostart = useCallback(
    async (opts?: { forceLoading?: boolean }) => {
      if (platform !== "tauri" || desktopAutostartSavingRef.current) return;
      const reqSeq = ++desktopAutostartReqSeqRef.current;
      const shouldShowLoading = opts?.forceLoading || desktopAutostartRef.current === null;
      if (shouldShowLoading) setDesktopAutostartLoading(true);
      try {
        const snap = await getDesktopAutostartStatus();
        if (!settingsMountedRef.current || desktopAutostartReqSeqRef.current !== reqSeq) return;
        setDesktopAutostartState(snap);
        setDesktopAutostartError(snap.error ? snap.error : null);
      } finally {
        if (settingsMountedRef.current && desktopAutostartReqSeqRef.current === reqSeq) {
          setDesktopAutostartLoading(false);
        }
      }
    },
    [platform]
  );

  useEffect(() => {
    if (platform !== "tauri") return;
    if (activeSection !== "connection" && activeSection !== "general") return;
    void loadDesktopAutostart();
  }, [platform, activeSection, loadDesktopAutostart]);

  const applyDesktopAutostart = useCallback(
    async (nextEnabled: boolean, nextMinimized: boolean, successTip: string) => {
      if (platform !== "tauri" || desktopAutostartSavingRef.current) return;
      desktopAutostartSavingRef.current = true;
      const reqSeq = ++desktopAutostartReqSeqRef.current;
      setDesktopAutostartSaving(true);
      setDesktopAutostartError(null);
      try {
        const updated = await setDesktopAutostart(nextEnabled, nextMinimized);
        if (!settingsMountedRef.current || desktopAutostartReqSeqRef.current !== reqSeq) return;
        setDesktopAutostartState(updated);
        setDesktopAutostartError(updated.error ? updated.error : null);
        setTip(successTip);
      } catch (err) {
        if (!settingsMountedRef.current || desktopAutostartReqSeqRef.current !== reqSeq) return;
        const errMsg = `设置开机自启动失败：${err instanceof Error ? err.message : "无法写入当前用户启动项"}`;
        setDesktopAutostartError(errMsg);
        setTip(errMsg);
      } finally {
        desktopAutostartSavingRef.current = false;
        if (settingsMountedRef.current && desktopAutostartReqSeqRef.current === reqSeq) {
          setDesktopAutostartSaving(false);
        }
      }
    },
    [platform]
  );

  const handleToggleDesktopAutostartEnabled = useCallback(
    (nextEnabled: boolean) => {
      const nextMin = desktopAutostart ? desktopAutostart.start_minimized : true;
      void applyDesktopAutostart(
        nextEnabled,
        nextMin,
        nextEnabled
          ? nextMin
            ? "已开启电脑开机自启动（登录后将静默缩入右下角托盘）"
            : "已开启电脑开机自启动（登录后自动打开主窗口）"
          : "已关闭电脑开机自启动"
      );
    },
    [applyDesktopAutostart, desktopAutostart]
  );

  const handleToggleDesktopAutostartMinimized = useCallback(
    (nextMinimized: boolean) => {
      void applyDesktopAutostart(
        true,
        nextMinimized,
        nextMinimized
          ? "已设为开机静默缩入右下角托盘（不弹大窗打扰）"
          : "已设为开机直接显示猫猫连线主窗口"
      );
    },
    [applyDesktopAutostart]
  );

  const handleSyncDesktopAutostartPath = useCallback(() => {
    const nextMin = desktopAutostart ? desktopAutostart.start_minimized : true;
    void applyDesktopAutostart(true, nextMin, "已将开机自启动路径更新为当前程序位置");
  }, [applyDesktopAutostart, desktopAutostart]);

  useEffect(() => {
    const btn = mobileSectionBtnRefs.current[activeSection];
    if (btn && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
  }, [activeSection]);

  const endpointsExpandedRef = useRef(endpointsExpanded);
  endpointsExpandedRef.current = endpointsExpanded;

  useEffect(() => {
    if (connection.endpoints.length > 0) {
      if (!endpointsExpandedRef.current) {
        setEndpoints(connection.endpoints);
      } else {
        const incomingCloud = connection.endpoints.filter((e) => e.mode === "cloud_rpc");
        if (incomingCloud.length > 0) {
          setEndpoints((prev) => {
            const localNonCloud = prev.filter((e) => e.mode !== "cloud_rpc");
            return [...localNonCloud, ...incomingCloud];
          });
        }
      }
    }
    if (!endpointsExpandedRef.current) {
      setAuthToken(connection.auth_token);
    }
  }, [connection]);

  useEffect(() => {
    setDisplayNameDraft(personalization.owner_display_name || "主人");
  }, [personalization.owner_display_name]);

  const isGatewayUnpaired =
    !connected && (connection.endpoints.length === 0 || !connection.auth_token.trim());
  const isAndroidUnpaired = platform === "android" && isGatewayUnpaired;
  const socialOnline = Boolean(socialIdentity?.social_connected);
  const anyChannelOnline = connected || socialOnline;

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
      const baseConn =
        (platform === "android" ? reloadAndroidConnectionConfig() : null) ?? connection;
      await onSaveConnection(
        {
          ...baseConn,
          endpoints: cleaned,
          auth_token: authToken.trim(),
        },
        { forceReconnect: true }
      );
      setTip("连接配置已保存并立即重新建立链路");
    } finally {
      setSavingConn(false);
    }
  };

  const handleToggleGlobalNotifications = async (enabled: boolean) => {
    const latestConn =
      (platform === "android" ? reloadAndroidConnectionConfig() : null) ?? connection;
    await onSaveConnection({
      ...latestConn,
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
      await onSaveConnection(
        {
          ...connection,
          endpoints: nextEps,
          auth_token: info.auth_token,
        },
        { forceReconnect: true }
      );
      setTip("已自动载入本机私有网关配置并建立直连");
    } else {
      setTip("未检测到本地自动引导文件，可手动填入网关地址（如 http://127.0.0.1:19800）与令牌");
    }
  };

  const handleImportPairingRaw = useCallback(
    async (rawInput: string) => {
      const raw = rawInput.trim();
      if (!raw) return;
      const classified = classifyCatLinkUri(raw);
      if (
        classified.kind === "friend_card" ||
        classified.kind === "device_migration" ||
        classified.kind === "recovery_code" ||
        classified.kind === "array_pass"
      ) {
        if (onHandleScannedCatLinkUri?.(raw)) {
          setImportText("");
          return;
        }
      }
      try {
        const parsed = parseCatLinkPairingInput(raw);
        const nextConn = mergePairingIntoConnection(connection, parsed);
        setEndpoints(nextConn.endpoints);
        setAuthToken(nextConn.auth_token);
        await onSaveConnection(nextConn, { forceReconnect: true });
        setImportText("");
        setTip(`配对导入成功（${nextConn.endpoints.length} 条链路），正在建立加密连接`);
      } catch (err) {
        setTip(
          err instanceof Error
            ? err.message
            : "配对串格式不正确，请扫描电脑端二维码或粘贴 catlink://p2 配对口令"
        );
      }
    },
    [connection, onHandleScannedCatLinkUri, onSaveConnection]
  );

  const handleImportPairing = async () => {
    await handleImportPairingRaw(importText);
  };

  const handlePasteClipboardPairing = async () => {
    const clip = await readNativeClipboardText();
    if (!clip.trim()) {
      setManualInputExpanded(true);
      setTip("剪贴板里还没有配对口令，请先在电脑端点击复制或在下方粘贴");
      return;
    }
    setImportText(clip.trim());
    await handleImportPairingRaw(clip);
  };

  const handleGeneratePairing = useCallback(
    async (silent = false) => {
      setLoadingQr(true);
      try {
        const qr = await onFetchPairingQr();
        if (qr) {
          let compactVal = typeof qr.compact_uri === "string" ? qr.compact_uri.trim() : "";
          let summaryText = "";
          if (!compactVal) {
            const rawStr = qr.uri || qr.qr_text || JSON.stringify(qr);
            try {
              const parsed = parseCatLinkPairingInput(rawStr);
              compactVal = buildCompactPairingUri({
                auth_token: parsed.auth_token,
                cluster_secret: parsed.cluster_secret,
                owner_peer_id: parsed.owner_peer_id,
                endpoints: parsed.endpoints,
              });
              const lanCount = parsed.endpoints.filter((e) => e.mode !== "cloud_rpc" && !e.node_id).length;
              const cloudCount = parsed.endpoints.length - lanCount;
              summaryText = `已自动封装 ${lanCount} 条局域网直连 + ${cloudCount} 条云阵列 443 加密通道`;
            } catch {
              compactVal = rawStr;
            }
          } else {
            try {
              const parsed = parseCatLinkPairingInput(compactVal);
              const lanCount = parsed.endpoints.filter((e) => e.mode !== "cloud_rpc" && !e.node_id).length;
              const cloudCount = parsed.endpoints.length - lanCount;
              summaryText = `已自动封装 ${lanCount} 条局域网直连 + ${cloudCount} 条云阵列 443 加密通道`;
            } catch {
              summaryText = "包含局域网直连、云阵列 443 指纹与访问令牌";
            }
          }
          setPairingText(compactVal);
          setPairingSummary(summaryText);
          if (!silent) {
            setTip("已生成最新手机扫码配对二维码（自动剔除虚拟网卡并压缩为紧凑码）");
          }
        } else if (!silent) {
          try {
            const compactFallback = buildCompactPairingUri({
              auth_token: authToken,
              cluster_secret: connection.cluster_secret,
              owner_peer_id: connection.owner_peer_id,
              endpoints,
            });
            setPairingText(compactFallback);
            setPairingSummary(`当前已保存的 ${endpoints.length} 条链路`);
            setTip("已导出当前连接紧凑配对二维码，用手机扫一扫即可配对");
          } catch {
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
            setPairingSummary("");
            setTip("已导出当前连接配对串，复制到手机端一键导入即可");
          }
        }
      } finally {
        setLoadingQr(false);
      }
    },
    [authToken, connection.cluster_secret, connection.owner_peer_id, endpoints, onFetchPairingQr]
  );

  // Desktop automatically prepares the compact QR code whenever viewing the Connection tab while online
  useEffect(() => {
    if (platform === "android") return;
    if (activeSection !== "connection" || !connected || pairingText) return;
    void handleGeneratePairing(true);
  }, [activeSection, connected, handleGeneratePairing, pairingText, platform]);

  const handleForceReconnectClick = async () => {
    if (!onForceReconnect) return;
    setReconnecting(true);
    try {
      await onForceReconnect("settings_manual");
      setTip("已断开旧链路并触发立即重连（会自动优先探测当前最快通路）");
    } finally {
      window.setTimeout(() => setReconnecting(false), 900);
    }
  };

  const handleSyncDiagClick = async () => {
    if (!onSyncDiagnosticLogs) return;
    setSyncingDiag(true);
    try {
      const res = await onSyncDiagnosticLogs("manual_settings");
      setTip(res.message);
      if (res.ok) {
        setHasPendingAndroidCrash(false);
      }
    } finally {
      setSyncingDiag(false);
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

  const activeSoundPreset: NotificationSoundPreset = personalization.sound_preset || "classic";
  const [androidAudioStatus, setAndroidAudioStatus] = useState<AndroidNotificationAudioStatus | null>(
    () => (platform === "android" ? getAndroidNotificationAudioStatus() : null)
  );

  useEffect(() => {
    if (platform !== "android") return;
    const refresh = () => setAndroidAudioStatus(getAndroidNotificationAudioStatus());
    refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [platform, activeSoundPreset]);

  const handleTestChime = (overridePreset?: NotificationSoundPreset, overrideCustomUrl?: string | null) => {
    const targetPreset = overridePreset ?? activeSoundPreset;
    const targetCustom = overrideCustomUrl !== undefined ? overrideCustomUrl : personalization.custom_sound_data_url;
    playSoftNotificationChime(targetPreset, targetCustom, { bypassThrottle: true });
    setChimePulse(true);
    window.setTimeout(() => setChimePulse(false), 550);
  };

  const handleSelectSoundPreset = (preset: NotificationSoundPreset) => {
    onUpdatePersonalization({ sound_preset: preset }, preset === "custom" ? { skipCloudSync: true } : undefined);
    syncAndroidNotificationSound(preset);
    if (preset !== "system") {
      handleTestChime(preset);
    }
    if (preset === "custom" && !sanitizeCustomAudioDataUrl(personalization.custom_sound_data_url)) {
      setTip("已切到自定义提示音，请在下方选择一段本地短音频（MP3/WAV/OGG/M4A）");
    }
  };

  const handleCustomSoundSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > MAX_CUSTOM_SOUND_FILE_BYTES) {
      setTip("自定义提示音文件不能超过 1.2 MB，请选用短提示音片段");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const rawUrl = typeof reader.result === "string" ? reader.result : "";
      const safe = sanitizeCustomAudioDataUrl(rawUrl);
      if (!safe) {
        setTip("音频格式暂不支持，请选择 MP3、WAV、OGG 或 M4A 短音频");
        return;
      }
      onUpdatePersonalization(
        {
          sound_preset: "custom",
          custom_sound_data_url: safe,
          custom_sound_name: file.name,
        },
        { skipCloudSync: true }
      );
      handleTestChime("custom", safe);
      setTip(`已载入自定义提示音「${file.name}」并试听`);
    };
    reader.onerror = () => setTip("读取本地音频文件失败，请重试");
    reader.readAsDataURL(file);
  };

  const handleApplyBurstSeconds = (rawSeconds: number) => {
    if (!Number.isFinite(rawSeconds)) return;
    const clampedSec = Math.max(0, Math.min(MAX_BURST_SECONDS, Math.round(rawSeconds * 2) / 2));
    const ms = Math.round(clampedSec * 1000);
    setBurstCustomSecDraft(String(clampedSec));
    onUpdatePersonalization({ burst_merge_ms: ms });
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
      const res = await onTriggerProfileSync();
      if (res && res.ok === false) {
        setTip(res.message || "跨端同步未完成，请稍后重试");
      } else {
        setTip(res?.message || "已完成备注名、头像与跨端偏好同步");
      }
    } catch (err) {
      setTip(err instanceof Error ? err.message : "跨端同步暂未完成，请稍后重试");
    } finally {
      setSyncingProfile(false);
    }
  };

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
      detail: profileSyncError || "上次同步未能完成，请检查网关连通性后点击下方按钮重试",
      color: "var(--danger)",
      bg: "rgba(229, 72, 77, 0.14)",
    },
  }[profileSyncStatus];

  const ownerName = personalization.owner_display_name?.trim() || "主人";
  const ownerInitial = ownerName.slice(0, 1).toUpperCase();
  const hasUpdateAvailable = updateCheckResult?.status === "available";
  const savedMirrorPrefix = (personalization.update_mirror_prefix || "").trim();

  return (
    <main
      className={`catlink-mobile-page-fade flex-1 overflow-y-auto overflow-x-hidden px-3 sm:px-4 md:px-6 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-8 min-w-0`}
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleAvatarSelected}
      />
      <input
        ref={customSoundInputRef}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={handleCustomSoundSelected}
      />

      {pendingAvatarFile && (
        <AvatarCropModal
          file={pendingAvatarFile}
          title="裁剪我的气泡头像"
          maxBytes={22 * 1024}
          onConfirm={(res) => {
            onUpdatePersonalization({ owner_avatar_data_url: res.dataUrl });
            if (socialClient && socialIdentity?.initialized && res.dataUrl) {
              if (res.dataUrl.startsWith("data:image/webp") && res.approxBytes <= 24 * 1024) {
                const rawB64 = res.dataUrl.includes(",") ? res.dataUrl.split(",")[1] : res.dataUrl;
                void socialClient
                  .updateSettings({ avatar_webp_b64: rawB64 })
                  .then(() => onRefreshSocial?.())
                  .catch((err) => {
                    setTip(
                      `气泡头像已更新，但同步到好友名片失败：${err instanceof Error ? err.message : "请稍后在名片页重试"}`
                    );
                  });
              } else {
                setTip("气泡头像已更新（好友名片仅支持 ≤24 KB 的 WebP 头像，可在好友名片页单独裁剪）");
                setPendingAvatarFile(null);
                return;
              }
            }
            setPendingAvatarFile(null);
            setTip(`我的气泡头像已更新（裁剪压缩后仅占 ${formatBytes(res.approxBytes)}）`);
          }}
          onCancel={() => setPendingAvatarFile(null)}
        />
      )}

      {qrModalOpen && pairingText && (
        <PairingQrModal
          value={pairingText}
          endpointSummary={pairingSummary || undefined}
          expiresHint="自动剔除虚拟网卡 · 手机扫一扫即可完成加密配对"
          onClose={() => setQrModalOpen(false)}
        />
      )}

      {scannerOpen && (
        <QrScannerModal
          onScanned={(text) => {
            setScannerOpen(false);
            void handleImportPairingRaw(text);
          }}
          onClose={() => setScannerOpen(false)}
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
              连线状态：
              {connected
                ? `已连线（${connectionDetail || "就绪"}）`
                : socialOnline
                  ? "好友直连在线（电脑未连接）"
                  : `未连接（${connectionDetail || "就绪"}）`}{" "}
              · {platform === "tauri" ? "桌面客户端" : platform === "android" ? "安卓手机端" : "网页预览端"}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap min-w-0 max-w-full">
            <span
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11.5px] font-medium"
              style={{
                background: anyChannelOnline ? "rgba(18, 184, 134, 0.14)" : "rgba(229, 153, 24, 0.14)",
                color: anyChannelOnline ? "var(--ok)" : "var(--warn)",
              }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{ background: anyChannelOnline ? "var(--ok)" : "var(--warn)" }}
              />
              <span>
                {connected
                  ? "加密链路畅通"
                  : socialOnline
                    ? "好友直连畅通"
                    : "等待连线"}
              </span>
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

        {/* Mobile Top Horizontal Pill Category Bar (< md) with subtle right-edge scroll hint */}
        <div className="md:hidden relative -mx-1">
          <nav
            aria-label="设置分类"
            className="flex items-center gap-1.5 overflow-x-auto pb-1 px-1 pr-6"
          >
            {SECTIONS.map((sec) => {
              const active = activeSection === sec.id;
              const showUpdateDot = sec.id === "updates" && hasUpdateAvailable;
              return (
                <button
                  key={sec.id}
                  ref={(el) => {
                    mobileSectionBtnRefs.current[sec.id] = el;
                  }}
                  type="button"
                  onClick={() => setActiveSection(sec.id)}
                  className="spring-btn relative shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer"
                  style={{
                    background: active ? "var(--accent)" : "rgba(var(--surface-elevated-rgb), var(--panel-alpha))",
                    color: active ? "var(--accent-text)" : "var(--text-primary)",
                    border: active ? "1px solid transparent" : "1px solid var(--border-color)",
                  }}
                >
                  {sec.icon("w-3.5 h-3.5 shrink-0")}
                  <span>{sec.shortLabel}</span>
                  {showUpdateDot && (
                    <span
                      aria-label="发现新版本"
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{
                        background: active ? "#e0f2fe" : "#38bdf8",
                        boxShadow: active
                          ? "0 0 6px rgba(255, 255, 255, 0.7)"
                          : "0 0 0 2px rgba(56, 189, 248, 0.25), 0 0 8px rgba(56, 189, 248, 0.65)",
                      }}
                    />
                  )}
                </button>
              );
            })}
          </nav>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-0 bottom-1 w-6"
            style={{
              background:
                "linear-gradient(90deg, transparent 0%, rgba(var(--surface-rgb), 0.72) 100%)",
            }}
          />
        </div>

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
                const showUpdateDot = sec.id === "updates" && hasUpdateAvailable;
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
                      <div className="text-[12.5px] font-semibold truncate flex items-center gap-1.5">
                        <span className="truncate">{sec.label}</span>
                        {showUpdateDot && (
                          <span
                            aria-label="发现新版本"
                            title="发现新版本可更新"
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{
                              background: active ? "#e0f2fe" : "#38bdf8",
                              boxShadow: active
                                ? "0 0 6px rgba(255, 255, 255, 0.75)"
                                : "0 0 0 2px rgba(56, 189, 248, 0.25), 0 0 8px rgba(56, 189, 248, 0.7)",
                            }}
                          />
                        )}
                      </div>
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
                {/* Unified 3-Way Onboarding Card when no computer gateway is configured yet (Android & Desktop pure friend mode) */}
                {isGatewayUnpaired && !socialIdentity?.initialized && (
                  <FriendOnboardingCard
                    onScanFriendCard={() => setScannerOpen(true)}
                    onOpenAddFriendInput={() => onOpenAddFriend?.()}
                    onPairMyComputer={() => {
                      if (platform === "android") {
                        setAndroidPairingExpanded(true);
                      }
                      setScannerOpen(true);
                    }}
                    onRestoreAccount={() => setActiveSection("identity")}
                  />
                )}

                {/* Android Unpaired Minimal 2-Step Onboarding Card (collapsed while 3-way card is shown unless expanded) */}
                {isAndroidUnpaired && (socialIdentity?.initialized || androidPairingExpanded) && (
                  <section
                    className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5"
                    style={{ border: "1.5px solid var(--accent)" }}
                  >
                    <div className="space-y-1">
                      <div className="text-[15px] font-bold flex items-center gap-2">
                        <QrCode className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
                        <span>2 步连上电脑猫猫连线</span>
                      </div>
                      <p className="text-[12px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                        打开电脑端「设置 → 连线配对」，用手机扫一下屏幕上的配对二维码，或一键粘贴剪贴板里的配对口令即可自动完成加密配对。
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => setScannerOpen(true)}
                        className="spring-btn py-3 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer shadow-sm"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        <ScanLine className="w-4 h-4 shrink-0" />
                        <span>扫一扫电脑二维码</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handlePasteClipboardPairing()}
                        className="glass-chrome spring-btn py-3 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer"
                        style={{ color: "var(--accent-strong)" }}
                      >
                        <ClipboardPaste className="w-4 h-4 shrink-0" />
                        <span>一键粘贴剪贴板配对</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => setManualInputExpanded((v) => !v)}
                      className="text-[11.5px] opacity-75 hover:opacity-100 flex items-center gap-1 cursor-pointer"
                    >
                      <span>{manualInputExpanded ? "收起手动粘贴框" : "或者手动粘贴配对口令"}</span>
                      {manualInputExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>

                    {manualInputExpanded && (
                      <div className="flex flex-col sm:flex-row gap-2 pt-1">
                        <input
                          type="text"
                          value={importText}
                          onChange={(e) => setImportText(e.target.value)}
                          placeholder="粘贴 catlink://p2#... 配对口令"
                          className="flex-1 min-w-0 px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12px]"
                          style={{ color: "var(--text-primary)" }}
                        />
                        <button
                          type="button"
                          onClick={() => void handleImportPairing()}
                          className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold cursor-pointer shrink-0"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          立即配对
                        </button>
                      </div>
                    )}
                  </section>
                )}

                {/* Desktop Prominent Compact QR Pairing Card */}
                {platform !== "android" && (
                  <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5 min-w-0 overflow-hidden">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="min-w-0">
                        <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
                          <QrCode className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                          <span>连接我自己的手机（电脑配对码）</span>
                        </h2>
                        <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          仅用于连接你自己的手机与电脑（含 AI 对话与远控），<strong>切勿分享给别人</strong>；加朋友聊天请改用「我的好友名片」
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {onOpenFriendCard && (
                          <button
                            type="button"
                            onClick={onOpenFriendCard}
                            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
                            style={{ color: "var(--ok)" }}
                          >
                            <QrCode className="w-3.5 h-3.5" />
                            <span>出示好友名片</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={loadingQr}
                          onClick={() => void handleGeneratePairing(false)}
                          className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${loadingQr ? "animate-spin" : ""}`} />
                          <span>{pairingText ? "刷新二维码" : "生成配对二维码"}</span>
                        </button>
                      </div>
                    </div>

                    {pairingText ? (
                      <div className="flex flex-col sm:flex-row items-center gap-4 pt-1">
                        <button
                          type="button"
                          onClick={() => setQrModalOpen(true)}
                          title="点击放大展示清晰大二维码"
                          className="group relative cursor-pointer shrink-0 rounded-[22px] transition-transform hover:scale-[1.015]"
                        >
                          <PairingQrSvg value={pairingText} size={172} ecc="L" border={2} />
                        </button>

                        <div className="flex-1 min-w-0 w-full space-y-2.5 text-center sm:text-left">
                          <div className="text-[12.5px] font-semibold">
                            打开手机猫猫连线 → 扫一扫即连
                          </div>
                          <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                            {pairingSummary || "内置本机局域网加密直连 + 云阵列 443 证书指纹与访问令牌，手机切换 Wi-Fi 与 5G 自动无感续联。"}
                          </p>
                          <div className="flex items-center justify-center sm:justify-start gap-2 flex-wrap pt-0.5">
                            <button
                              type="button"
                              onClick={() => setQrModalOpen(true)}
                              className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                            >
                              <Maximize2 className="w-3.5 h-3.5" />
                              <span>放大二维码</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyPairing()}
                              className="glass-chrome spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                              style={{ color: "var(--accent-strong)" }}
                            >
                              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                              <span>{copied ? "已复制口令" : "复制配对口令"}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div
                        className="p-3.5 rounded-2xl text-[12px] flex items-center justify-between gap-3 flex-wrap"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.42)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span>
                          {connected
                            ? "点击右上角「生成配对二维码」即可生成手机扫码配对码。"
                            : "请先完成本机网关连接，连线后即可一键生成手机扫码二维码。"}
                        </span>
                      </div>
                    )}
                  </section>
                )}

                {/* Platform Quick Actions / Self-Heal & Diagnostics Sync Card */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
                        <Wifi className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>连线诊断与自愈工具</span>
                      </h2>
                      <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        Wi-Fi 与 5G 切换自动断旧重连；遇到网络波动可一键强重连或同步日志到本机排查
                      </p>
                    </div>
                  </div>

                  {/* Action Pill Row: Force Reconnect + Sync Diag Logs + Auto Detect */}
                  <div className="flex items-center gap-2 flex-wrap">
                    {onForceReconnect && (
                      <button
                        type="button"
                        disabled={reconnecting}
                        onClick={() => void handleForceReconnectClick()}
                        className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${reconnecting ? "animate-spin" : ""}`} />
                        <span>{reconnecting ? "正在重连…" : "立即重新连接"}</span>
                      </button>
                    )}

                    {onSyncDiagnosticLogs && (
                      <button
                        type="button"
                        disabled={syncingDiag}
                        onClick={() => void handleSyncDiagClick()}
                        className="glass-chrome spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                        style={{ color: "var(--text-primary)" }}
                      >
                        <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                        <span>{syncingDiag ? "正在同步日志…" : "同步诊断日志到电脑"}</span>
                        {hasPendingAndroidCrash && (
                          <span
                            className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold"
                            style={{ background: "rgba(229, 153, 24, 0.22)", color: "var(--warn)" }}
                          >
                            含闪退栈
                          </span>
                        )}
                      </button>
                    )}

                    {platform === "tauri" && (
                      <button
                        type="button"
                        onClick={() => void handleAutoDetectDesktop()}
                        className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <Wifi className="w-3.5 h-3.5" />
                        <span>自动读取本机网关</span>
                      </button>
                    )}
                  </div>

                  {/* Desktop Windows Autostart & Pre-Logon Rescue Status */}
                  {platform === "tauri" && (!desktopAutostart || desktopAutostart.supported) && (
                    <DesktopAutostartCard
                      status={desktopAutostart}
                      loading={desktopAutostartLoading}
                      saving={desktopAutostartSaving}
                      error={desktopAutostartError}
                      prelogonRescueInstalled={prelogonRescueInstalled}
                      onToggleEnabled={handleToggleDesktopAutostartEnabled}
                      onToggleMinimized={handleToggleDesktopAutostartMinimized}
                      onSyncCurrentPath={handleSyncDesktopAutostartPath}
                      onRetryLoad={() => void loadDesktopAutostart({ forceLoading: true })}
                    />
                  )}

                  {/* Android Background Power & Exit Policy + Battery Guide */}
                  {platform === "android" && (
                    <div className="space-y-2.5">
                      <div
                        className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.45)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-semibold text-[12.5px]">划掉后台卡片后保持常驻守护</div>
                          <div className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                            {androidKeepAlive
                              ? "已开启：多任务划掉后仍在后台保活收信（可随时在通知栏点「断开退出」）"
                              : "默认关闭（省电推荐）：多任务划掉即干净退出并关闭状态栏守护，不霸占后台"}
                          </div>
                        </div>
                        <TogglePill
                          checked={androidKeepAlive}
                          onChange={(nextVal) => {
                            const saved = setAndroidBackgroundKeepAlive(nextVal);
                            setAndroidKeepAlive(saved);
                            setTip(
                              saved
                                ? "已开启后台常驻守护（划掉后台卡片仍持续收信，可在通知栏一键断开退出）"
                                : "已设为划掉后台卡片即干净退出（更省电，不常驻状态栏）"
                            );
                          }}
                        />
                      </div>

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

                      <div
                        className="p-3.5 rounded-2xl space-y-2.5"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.45)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-start justify-between gap-2.5 flex-wrap">
                          <div className="space-y-0.5 min-w-0">
                            <div className="font-semibold text-[12.5px] flex items-center gap-1.5">
                              <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                              <span>只读诊断探针与穿云无线调试（ADB）</span>
                            </div>
                            <div className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                              网络与 DNS 只读诊断常驻就绪；穿云无线调试每次须由你在本机弹窗亲自确认（默认 15 分钟自动断开）。
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap text-[11.5px]">
                          <span
                            className="px-2.5 py-0.5 rounded-full font-medium"
                            style={{
                              background:
                                androidAdbState?.discovery?.best_connect_port ||
                                androidAdbState?.discovery?.tcpip_5555_open
                                  ? "rgba(16, 185, 129, 0.14)"
                                  : "rgba(var(--surface-rgb), 0.72)",
                              color:
                                androidAdbState?.discovery?.best_connect_port ||
                                androidAdbState?.discovery?.tcpip_5555_open
                                  ? "var(--ok)"
                                  : "var(--text-secondary)",
                              border: "1px solid var(--border-subtle)",
                            }}
                          >
                            {androidAdbState?.discovery?.best_connect_port
                              ? `已发现无线调试 :${androidAdbState.discovery.best_connect_port}${
                                  androidAdbState.discovery.tcpip_5555_open &&
                                  androidAdbState.discovery.best_connect_port !== 5555
                                    ? " · 5555 待命"
                                    : ""
                                }`
                              : androidAdbState?.discovery?.tcpip_5555_open
                                ? "已就绪 · :5555 纯 5G 待命"
                                : "未检测到活跃无线调试端口"}
                          </span>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                          {onRefreshAndroidAdb && (
                            <button
                              type="button"
                              onClick={() => {
                                onRefreshAndroidAdb();
                                setTip("已触发本机无线调试端口与 5555 探测刷新");
                              }}
                              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
                            >
                              <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                              <span>刷新端口检测</span>
                            </button>
                          )}
                          {onOpenWirelessDebugging && (
                            <button
                              type="button"
                              onClick={() => onOpenWirelessDebugging()}
                              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
                              style={{ color: "var(--accent-strong)" }}
                            >
                              <Sliders className="w-3.5 h-3.5 shrink-0" />
                              <span>打开无线调试</span>
                            </button>
                          )}
                          {onRunLocalPhoneProbe && (
                            <button
                              type="button"
                              disabled={probingPhone}
                              onClick={async () => {
                                if (probingPhone) return;
                                setProbingPhone(true);
                                setPhoneProbeError(null);
                                try {
                                  const probe = await onRunLocalPhoneProbe();
                                  if (probe && probe.ok !== false && !probe.error) {
                                    setPhoneProbeReport({
                                      platform: "android",
                                      received_at: new Date().toISOString(),
                                      probe,
                                    });
                                    setTip("已完成本机只读网络与云阵列探针自检");
                                  } else if (probe && (probe.ok === false || probe.error)) {
                                    setPhoneProbeError(
                                      typeof probe.error === "string" && probe.error.trim()
                                        ? `本机网络自检失败：${probe.error}`
                                        : "本机网络自检失败，请稍后重试"
                                    );
                                  } else {
                                    setPhoneProbeError("当前客户端版本暂不支持原生网络探针");
                                  }
                                } catch (err) {
                                  setPhoneProbeError(
                                    err instanceof Error ? err.message : "本机网络自检异常"
                                  );
                                } finally {
                                  setProbingPhone(false);
                                }
                              }}
                              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-60"
                            >
                              <Wifi className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                              <span>{probingPhone ? "自检中..." : "本机网络自检"}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {platform !== "android" && (onRequestRemotePhoneProbe || onFetchLatestPhoneProbe) && (
                    <div
                      className="p-3.5 rounded-2xl space-y-2.5"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.45)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold text-[12.5px] flex items-center gap-1.5">
                          <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                          <span>手机远端只读诊断探针</span>
                        </div>
                        <div className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                          经云阵列 5G / 局域网安全拉取手机只读网络、DNS、代理与云节点连通摘要（零侵入、免弹窗）。
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        {onRequestRemotePhoneProbe && (
                          <button
                            type="button"
                            disabled={probingPhone || !connected}
                            onClick={() => {
                              setProbingPhone(true);
                              setPhoneProbeError(null);
                              void onRequestRemotePhoneProbe()
                                .then((res) => {
                                  if (res.report) setPhoneProbeReport(res.report);
                                  if (res.ok) setTip(res.message);
                                  else setPhoneProbeError(res.message);
                                })
                                .catch((err) => {
                                  setPhoneProbeError(
                                    err instanceof Error ? err.message : "拉取手机诊断探针失败"
                                  );
                                })
                                .finally(() => setProbingPhone(false));
                            }}
                            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-55"
                            style={{ color: "var(--accent-strong)" }}
                          >
                            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${probingPhone ? "animate-spin" : ""}`} />
                            <span>{probingPhone ? "正在探测手机网络…" : "拉取手机网络诊断"}</span>
                          </button>
                        )}
                        {onFetchLatestPhoneProbe && (
                          <button
                            type="button"
                            disabled={probingPhone || !connected}
                            onClick={() => {
                              setProbingPhone(true);
                              setPhoneProbeError(null);
                              void onFetchLatestPhoneProbe()
                                .then((latest) => {
                                  if (latest) {
                                    setPhoneProbeReport(latest);
                                    setTip("已载入最近一条手机只读诊断记录");
                                  } else {
                                    setPhoneProbeError("暂无历史手机诊断记录，请先点击「拉取手机网络诊断」");
                                  }
                                })
                                .catch((err) => {
                                  setPhoneProbeError(
                                    err instanceof Error ? err.message : "读取历史记录失败"
                                  );
                                })
                                .finally(() => setProbingPhone(false));
                            }}
                            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-55"
                          >
                            <FileText className="w-3.5 h-3.5 shrink-0" />
                            <span>查看最近记录</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {phoneProbeError && (
                    <div
                      className="rounded-xl px-3 py-2 text-[11.5px]"
                      style={{
                        background: "rgba(229, 72, 77, 0.12)",
                        border: "1px solid rgba(229, 72, 77, 0.34)",
                        color: "var(--danger)",
                      }}
                    >
                      {phoneProbeError}
                    </div>
                  )}

                  {phoneProbeReport?.probe && (() => {
                    const summary = summarizePhoneDiagProbe(phoneProbeReport.probe);
                    return (
                      <div
                        className="rounded-2xl p-3 space-y-1.5 text-[11.5px]"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.56)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap font-semibold text-[12px]">
                          <span>
                            手机网络诊断摘要 · {summary.transportLabel}
                            {summary.hasVpn ? "（含 VPN）" : ""}
                          </span>
                          {summary.collectedAtMs && (
                            <span className="text-[10.5px] font-normal tabular-nums" style={{ color: "var(--text-secondary)" }}>
                              {formatSyncTimestamp(summary.collectedAtMs)}
                            </span>
                          )}
                        </div>
                        <div style={{ color: "var(--text-secondary)" }}>系统代理：{summary.proxyLabel}</div>
                        <div style={{ color: "var(--text-secondary)" }}>DNS 探测：{summary.dnsSummary}</div>
                        <div style={{ color: "var(--text-secondary)" }}>云阵列连通：{summary.cloudSummary}</div>
                        <div style={{ color: "var(--text-secondary)" }}>
                          保活态：{summary.batteryLabel} ｜ 无线调试：{summary.adbPortsLabel}
                        </div>
                      </div>
                    );
                  })()}
                </section>

                {/* Collapsible Compact Endpoint List & Bearer Token */}
                <section className="glass-panel rounded-[24px] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[13.5px] font-semibold">
                        {isAndroidUnpaired ? "高级：手动填写节点与令牌" : "网关与云阵列 443 端点列表"}
                      </span>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums shrink-0"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.55)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        共 {endpoints.length} 个
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {endpointsExpanded && (
                        <button
                          type="button"
                          onClick={() =>
                            setEndpoints((prev) => [
                              ...prev,
                              { url: "", sni: "catrelay-v1.internal", cert_sha256: "", label: "备用云节点" },
                            ])
                          }
                          className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>新增</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setEndpointsExpanded((v) => !v)}
                        className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                        style={{ color: "var(--accent-strong)" }}
                      >
                        <span>{endpointsExpanded ? "收起列表" : "展开编辑"}</span>
                        {endpointsExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {/* Compact Collapsed Preview (top 2 nodes only) */}
                  {!endpointsExpanded && !isAndroidUnpaired && (
                    <div className="space-y-2">
                      {endpoints.slice(0, 2).map((ep, idx) => {
                        const info = summarizeEndpointCompact(ep);
                        return (
                          <div
                            key={`${ep.url}-${idx}`}
                            className="px-3 py-2 rounded-2xl flex items-center justify-between gap-2 min-w-0"
                            style={{
                              background: "rgba(var(--surface-rgb), 0.42)",
                              border: "1px solid var(--border-subtle)",
                            }}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                                style={{ background: info.badgeBg, color: info.badgeColor }}
                              >
                                {info.badge}
                              </span>
                              <span className="text-[12px] font-medium truncate">{info.title}</span>
                              <span
                                className="text-[11px] font-mono opacity-65 truncate hidden sm:inline"
                                title={ep.url}
                              >
                                {info.hostText}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="text-[11px] font-mono opacity-65 truncate max-w-[130px] sm:hidden">
                                {info.hostText}
                              </span>
                              {info.hasPin && (
                                <ShieldCheck
                                  className="w-3.5 h-3.5 shrink-0"
                                  style={{ color: "var(--ok)" }}
                                  aria-label="已锁定证书指纹"
                                />
                              )}
                            </div>
                          </div>
                        );
                      })}

                      {endpoints.length > 2 && (
                        <button
                          type="button"
                          onClick={() => setEndpointsExpanded(true)}
                          className="w-full py-2 px-3 rounded-2xl text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-opacity hover:opacity-100 opacity-85"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.34)",
                            border: "1px dashed var(--border-subtle)",
                            color: "var(--accent-strong)",
                          }}
                        >
                          <span>其余 {endpoints.length - 2} 个节点已折叠 · 点击展开查看或编辑全部</span>
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                        </button>
                      )}
                    </div>
                  )}

                  {!endpointsExpanded && isAndroidUnpaired && (
                    <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                      推荐使用上方「扫一扫电脑二维码」自动配置，无需手填地址与令牌；如需手动调试可点右上角「展开编辑」。
                    </p>
                  )}

                  {/* Full Editable Node List + Token Form (when expanded) */}
                  {endpointsExpanded && (
                    <div className="space-y-3 pt-1">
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
                    </div>
                  )}
                </section>

                {/* Pairing Re-Import / Scan Card (shown when paired on Android or always on Desktop) */}
                {!isAndroidUnpaired && (
                  <section className="glass-panel rounded-[24px] p-4 space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                        <ScanLine className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>{platform === "android" ? "重新扫码 / 粘贴导入配对" : "导入配对口令 / 备用导出"}</span>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {platform === "android" && (
                          <>
                            <button
                              type="button"
                              onClick={() => setScannerOpen(true)}
                              className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
                              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                            >
                              <ScanLine className="w-3.5 h-3.5" />
                              <span>扫一扫配对</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handlePasteClipboardPairing()}
                              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                            >
                              <ClipboardPaste className="w-3.5 h-3.5" />
                              <span>粘贴剪贴板</span>
                            </button>
                          </>
                        )}
                        {connected && platform === "android" && (
                          <button
                            type="button"
                            onClick={() => void handleGeneratePairing(false)}
                            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer shrink-0"
                          >
                            分享给另一台设备
                          </button>
                        )}
                      </div>
                    </div>

                    {pairingText && platform === "android" && (
                      <div className="flex flex-col items-center gap-2.5 pt-1">
                        <PairingQrSvg value={pairingText} size={180} ecc="L" border={2} />
                        <button
                          type="button"
                          onClick={() => void copyPairing()}
                          className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
                          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                        >
                          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{copied ? "已复制到剪贴板" : "复制紧凑配对口令"}</span>
                        </button>
                      </div>
                    )}

                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={importText}
                        onChange={(e) => setImportText(e.target.value)}
                        placeholder="粘贴 catlink://p2#... 或 catlink://pair/v1 配对链接一键导入…"
                        className="flex-1 min-w-0 px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12px]"
                        style={{ color: "var(--text-primary)" }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleImportPairing()}
                        className="spring-btn px-4 py-2 rounded-full text-[12px] font-medium cursor-pointer shrink-0"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        一键导入并重连
                      </button>
                    </div>
                  </section>
                )}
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

                  {/* Sound + Multi-Preset Picker + Custom Audio + Preview Toggles */}
                  <div className="space-y-3 pt-1 border-t border-[var(--border-subtle)]">
                    <div
                      className="p-3.5 rounded-2xl space-y-3"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div className="min-w-0 flex-1">
                          <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
                            <Volume2 className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                            <span>新消息提示音风格（清脆明显）</span>
                          </div>
                          <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                            支持经典清脆双嘀、水滴气泡、双音风铃或本地短音频，安卓锁屏通知频道自动同步
                          </div>
                        </div>
                        <div className="flex items-center gap-2.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleTestChime()}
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

                      {personalization.sound_enabled && (
                        <>
                          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                            {SOUND_PRESET_LIST.map((preset) => {
                              const active = activeSoundPreset === preset.id;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  onClick={() => handleSelectSoundPreset(preset.id)}
                                  className="spring-btn text-left p-2.5 rounded-xl cursor-pointer space-y-0.5"
                                  style={{
                                    background: active
                                      ? "rgba(var(--surface-rgb), 0.72)"
                                      : "rgba(var(--surface-rgb), 0.34)",
                                    border: active
                                      ? "1.5px solid var(--accent)"
                                      : "1px solid var(--border-subtle)",
                                  }}
                                >
                                  <div className="text-[12px] font-semibold truncate">{preset.label}</div>
                                  <div className="text-[10.5px] leading-snug opacity-75 line-clamp-2">
                                    {preset.description}
                                  </div>
                                </button>
                              );
                            })}
                          </div>

                          {activeSoundPreset === "custom" && (
                            <div
                              className="p-3 rounded-xl flex items-center justify-between gap-2.5 flex-wrap"
                              style={{
                                background: "rgba(var(--surface-rgb), 0.45)",
                                border: "1px solid var(--border-subtle)",
                              }}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <Music className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                                <span className="text-[11.5px] truncate">
                                  {personalization.custom_sound_name
                                    ? `当前音频：${personalization.custom_sound_name}`
                                    : "尚未导入本地短音频（MP3/WAV/OGG/M4A ≤ 1.2 MB）"}
                                </span>
                              </div>
                              {platform === "android" && (
                                <div className="w-full text-[10.5px] opacity-70">
                                  提示：自定义音频用于应用内前台提醒；安卓锁屏/后台通知栏会自动使用经典清脆双嘀，也可点下方进入系统通知铃声设置。
                                </div>
                              )}
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => customSoundInputRef.current?.click()}
                                  className="spring-btn px-3 py-1 rounded-full text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
                                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                                >
                                  <Upload className="w-3 h-3" />
                                  <span>选择音频</span>
                                </button>
                                {personalization.custom_sound_data_url && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onUpdatePersonalization(
                                        { custom_sound_data_url: null, custom_sound_name: null, sound_preset: "classic" },
                                        { skipCloudSync: true }
                                      );
                                      syncAndroidNotificationSound("classic");
                                      setTip("已移除自定义音频并切回经典清脆双嘀");
                                    }}
                                    className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] cursor-pointer"
                                  >
                                    清除
                                  </button>
                                )}
                              </div>
                            </div>
                          )}

                          {platform === "android" && (
                            <div className="space-y-1.5 pt-0.5">
                              {androidAudioStatus?.silenced && (
                                <div
                                  className="px-2.5 py-1.5 rounded-xl text-[11px] leading-snug"
                                  style={{
                                    background: "rgba(var(--surface-rgb), 0.45)",
                                    border: "1px solid var(--border-subtle)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {androidAudioStatus.dnd_silenced
                                    ? "手机当前开启了系统勿扰模式，应用内与锁屏消息提示音会跟随系统保持静音。"
                                    : androidAudioStatus.ringer_mode === "vibrate"
                                      ? "手机当前为振动模式，应用内与锁屏消息提示音会跟随系统保持静音。"
                                      : "手机当前为静音或通知音量为 0，应用内与锁屏消息提示音会跟随系统保持静音。"}
                                </div>
                              )}
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="text-[11px] opacity-75">
                                  锁屏/后台通知铃声也可直接去系统通知频道单独微调音量与震动
                                </span>
                                <button
                                  type="button"
                                  onClick={() => openAndroidNotificationSettings()}
                                  className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11px] font-medium cursor-pointer shrink-0"
                                  style={{ color: "var(--accent-strong)" }}
                                >
                                  系统通知铃声设置
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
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
                {platform === "tauri" && (!desktopAutostart || desktopAutostart.supported) && (
                  <section className="glass-panel rounded-[24px] p-4 space-y-2.5">
                    <div className="text-[13.5px] font-semibold">桌面客户端开机与托盘行为</div>
                    <DesktopAutostartCard
                      status={desktopAutostart}
                      loading={desktopAutostartLoading}
                      saving={desktopAutostartSaving}
                      error={desktopAutostartError}
                      prelogonRescueInstalled={prelogonRescueInstalled}
                      onToggleEnabled={handleToggleDesktopAutostartEnabled}
                      onToggleMinimized={handleToggleDesktopAutostartMinimized}
                      onSyncCurrentPath={handleSyncDesktopAutostartPath}
                      onRetryLoad={() => void loadDesktopAutostart({ forceLoading: true })}
                    />
                  </section>
                )}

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

                  {/* Burst Merge Window (Wide Presets + 0..30s Custom Slider & Numeric Input) */}
                  <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-[13px] font-semibold flex items-center gap-1.5">
                        <Timer className="w-4 h-4" style={{ color: "var(--accent)" }} />
                        <span>连发聚合等待时间（自由设定 0～30 秒）</span>
                      </div>
                      <span
                        className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold tabular-nums"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {personalization.burst_merge_ms <= 0
                          ? "已关闭（逐条即发）"
                          : `${(personalization.burst_merge_ms / 1000).toFixed(
                              personalization.burst_merge_ms % 1000 === 0 ? 0 : 1
                            )} 秒聚合窗`}
                      </span>
                    </div>

                    <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                      设为「关闭（0 秒）」时每条消息立刻发出；设为 1～30 秒时，纯文字发出后会先在输入框上方暂存倒计时，方便你连发多段自动合并成一条送出（带图片、文件、语音、表情包或 @ 引用默认跳过等待直接发出）。等待期间可随时点底部「立即发送」，或点「关排队」一键切回逐条即发。
                    </p>

                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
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
                              <span className="text-[12px] font-semibold">{opt.label}</span>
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

                    {/* Custom 0..30s Fine-Grained Slider + Direct Numeric Input */}
                    <div
                      className="p-3 rounded-2xl space-y-2"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.4)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-[12px] font-medium">自定义等待秒数（0～{MAX_BURST_SECONDS} 秒）</span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            max={MAX_BURST_SECONDS}
                            step={0.5}
                            value={burstCustomSecDraft}
                            onChange={(e) => {
                              setBurstCustomSecDraft(e.target.value);
                              const num = Number(e.target.value);
                              if (e.target.value.trim() !== "" && Number.isFinite(num)) {
                                handleApplyBurstSeconds(num);
                              }
                            }}
                            onBlur={() => {
                              const num = Number(burstCustomSecDraft);
                              handleApplyBurstSeconds(Number.isFinite(num) ? num : 0);
                            }}
                            aria-label="自定义连发聚合秒数"
                            className="w-16 px-2 py-1 rounded-xl bg-black/5 outline-none text-[12px] text-center font-semibold tabular-nums"
                            style={{ color: "var(--text-primary)" }}
                          />
                          <span className="text-[11.5px] opacity-75">秒</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <span className="text-[10.5px] opacity-65 shrink-0">0s</span>
                        <input
                          type="range"
                          min={0}
                          max={MAX_BURST_SECONDS}
                          step={0.5}
                          value={Math.min(MAX_BURST_SECONDS, Math.max(0, personalization.burst_merge_ms / 1000))}
                          onChange={(e) => handleApplyBurstSeconds(Number(e.target.value))}
                          className="flex-1 accent-[var(--accent)] cursor-pointer"
                        />
                        <span className="text-[10.5px] opacity-65 shrink-0">{MAX_BURST_SECONDS}s</span>
                      </div>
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
                          <span>自动加载缩略图并预缓存近期原图与材料</span>
                        </div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          开启后在 Wi-Fi 与 5G 下自动预缓存近期 4 MB 内文档与 8 MB 内高清原图，电脑关机也能随时看（本机封顶 {platform === "android" ? "512 MB" : "192 MB"} 自动淘汰，省流可关闭）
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

            {/* ==================== 1A. LOGICAL ARRAY & MULTI-TENANT ACCESS ==================== */}
            {activeSection === "logical_array" && arrayClient && (
              <SettingsLogicalArraySection
                arrayClient={arrayClient}
                socialIdentity={socialIdentity}
                friends={socialFriends}
                gatewayConnected={connected}
                supportsLogicalArrayV3={supportsLogicalArrayV3}
                refreshNonce={arrayRefreshNonce}
                onOpenJoinPassModal={(initialUri) => onOpenJoinArrayPass?.(initialUri)}
                onAfterLeaveArray={onAfterLeaveArray}
                onNotifyTip={setTip}
              />
            )}

            {/* ==================== 1B. SOCIAL IDENTITY, FRIEND CARD & MULTI-DEVICE ==================== */}
            {activeSection === "identity" && socialClient && (
              <IdentityCenterSection
                identity={socialIdentity}
                quota={socialQuota}
                socialClient={socialClient}
                loading={socialLoading}
                ownerAvatarDataUrl={safeOwnerAvatarUrl}
                onRefresh={async () => {
                  await onRefreshSocial?.();
                }}
                onOpenFriendCard={() => onOpenFriendCard?.()}
                onOpenAddFriend={() => onOpenAddFriend?.()}
                onOpenScanner={() => setScannerOpen(true)}
                onToast={(msg) => setTip(msg)}
              />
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
              <SettingsStorageSection
                imageCacheBytes={imageCacheBytes}
                backendStorage={backendStorage}
                connected={connected}
                capabilitiesLoaded={capabilitiesLoaded}
                supportsSelectiveClearUploads={Boolean(feedbackEnv?.capabilities?.selective_clear_uploads_v1)}
                supportsOriginRehydrate={Boolean(feedbackEnv?.capabilities?.origin_rehydrate_v1)}
                outboxBytes={outboxBytes}
                outboxItemCount={outboxItemCount}
                localOfflineCache={localOfflineCache}
                onClearMemoryCache={onClearMemoryCache}
                onClearAllLocalMessages={onClearAllLocalMessages}
                onNotifyTip={setTip}
              />
            )}

            {/* ==================== 6. AGENT INTEGRATION & FEEDBACK ==================== */}
            {activeSection === "agent_guide" && (
              <SettingsAgentGuideSection
                env={
                  feedbackEnv || {
                    version: appRuntimeInfo.version,
                    platform: appRuntimeInfo.platform,
                    connected,
                    connectionDetail,
                    endpointCount: connection.endpoints.length,
                    capabilities: {},
                  }
                }
                onOpenFeedbackModal={
                  onOpenFeedbackModal ||
                  (() => setTip("请从左侧对话列表顶部 + 菜单打开意见反馈中心"))
                }
                onRefreshCapabilities={onRefreshCapabilities}
                onNotifyTip={setTip}
              />
            )}

            {/* ==================== 7. ABOUT & APP UPDATES ==================== */}
            {activeSection === "updates" && (
              <SettingsUpdatesSection
                appRuntimeInfo={appRuntimeInfo}
                updateCheckResult={updateCheckResult}
                checkingUpdate={checkingUpdate}
                updateProgress={updateProgress}
                savedMirrorPrefix={savedMirrorPrefix}
                onUpdatePersonalization={onUpdatePersonalization}
                onCheckForUpdates={onCheckForUpdates}
                onStartSelfUpdate={onStartSelfUpdate}
                onResumeAndroidInstall={onResumeAndroidInstall}
                onDismissUpdateProgress={onDismissUpdateProgress}
                onNotifyTip={setTip}
              />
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
