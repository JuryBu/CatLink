import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Cloud,
  Copy,
  EyeOff,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  Monitor,
  QrCode,
  RefreshCw,
  ScanLine,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Timer,
  Trash2,
  UserCheck,
  UserPlus,
  ImagePlus,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { readNativeClipboardText, registerCatLinkBackHandler } from "../../api/platform";
import {
  formatRecoveryCodeGroups,
  parseMigrationUriPreview,
  redactSocialSecretsInText,
  validateRecoveryCode,
} from "../../social/cardUri";
import type { CatLinkSocialClient } from "../../social/socialClient";
import type {
  SocialDeviceInfo,
  SocialIdentityProfile,
  SocialMigrationQrPayload,
  SocialPrivacySettings,
  SocialQuotaSummary,
  SocialRecoveryCodePayload,
} from "../../social/socialTypes";
import { formatRelativeTimeSmart, formatSyncDateTime } from "../../utils/dateFormat";
import { formatBytes } from "../../utils/themeSchedule";
import { AvatarCropModal } from "../AvatarCropModal";
import { PairingQrSvg } from "../PairingQrModal";

export interface IdentityCenterSectionProps {
  identity: SocialIdentityProfile | null;
  quota: SocialQuotaSummary | null;
  socialClient: CatLinkSocialClient;
  loading?: boolean;
  ownerAvatarDataUrl?: string | null;
  onRefresh: () => Promise<void>;
  onOpenFriendCard: () => void;
  onOpenAddFriend: () => void;
  onOpenScanner: () => void;
  onToast?: (msg: string) => void;
}

type CardKey = "identity" | "privacy" | "devices" | "migration" | "quota";

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || "");
  const lower = raw.toLowerCase();
  if (lower.includes("404") || lower.includes("尚未初始化本地社交引擎")) {
    return "当前网关版本暂不支持该功能，请升级本机网关至 v2.0.0 后再试";
  }
  return redactSocialSecretsInText(raw) || fallback;
}

function formatPlatformLabel(platform: string): string {
  const p = (platform || "").toLowerCase();
  if (p === "android") return "安卓手机";
  if (p === "windows") return "Windows 电脑";
  if (p === "macos" || p === "darwin") return "Mac 电脑";
  if (p === "linux") return "Linux 电脑";
  if (p === "bridge") return "本机网关";
  return "其他设备";
}

function renderPlatformIcon(platform: string, className: string): ReactNode {
  const p = (platform || "").toLowerCase();
  if (p === "android") return <Smartphone className={className} />;
  if (p === "windows" || p === "macos" || p === "darwin") return <Laptop className={className} />;
  if (p === "bridge") return <Server className={className} />;
  return <Monitor className={className} />;
}

function formatMiBCap(bytes: number | undefined, fallbackMiB = 32): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) {
    return `${fallbackMiB} MiB`;
  }
  const mib = bytes / (1024 * 1024);
  if (Math.abs(mib - Math.round(mib)) < 0.05) {
    return `${Math.round(mib)} MiB`;
  }
  return `${mib.toFixed(1)} MiB`;
}

function formatConfirmCodeSpaced(code: string): string {
  const clean = code.replace(/\s+/g, "");
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
}

interface SubCardProps {
  icon: ReactNode;
  title: string;
  summary?: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}

function CollapsibleSubCard({
  icon,
  title,
  summary,
  expanded,
  onToggle,
  children,
}: SubCardProps): JSX.Element {
  return (
    <div
      className="glass-panel rounded-[22px] overflow-hidden min-w-0"
      style={{ border: "1px solid var(--border-color)" }}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="w-full px-4 py-3.5 flex items-center justify-between gap-2.5 text-left cursor-pointer min-w-0"
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span className="shrink-0 flex items-center justify-center" style={{ color: "var(--accent)" }}>
            {icon}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold truncate" style={{ color: "var(--text-primary)" }}>
              {title}
            </div>
            {summary && (
              <div className="text-[11px] truncate mt-0.5" style={{ color: "var(--text-secondary)" }}>
                {summary}
              </div>
            )}
          </div>
        </div>
        <span
          className="w-7 h-7 rounded-full flex items-center justify-center shrink-0"
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.68)",
            color: "var(--text-secondary)",
          }}
        >
          {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </span>
      </button>

      {expanded && (
        <div
          className="px-4 pb-4 pt-1 space-y-3 min-w-0 border-t"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

interface ToggleSwitchRowProps {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  busy?: boolean;
  onChange: (next: boolean) => void;
}

function ToggleSwitchRow({
  label,
  description,
  checked,
  disabled,
  busy,
  onChange,
}: ToggleSwitchRowProps): JSX.Element {
  return (
    <div
      className="rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-3 min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.48)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-semibold break-words" style={{ color: "var(--text-primary)" }}>
          {label}
        </div>
        <div className="text-[11px] leading-snug mt-0.5 break-words" style={{ color: "var(--text-secondary)" }}>
          {description}
        </div>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled || busy}
        onClick={() => onChange(!checked)}
        className="spring-btn relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 cursor-pointer disabled:opacity-45"
        style={{
          background: checked ? "var(--accent)" : "rgba(var(--surface-muted-rgb), 0.95)",
          border: checked ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
        }}
      >
        <span
          className="inline-block h-4.5 w-4.5 rounded-full shadow-sm transition-transform duration-200"
          style={{
            width: "18px",
            height: "18px",
            background: checked ? "var(--accent-text)" : "var(--text-secondary)",
            transform: checked ? "translateX(20px)" : "translateX(1px)",
          }}
        />
      </button>
    </div>
  );
}

export function IdentityCenterSection({
  identity,
  quota,
  socialClient,
  loading = false,
  ownerAvatarDataUrl = null,
  onRefresh,
  onOpenFriendCard,
  onOpenAddFriend,
  onOpenScanner,
  onToast,
}: IdentityCenterSectionProps): JSX.Element {
  const isInitialized = Boolean(identity?.initialized);

  const [expandedCards, setExpandedCards] = useState<Record<CardKey, boolean>>({
    identity: true,
    privacy: true,
    devices: false,
    migration: !identity?.initialized,
    quota: true,
  });

  const toggleCard = useCallback((key: CardKey) => {
    setExpandedCards((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Identity nickname edit / init / avatar upload
  const [nicknameDraft, setNicknameDraft] = useState<string>(identity?.display_name ?? "");
  const [savingNickname, setSavingNickname] = useState<boolean>(false);
  const [savingAvatar, setSavingAvatar] = useState<boolean>(false);
  const [cropAvatarFile, setCropAvatarFile] = useState<File | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);

  const commitAvatarDataUrl = useCallback(
    async (dataUrl: string, successToast = "好友展示头像已更新并同步给好友") => {
      setSavingAvatar(true);
      setIdentityError(null);
      try {
        // Fast path: reuse already-cropped WebP dataUrl within 24 KiB to avoid double compression loss
        let fittedB64: string | null = null;
        if (dataUrl.startsWith("data:image/webp;base64,")) {
          const directB64 = dataUrl.slice("data:image/webp;base64,".length);
          if (Math.ceil((directB64.length * 3) / 4) <= 24 * 1024) {
            fittedB64 = directB64;
          }
        }
        if (!fittedB64) {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("头像图片读取失败"));
            el.src = dataUrl;
          });
          const compressToLimit = (size: number, quality: number): string | null => {
            const canvas = document.createElement("canvas");
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext("2d");
            if (!ctx) throw new Error("浏览器不支持画布压缩");
            ctx.drawImage(img, 0, 0, size, size);
            const out = canvas.toDataURL("image/webp", quality);
            if (!out.startsWith("data:image/webp;base64,")) {
              throw new Error("当前浏览器暂不支持导出 WebP 好友名片头像，请在桌面端或新版系统 WebView 中更换");
            }
            const b64 = out.slice("data:image/webp;base64,".length);
            return Math.ceil((b64.length * 3) / 4) <= 24 * 1024 ? b64 : null;
          };
          fittedB64 =
            compressToLimit(128, 0.82) ??
            compressToLimit(128, 0.62) ??
            compressToLimit(96, 0.6) ??
            compressToLimit(80, 0.52) ??
            compressToLimit(64, 0.45);
        }
        if (!fittedB64) {
          throw new Error("图片压缩后仍超过 24 KB，请换一张更简洁的头像");
        }
        await socialClient.updateSettings({ avatar_webp_b64: fittedB64 });
        await onRefresh();
        onToast?.(successToast);
      } catch (err) {
        setIdentityError(err instanceof Error ? err.message : "头像更新失败");
      } finally {
        setSavingAvatar(false);
      }
    },
    [socialClient, onRefresh, onToast]
  );
  const [initNickname, setInitNickname] = useState<string>("");
  const [initializing, setInitializing] = useState<boolean>(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [copiedSafety, setCopiedSafety] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  // Privacy switches
  const [privacyDraft, setPrivacyDraft] = useState<SocialPrivacySettings>({
    allow_direct_add: identity?.settings.allow_direct_add ?? true,
    show_online_presence: identity?.settings.show_online_presence ?? true,
    send_read_receipts: identity?.settings.send_read_receipts ?? true,
  });
  const [savingPrivacyKey, setSavingPrivacyKey] = useState<keyof SocialPrivacySettings | null>(null);
  const [privacyError, setPrivacyError] = useState<string | null>(null);

  // Devices revoke confirmation
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  // Migration QR
  const [migrationQr, setMigrationQr] = useState<SocialMigrationQrPayload | null>(null);
  const [loadingMigrationQr, setLoadingMigrationQr] = useState<boolean>(false);
  const [migrationQrError, setMigrationQrError] = useState<string | null>(null);
  const [migrationNowMs, setMigrationNowMs] = useState<number>(() => Date.now());
  const [copiedMigrationUri, setCopiedMigrationUri] = useState<boolean>(false);

  // Recovery code export
  const [showRecoveryWarn, setShowRecoveryWarn] = useState<boolean>(false);
  const [recoveryAckChecked, setRecoveryAckChecked] = useState<boolean>(false);
  const [loadingRecovery, setLoadingRecovery] = useState<boolean>(false);
  const [recoveryPayload, setRecoveryPayload] = useState<SocialRecoveryCodePayload | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState<boolean>(false);

  // Restore account via recovery code or migration URI
  const [restoreInput, setRestoreInput] = useState<string>("");
  const [restoreExtraLabel, setRestoreExtraLabel] = useState<string>("");
  const [restoring, setRestoring] = useState<boolean>(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreSuccess, setRestoreSuccess] = useState<string | null>(null);

  const timersRef = useRef<number[]>([]);
  const confirmRevokeIdRef = useRef(confirmRevokeId);
  confirmRevokeIdRef.current = confirmRevokeId;
  const showRecoveryWarnRef = useRef(showRecoveryWarn);
  showRecoveryWarnRef.current = showRecoveryWarn;
  const recoveryPayloadRef = useRef(recoveryPayload);
  recoveryPayloadRef.current = recoveryPayload;
  const migrationQrRef = useRef(migrationQr);
  migrationQrRef.current = migrationQr;

  const hasSensitivePanelOpen = Boolean(
    confirmRevokeId || showRecoveryWarn || migrationQr || recoveryPayload
  );

  useEffect(() => {
    if (!hasSensitivePanelOpen) return;
    return registerCatLinkBackHandler(() => {
      if (confirmRevokeIdRef.current) {
        setConfirmRevokeId(null);
        return true;
      }
      if (showRecoveryWarnRef.current) {
        setShowRecoveryWarn(false);
        setRecoveryAckChecked(false);
        return true;
      }
      if (recoveryPayloadRef.current) {
        setRecoveryPayload(null);
        return true;
      }
      if (migrationQrRef.current) {
        setMigrationQr(null);
        return true;
      }
      return false;
    }, 18);
  }, [hasSensitivePanelOpen]);

  useEffect(() => {
    setNicknameDraft(identity?.display_name ?? "");
    if (identity?.settings) {
      setPrivacyDraft({
        allow_direct_add: identity.settings.allow_direct_add,
        show_online_presence: identity.settings.show_online_presence,
        send_read_receipts: identity.settings.send_read_receipts,
      });
    }
  }, [identity]);

  useEffect(() => {
    return () => {
      for (const id of timersRef.current) window.clearTimeout(id);
      timersRef.current = [];
    };
  }, []);

  // Countdown tick only while migration QR is open and not yet expired
  useEffect(() => {
    if (!migrationQr) return;
    setMigrationNowMs(Date.now());
    const interval = window.setInterval(() => {
      const now = Date.now();
      setMigrationNowMs(now);
      if (now >= migrationQr.expires_at_ms) {
        window.clearInterval(interval);
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [migrationQr]);

  const scheduleTempFlag = useCallback((setter: (v: boolean) => void, ms = 1800) => {
    setter(true);
    const id = window.setTimeout(() => setter(false), ms);
    timersRef.current.push(id);
  }, []);

  const handleManualRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh]);

  const handleInitIdentity = useCallback(async () => {
    const trimmed = initNickname.trim();
    if (!trimmed) {
      setIdentityError("请先填写好友看到的昵称");
      return;
    }
    setInitializing(true);
    setIdentityError(null);
    try {
      await socialClient.initLocalIdentity(trimmed);
      setInitNickname("");
      await onRefresh();
      onToast?.("已创建我的电子身份证");
    } catch (err) {
      setIdentityError(formatErrorMessage(err, "创建电子身份证失败，请稍后重试"));
    } finally {
      setInitializing(false);
    }
  }, [initNickname, socialClient, onRefresh, onToast]);

  const handleSaveNickname = useCallback(async () => {
    const trimmed = nicknameDraft.trim();
    if (!trimmed) {
      setIdentityError("昵称不能为空");
      return;
    }
    setSavingNickname(true);
    setIdentityError(null);
    try {
      await socialClient.updateSettings({ display_name: trimmed });
      await onRefresh();
      onToast?.("昵称已更新并同步");
    } catch (err) {
      setIdentityError(formatErrorMessage(err, "更新昵称失败，请稍后重试"));
    } finally {
      setSavingNickname(false);
    }
  }, [nicknameDraft, socialClient, onRefresh, onToast]);

  const handleTogglePrivacy = useCallback(
    async (key: "allow_direct_add" | "show_online_presence" | "send_read_receipts", nextVal: boolean) => {
      if (!isInitialized) return;
      const prevVal = privacyDraft[key];
      setPrivacyDraft((prev) => ({ ...prev, [key]: nextVal }));
      setSavingPrivacyKey(key);
      setPrivacyError(null);
      try {
        await socialClient.updateSettings({ [key]: nextVal });
        await onRefresh();
        onToast?.("隐私设置已保存");
      } catch (err) {
        setPrivacyDraft((prev) => ({ ...prev, [key]: prevVal }));
        setPrivacyError(formatErrorMessage(err, "保存隐私设置失败，请稍后重试"));
      } finally {
        setSavingPrivacyKey(null);
      }
    },
    [isInitialized, privacyDraft, socialClient, onRefresh, onToast]
  );

  const handleRevokeDevice = useCallback(
    async (dev: SocialDeviceInfo) => {
      setRevokingId(dev.device_id);
      setDeviceError(null);
      try {
        await socialClient.revokeDevice(dev.device_id);
        setConfirmRevokeId(null);
        await onRefresh();
        onToast?.(`已将设备「${dev.label || formatPlatformLabel(dev.platform)}」强制下线`);
      } catch (err) {
        setDeviceError(formatErrorMessage(err, "强制下线失败，请稍后重试"));
      } finally {
        setRevokingId(null);
      }
    },
    [socialClient, onRefresh, onToast]
  );

  const handleGenerateMigrationQr = useCallback(async () => {
    setLoadingMigrationQr(true);
    setMigrationQrError(null);
    try {
      const payload = await socialClient.createMigrationQr();
      setMigrationQr(payload);
      setMigrationNowMs(Date.now());
    } catch (err) {
      setMigrationQrError(formatErrorMessage(err, "生成新设备迁移码失败，请稍后重试"));
    } finally {
      setLoadingMigrationQr(false);
    }
  }, [socialClient]);

  const handleExportRecoveryCode = useCallback(async () => {
    setLoadingRecovery(true);
    setRecoveryError(null);
    try {
      const payload = await socialClient.exportRecoveryCode();
      setRecoveryPayload(payload);
      setShowRecoveryWarn(false);
      setRecoveryAckChecked(false);
    } catch (err) {
      setRecoveryError(formatErrorMessage(err, "读取应急恢复码失败，请稍后重试"));
    } finally {
      setLoadingRecovery(false);
    }
  }, [socialClient]);

  const handlePasteRestore = useCallback(async () => {
    setRestoreError(null);
    setRestoreSuccess(null);
    try {
      const text = await readNativeClipboardText();
      if (text && text.trim()) {
        setRestoreInput(text.trim());
      } else {
        setRestoreError("剪贴板为空，请先复制应急恢复码或新设备迁移码");
      }
    } catch {
      setRestoreError("无法读取剪贴板，请手动长按输入框粘贴");
    }
  }, []);

  const restoreAnalysis = useMemo(() => {
    const trimmed = restoreInput.trim();
    if (!trimmed) return { mode: "empty" as const };
    if (/^catlink:\/\/d1#/i.test(trimmed)) {
      const preview = parseMigrationUriPreview(trimmed);
      return { mode: "migration" as const, preview };
    }
    const validation = validateRecoveryCode(trimmed);
    return { mode: "recovery" as const, validation };
  }, [restoreInput]);

  const canSubmitRestore = useMemo(() => {
    if (restoring) return false;
    if (restoreAnalysis.mode === "migration") {
      return restoreAnalysis.preview.valid && !restoreAnalysis.preview.expired;
    }
    if (restoreAnalysis.mode === "recovery") {
      return restoreAnalysis.validation.valid;
    }
    return false;
  }, [restoring, restoreAnalysis]);

  const handleSubmitRestore = useCallback(async () => {
    const trimmed = restoreInput.trim();
    if (!trimmed || !canSubmitRestore) return;
    setRestoring(true);
    setRestoreError(null);
    setRestoreSuccess(null);
    try {
      if (restoreAnalysis.mode === "migration") {
        await socialClient.applyMigrationQr(trimmed, restoreExtraLabel.trim() || undefined);
        setRestoreSuccess("已通过迁移码迁入旧账号身份");
        onToast?.("已成功迁入旧账号身份");
      } else if (restoreAnalysis.mode === "recovery") {
        const formatted = restoreAnalysis.validation.formatted || trimmed;
        await socialClient.importRecoveryCode(formatted, restoreExtraLabel.trim() || undefined);
        setRestoreSuccess("已通过 56 位应急恢复码找回旧账号");
        onToast?.("已成功找回旧账号身份");
      }
      setRestoreInput("");
      setRestoreExtraLabel("");
      await onRefresh();
    } catch (err) {
      setRestoreError(formatErrorMessage(err, "恢复旧账号失败，请核对内容后重试"));
    } finally {
      setRestoring(false);
    }
  }, [restoreInput, canSubmitRestore, restoreAnalysis, socialClient, restoreExtraLabel, onRefresh, onToast]);

  const sortedDevices = useMemo(() => {
    const list = identity?.devices ? [...identity.devices] : [];
    const currentId = identity?.device_id;
    list.sort((a, b) => {
      const aCur = Boolean(a.is_current || (currentId && a.device_id === currentId));
      const bCur = Boolean(b.is_current || (currentId && b.device_id === currentId));
      if (aCur !== bCur) return aCur ? -1 : 1;
      const aRev = Boolean(a.revoked);
      const bRev = Boolean(b.revoked);
      if (aRev !== bRev) return aRev ? 1 : -1;
      return (b.last_seen_ms ?? b.issued_at_ms ?? 0) - (a.last_seen_ms ?? a.issued_at_ms ?? 0);
    });
    return list;
  }, [identity?.devices, identity?.device_id]);

  const activeDevicesCount = useMemo(
    () => sortedDevices.filter((d) => !d.revoked).length,
    [sortedDevices]
  );

  const recoveryGroups = useMemo(() => {
    if (!recoveryPayload) return [];
    if (Array.isArray(recoveryPayload.word_groups) && recoveryPayload.word_groups.length > 0) {
      return recoveryPayload.word_groups;
    }
    return formatRecoveryCodeGroups(recoveryPayload.recovery_code).split("-").filter(Boolean);
  }, [recoveryPayload]);

  const migrationRemainingSec = useMemo(() => {
    if (!migrationQr) return 0;
    return Math.max(0, Math.ceil((migrationQr.expires_at_ms - migrationNowMs) / 1000));
  }, [migrationQr, migrationNowMs]);

  const connectedRelayCount = identity?.connected_relays?.length ?? 0;
  const nicknameChanged =
    isInitialized && nicknameDraft.trim().length > 0 && nicknameDraft.trim() !== (identity?.display_name ?? "");

  const privacyEnabledCount =
    Number(privacyDraft.allow_direct_add) +
    Number(privacyDraft.show_online_presence) +
    Number(privacyDraft.send_read_receipts);

  const quotaMetrics = useMemo(() => {
    if (!quota) return null;
    const used = Math.max(0, quota.user_used_bytes || 0);
    const total = Math.max(1, quota.user_quota_bytes || 1);
    const pctRaw = (used / total) * 100;
    const pctBar = Math.min(100, Math.max(used > 0 ? 3 : 0, pctRaw));
    const pctText = pctRaw > 0 && pctRaw < 1 ? "<1%" : `${Math.round(Math.min(100, pctRaw))}%`;
    const retentionDays = Math.max(1, Math.round((quota.retention_ms || 14 * 86_400_000) / 86_400_000));
    const maxFileLabel = formatMiBCap(quota.max_bundle_plain_bytes, 32);
    const toneColor =
      pctRaw >= 90 ? "var(--danger)" : pctRaw >= 75 ? "var(--warn)" : "var(--ok)";
    return { used, total, pctBar, pctText, retentionDays, maxFileLabel, toneColor };
  }, [quota]);

  return (
    <section className="space-y-3.5 min-w-0">
      {/* Section Header */}
      <div className="glass-panel rounded-[20px] px-4 py-3 flex items-center justify-between gap-2 flex-wrap min-w-0">
        <div className="min-w-0">
          <h2 className="m-0 text-[15px] font-bold flex items-center gap-1.5" style={{ color: "var(--text-primary)" }}>
            <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <span className="truncate">好友身份与多设备</span>
          </h2>
          <p className="m-0 text-[11.5px] mt-0.5 break-words" style={{ color: "var(--text-secondary)" }}>
            管理你的电子身份证、好友名片、防骚扰隐私开关与多设备安全漫游
          </p>
        </div>
        <button
          type="button"
          disabled={loading || refreshing}
          onClick={() => void handleManualRefresh()}
          className="spring-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer disabled:opacity-50 shrink-0"
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.72)",
            color: "var(--text-primary)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loading || refreshing ? "animate-spin" : ""}`} />
          <span>刷新状态</span>
        </button>
      </div>

      {(() => {
        const syncHint = socialClient.getBridgeAccountSyncHint(identity);
        if (!syncHint) return null;
        return (
          <div
            className="glass-panel rounded-[20px] p-3.5 flex flex-col gap-2.5 min-w-0"
            style={{
              border: "1px solid rgba(var(--accent-rgb), 0.35)",
              background: "rgba(var(--accent-rgb), 0.08)",
            }}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <Sparkles className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--accent)" }} />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  发现你的电脑已启用好友身份「{syncHint.display_name}」
                </div>
                <div className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  在电脑端「设置 → 好友名片与电子身份证 → 新设备迁移码」生成二维码，点下方按钮扫一下即可 3 秒同号入网
                  {syncHint.safety_code ? `（安全核验码 ${syncHint.safety_code}）` : ""}
                  ；同步后家里电脑全部关机时，手机也能直接连云聊好友。
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={onOpenScanner}
                className="spring-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                style={{
                  background: "var(--accent)",
                  color: "#fff",
                }}
              >
                <ScanLine className="w-3.5 h-3.5" />
                <span>扫电脑迁移码同步同号</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Card A: My Electronic ID Card */}
      <CollapsibleSubCard
        icon={<UserCheck className="w-4 h-4" />}
        title="我的电子身份证"
        summary={
          isInitialized
            ? `${identity?.display_name || "已启用"} · ${
                identity?.social_connected
                  ? connectedRelayCount > 0
                    ? `加密直连在线（${connectedRelayCount} 台入口）`
                    : "加密直连在线"
                  : "等待连入加密入口"
              }`
            : "尚未创建，创建后即可出示好友名片并端到端加密聊天"
        }
        expanded={expandedCards.identity}
        onToggle={() => toggleCard("identity")}
      >
        {!isInitialized ? (
          <div className="space-y-2.5 pt-1.5 min-w-0">
            <p className="m-0 text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              只需设定一个展示给好友的昵称，系统会为你在本机生成专属电子身份证与安全核验码；若你已有旧设备账号，也可以直接展开下方「换机与多设备漫游」一键找回。
            </p>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <input
                type="text"
                maxLength={32}
                value={initNickname}
                onChange={(e) => {
                  setInitNickname(e.target.value);
                  if (identityError) setIdentityError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleInitIdentity();
                  }
                }}
                placeholder="输入好友看到你的昵称…"
                className="selectable-text flex-1 min-w-0 px-3 py-2 rounded-xl text-[12.5px] outline-none"
                style={{
                  background: "rgba(var(--surface-rgb), 0.78)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              />
              <button
                type="button"
                disabled={initializing || !initNickname.trim()}
                onClick={() => void handleInitIdentity()}
                className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 shrink-0"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                {initializing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>创建我的电子身份证</span>
              </button>
            </div>
            {identityError && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(229, 72, 77, 0.12)",
                  color: "var(--danger)",
                }}
              >
                {identityError}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3 pt-1.5 min-w-0">
            {/* Connection Status Pill */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-medium"
                style={{
                  background: identity?.social_connected
                    ? "rgba(18, 184, 134, 0.14)"
                    : "rgba(229, 153, 24, 0.14)",
                  color: identity?.social_connected ? "var(--ok)" : "var(--warn)",
                }}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{
                    background: identity?.social_connected ? "var(--ok)" : "var(--warn)",
                  }}
                />
                <span>
                  {identity?.social_connected
                    ? connectedRelayCount > 0
                      ? `社交直连在线 · 已连 ${connectedRelayCount} 台入口`
                      : "社交直连在线"
                    : "暂未连入社交直连入口"}
                </span>
              </div>

              {identity?.safety_code && (
                <button
                  type="button"
                  onClick={() => {
                    void copyTextSafe(identity.safety_code).then((ok) => {
                      if (ok) {
                        scheduleTempFlag(setCopiedSafety, 1600);
                        onToast?.("已复制安全核验码");
                      }
                    });
                  }}
                  className="selectable-text spring-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-mono font-semibold cursor-pointer max-w-full"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.72)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                  title="点击复制安全核验码"
                >
                  <span className="font-sans text-[11px] font-normal" style={{ color: "var(--text-secondary)" }}>
                    安全核验码
                  </span>
                  <span className="truncate">{identity.safety_code}</span>
                  {copiedSafety ? (
                    <Check className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                  ) : (
                    <Copy className="w-3 h-3 shrink-0 opacity-65" />
                  )}
                </button>
              )}
            </div>

            {/* Avatar + Nickname Editor */}
            <div className="flex items-center gap-3 pt-0.5 flex-wrap">
              <input
                ref={avatarFileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  if (file.type.toLowerCase().includes("svg") || /\.svg$/i.test(file.name)) {
                    setIdentityError("暂不支持 SVG 矢量图作为头像，请选择 JPG/PNG/WebP 图片");
                    return;
                  }
                  setIdentityError(null);
                  setCropAvatarFile(file);
                }}
              />
              {identity?.avatar_url &&
              /^data:image\/(png|jpe?g|webp|gif|avif);base64,/i.test(identity.avatar_url) ? (
                <img
                  src={identity.avatar_url}
                  alt={identity.display_name || "我的头像"}
                  className="w-11 h-11 rounded-full object-cover shrink-0 border border-[var(--border-subtle)]"
                />
              ) : (
                <div
                  className="w-11 h-11 rounded-full flex items-center justify-center text-[15px] font-bold shrink-0"
                  style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
                >
                  {(identity?.display_name || "我").slice(0, 1).toUpperCase()}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  展示给好友的头像
                </div>
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  支持拖拽缩放裁剪，自动压缩至 24 KB 内并多设备同步
                </div>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
                {ownerAvatarDataUrl && (
                  <button
                    type="button"
                    disabled={savingAvatar}
                    onClick={() => void commitAvatarDataUrl(ownerAvatarDataUrl, "已一键同步你的个人头像给好友")}
                    className="glass-chrome spring-btn px-2.5 py-1.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-45"
                    style={{ color: "var(--accent-strong)" }}
                    title="直接复用你在「个人资料」里设置好的头像"
                  >
                    <Sparkles className="w-3 h-3 shrink-0" />
                    <span>同步个人头像</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={savingAvatar}
                  onClick={() => avatarFileInputRef.current?.click()}
                  className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45"
                  style={{ color: "var(--text-primary)" }}
                >
                  {savingAvatar ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <ImagePlus className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                  )}
                  <span>裁剪更换</span>
                </button>
              </div>
            </div>

            {/* Nickname Editor */}
            <div className="space-y-1.5 min-w-0">
              <label
                htmlFor="catlink-social-display-name"
                className="block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                展示给好友的昵称
              </label>
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <input
                  id="catlink-social-display-name"
                  type="text"
                  maxLength={32}
                  value={nicknameDraft}
                  onChange={(e) => {
                    setNicknameDraft(e.target.value);
                    if (identityError) setIdentityError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && nicknameChanged) {
                      e.preventDefault();
                      void handleSaveNickname();
                    }
                  }}
                  className="selectable-text flex-1 min-w-0 px-3 py-2 rounded-xl text-[13px] outline-none"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.76)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
                <button
                  type="button"
                  disabled={!nicknameChanged || savingNickname}
                  onClick={() => void handleSaveNickname()}
                  className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 shrink-0"
                  style={{
                    background: "var(--accent)",
                    color: "var(--accent-text)",
                  }}
                >
                  {savingNickname && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                  <span>保存昵称</span>
                </button>
              </div>
            </div>

            {identityError && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(229, 72, 77, 0.12)",
                  color: "var(--danger)",
                }}
              >
                {identityError}
              </div>
            )}

            {/* Quick Action Buttons */}
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={onOpenFriendCard}
                className="spring-btn flex-1 min-w-[164px] py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shadow-sm whitespace-nowrap"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                <QrCode className="w-4 h-4 shrink-0" />
                <span>出示我的好友名片</span>
              </button>

              <button
                type="button"
                onClick={onOpenScanner}
                className="spring-btn flex-1 min-w-[126px] py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.85)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <ScanLine className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                <span className="truncate">扫码加好友</span>
              </button>

              <button
                type="button"
                onClick={onOpenAddFriend}
                className="spring-btn py-2.5 px-3.5 rounded-full text-[12px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.62)",
                  color: "var(--text-secondary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <UserPlus className="w-3.5 h-3.5 shrink-0" />
                <span>粘贴名片码</span>
              </button>
            </div>
          </div>
        )}
      </CollapsibleSubCard>

      {/* Card B: Privacy & Anti-Harassment */}
      <CollapsibleSubCard
        icon={<Shield className="w-4 h-4" />}
        title="隐私与防骚扰"
        summary={isInitialized ? `已开启 ${privacyEnabledCount} / 3 项好友隐私偏好` : "创建电子身份证后可调整"}
        expanded={expandedCards.privacy}
        onToggle={() => toggleCard("privacy")}
      >
        <div className="space-y-2 pt-1.5 min-w-0">
          <ToggleSwitchRow
            label="允许持有我名片的人直接加好友"
            description="关闭后，别人即使扫到你之前发出的好友名片，也无法直接添加你"
            checked={privacyDraft.allow_direct_add}
            disabled={!isInitialized}
            busy={savingPrivacyKey === "allow_direct_add"}
            onChange={(next) => void handleTogglePrivacy("allow_direct_add", next)}
          />
          <ToggleSwitchRow
            label="向好友显示在线状态"
            description="开启后，已添加的好友可以在对话列表看到你当前是否在线"
            checked={privacyDraft.show_online_presence}
            disabled={!isInitialized}
            busy={savingPrivacyKey === "show_online_presence"}
            onChange={(next) => void handleTogglePrivacy("show_online_presence", next)}
          />
          <ToggleSwitchRow
            label="发送好友消息已读回执"
            description="开启后，你读过好友发来的消息时，对方会看到已读状态标记"
            checked={privacyDraft.send_read_receipts}
            disabled={!isInitialized}
            busy={savingPrivacyKey === "send_read_receipts"}
            onChange={(next) => void handleTogglePrivacy("send_read_receipts", next)}
          />
          {privacyError && (
            <div
              className="rounded-xl px-3 py-2 text-[11.5px] break-words"
              style={{
                background: "rgba(229, 72, 77, 0.12)",
                color: "var(--danger)",
              }}
            >
              {privacyError}
            </div>
          )}
        </div>
      </CollapsibleSubCard>

      {/* Card C: Signed-in My Devices */}
      <CollapsibleSubCard
        icon={<Laptop className="w-4 h-4" />}
        title="已登录的我的设备"
        summary={
          isInitialized
            ? `共 ${activeDevicesCount} 台活跃设备（含本机）`
            : "创建或恢复电子身份证后展示全部已登录设备"
        }
        expanded={expandedCards.devices}
        onToggle={() => toggleCard("devices")}
      >
        <div className="space-y-2.5 pt-1.5 min-w-0">
          {!isInitialized || sortedDevices.length === 0 ? (
            <div
              className="rounded-2xl px-3.5 py-3 text-[12px]"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                color: "var(--text-secondary)",
              }}
            >
              暂无已登记的登录设备记录。
            </div>
          ) : (
            sortedDevices.map((dev) => {
              const isCurrent = Boolean(
                dev.is_current || (identity?.device_id && dev.device_id === identity.device_id)
              );
              const isRevoked = Boolean(dev.revoked);
              const isConfirming = confirmRevokeId === dev.device_id;
              const isRevoking = revokingId === dev.device_id;
              const lastActiveText = dev.last_seen_ms
                ? `${formatRelativeTimeSmart(dev.last_seen_ms)}（${formatSyncDateTime(dev.last_seen_ms)}）`
                : dev.issued_at_ms
                  ? `登录于 ${formatSyncDateTime(dev.issued_at_ms)}`
                  : "暂无活跃记录";

              return (
                <div
                  key={dev.device_id}
                  className="rounded-2xl p-3 space-y-2 min-w-0"
                  style={{
                    background: isRevoked
                      ? "rgba(var(--surface-muted-rgb), 0.35)"
                      : "rgba(var(--surface-rgb), 0.52)",
                    border: isCurrent
                      ? "1px solid var(--accent)"
                      : "1px solid var(--border-subtle)",
                    opacity: isRevoked ? 0.68 : 1,
                  }}
                >
                  <div className="flex items-start justify-between gap-2.5 flex-wrap min-w-0">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <div
                        className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                        style={{
                          background: isCurrent ? "var(--accent-soft)" : "rgba(var(--surface-muted-rgb), 0.8)",
                          color: isCurrent ? "var(--accent)" : "var(--text-secondary)",
                        }}
                      >
                        {renderPlatformIcon(dev.platform, "w-4 h-4")}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[13px] font-semibold break-words">
                            {dev.label || formatPlatformLabel(dev.platform)}
                          </span>
                          {isCurrent && (
                            <span
                              className="px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                              style={{
                                background: "var(--accent-soft)",
                                color: "var(--accent)",
                              }}
                            >
                              当前设备
                            </span>
                          )}
                          {isRevoked ? (
                            <span
                              className="px-1.5 py-[1px] rounded-full text-[10px] font-medium shrink-0"
                              style={{
                                background: "rgba(229, 72, 77, 0.14)",
                                color: "var(--danger)",
                              }}
                            >
                              已强制下线
                            </span>
                          ) : dev.online ? (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-medium shrink-0"
                              style={{
                                background: "rgba(18, 184, 134, 0.14)",
                                color: "var(--ok)",
                              }}
                            >
                              <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--ok)" }} />
                              在线
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[11px] mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: "var(--text-secondary)" }}>
                          <span>{formatPlatformLabel(dev.platform)}</span>
                          <span>·</span>
                          <span>最近活跃：{lastActiveText}</span>
                        </div>
                      </div>
                    </div>

                    {!isCurrent && !isRevoked && !isConfirming && (
                      <button
                        type="button"
                        onClick={() => setConfirmRevokeId(dev.device_id)}
                        className="spring-btn inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-[11px] font-semibold cursor-pointer shrink-0"
                        style={{
                          background: "rgba(229, 72, 77, 0.12)",
                          color: "var(--danger)",
                          border: "1px solid rgba(229, 72, 77, 0.25)",
                        }}
                      >
                        <Trash2 className="w-3 h-3 shrink-0" />
                        <span>强制下线</span>
                      </button>
                    )}
                  </div>

                  {isConfirming && !isCurrent && !isRevoked && (
                    <div
                      className="rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px]"
                      style={{
                        background: "rgba(229, 72, 77, 0.10)",
                        border: "1px solid rgba(229, 72, 77, 0.26)",
                      }}
                    >
                      <span className="break-words min-w-0 flex-1" style={{ color: "var(--danger)" }}>
                        下线后该设备将立即失去收发好友消息权限，确认继续？
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isRevoking}
                          onClick={() => void handleRevokeDevice(dev)}
                          className="spring-btn px-3 py-1 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          style={{
                            background: "var(--danger)",
                            color: "#ffffff",
                          }}
                        >
                          {isRevoking ? "处理中…" : "确认下线"}
                        </button>
                        <button
                          type="button"
                          disabled={isRevoking}
                          onClick={() => setConfirmRevokeId(null)}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                          style={{
                            background: "rgba(var(--surface-muted-rgb), 0.82)",
                            color: "var(--text-primary)",
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {deviceError && (
            <div
              className="rounded-xl px-3 py-2 text-[11.5px] break-words"
              style={{
                background: "rgba(229, 72, 77, 0.12)",
                color: "var(--danger)",
              }}
            >
              {deviceError}
            </div>
          )}
        </div>
      </CollapsibleSubCard>

      {/* Card D: Device Migration & Account Recovery */}
      <CollapsibleSubCard
        icon={<KeyRound className="w-4 h-4" />}
        title="换机与多设备漫游"
        summary="生成新设备迁移码、备份 56 位应急恢复码，或从旧账号恢复"
        expanded={expandedCards.migration}
        onToggle={() => toggleCard("migration")}
      >
        <div className="space-y-3.5 pt-1.5 min-w-0">
          {/* Sub-block D1: Create New Device Migration QR */}
          <div
            className="rounded-2xl p-3.5 space-y-2.5 min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.48)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div className="flex items-start justify-between gap-2 flex-wrap min-w-0">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold flex items-center gap-1.5">
                  <QrCode className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                  <span>生成新设备迁移码</span>
                </div>
                <p className="m-0 text-[11px] mt-0.5 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                  在新手机或另一台电脑登录同一好友身份，迁移码仅在 180 秒内有效且一次性使用。
                </p>
              </div>
              <button
                type="button"
                disabled={!isInitialized || loadingMigrationQr}
                onClick={() => void handleGenerateMigrationQr()}
                className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 shrink-0"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                {loadingMigrationQr ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <QrCode className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{migrationQr ? "重新生成" : "生成迁移码"}</span>
              </button>
            </div>

            {migrationQrError && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(229, 72, 77, 0.12)",
                  color: "var(--danger)",
                }}
              >
                {migrationQrError}
              </div>
            )}

            {migrationQr && (
              <div
                className="rounded-2xl p-3.5 space-y-3 text-center min-w-0"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.62)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {/* Countdown & 6-digit Screen Confirm Code */}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-semibold tabular-nums"
                    style={{
                      background:
                        migrationRemainingSec > 0
                          ? "rgba(18, 184, 134, 0.14)"
                          : "rgba(229, 72, 77, 0.14)",
                      color: migrationRemainingSec > 0 ? "var(--ok)" : "var(--danger)",
                    }}
                  >
                    <Timer className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {migrationRemainingSec > 0
                        ? `剩余 ${migrationRemainingSec} 秒有效`
                        : "迁移码已过期，请重新生成"}
                    </span>
                  </span>
                </div>

                {migrationRemainingSec > 0 && (
                  <>
                    <div className="flex justify-center">
                      <PairingQrSvg
                        value={migrationQr.uri}
                        size={196}
                        ecc="L"
                        border={2}
                        ariaLabel="新设备迁移二维码"
                      />
                    </div>

                    <div
                      className="rounded-xl px-3 py-2 inline-flex flex-col items-center gap-0.5 max-w-full"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.78)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                        6 位屏幕核对码（请与新设备屏幕显示核对一致）
                      </span>
                      <span
                        className="selectable-text font-mono text-[20px] font-bold tracking-[0.18em]"
                        style={{ color: "var(--accent)" }}
                      >
                        {formatConfirmCodeSpaced(migrationQr.confirm_code)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          void copyTextSafe(migrationQr.uri).then((ok) => {
                            if (ok) {
                              scheduleTempFlag(setCopiedMigrationUri, 1800);
                              onToast?.("已复制迁移码，可在无摄像头电脑粘贴使用");
                            }
                          });
                        }}
                        className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        style={{
                          background: "var(--accent)",
                          color: "var(--accent-text)",
                        }}
                      >
                        {copiedMigrationUri ? (
                          <Check className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{copiedMigrationUri ? "已复制迁移码" : "复制迁移码（无摄像头适用）"}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setMigrationQr(null)}
                        className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.72)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        收起
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Sub-block D2: Backup 56-Char Emergency Recovery Code */}
          <div
            className="rounded-2xl p-3.5 space-y-2.5 min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.48)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div className="flex items-start justify-between gap-2 flex-wrap min-w-0">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
                  <span>备份 56 位应急恢复码</span>
                </div>
                <p className="m-0 text-[11px] mt-0.5 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                  当所有旧设备都丢失时，唯一能找回好友身份的离线凭证。强烈建议抄写并妥善保存。
                </p>
              </div>
              {!recoveryPayload && (
                <button
                  type="button"
                  disabled={!isInitialized || loadingRecovery}
                  onClick={() => {
                    setShowRecoveryWarn((v) => !v);
                    setRecoveryError(null);
                  }}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 shrink-0"
                  style={{
                    background: "rgba(229, 153, 24, 0.16)",
                    color: "var(--warn)",
                    border: "1px solid rgba(229, 153, 24, 0.34)",
                  }}
                >
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                  <span>{showRecoveryWarn ? "先收起提醒" : "查看并备份"}</span>
                </button>
              )}
            </div>

            {showRecoveryWarn && !recoveryPayload && (
              <div
                className="rounded-2xl p-3 space-y-2.5 text-[11.5px]"
                style={{
                  background: "rgba(229, 153, 24, 0.11)",
                  border: "1px solid rgba(229, 153, 24, 0.30)",
                }}
              >
                <div className="flex items-start gap-2 leading-relaxed" style={{ color: "var(--text-primary)" }}>
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--warn)" }} />
                  <span className="min-w-0 break-words">
                    应急恢复码等同于你的好友身份总钥匙，拿到它的人可以接管你的好友身份。请确认周围无人窥屏，切勿转发给他人或截图同步到公开云相册。
                  </span>
                </div>

                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={recoveryAckChecked}
                    onChange={(e) => setRecoveryAckChecked(e.target.checked)}
                    className="w-4 h-4 accent-[var(--accent)] shrink-0"
                  />
                  <span style={{ color: "var(--text-secondary)" }}>我已确认周围环境安全，将离线妥善保管</span>
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!recoveryAckChecked || loadingRecovery}
                    onClick={() => void handleExportRecoveryCode()}
                    className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                    style={{
                      background: "var(--warn)",
                      color: "#1b1408",
                    }}
                  >
                    {loadingRecovery && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                    <span>确认显示 56 位恢复码</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowRecoveryWarn(false);
                      setRecoveryAckChecked(false);
                    }}
                    className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                    style={{
                      background: "rgba(var(--surface-muted-rgb), 0.78)",
                      color: "var(--text-primary)",
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {recoveryError && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(229, 72, 77, 0.12)",
                  color: "var(--danger)",
                }}
              >
                {recoveryError}
              </div>
            )}

            {recoveryPayload && (
              <div
                className="rounded-2xl p-3 space-y-3 min-w-0"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.62)",
                  border: "1px solid rgba(229, 153, 24, 0.34)",
                }}
              >
                <div className="grid grid-cols-2 min-[400px]:grid-cols-3 sm:grid-cols-4 gap-1.5 min-w-0">
                  {recoveryGroups.map((group, idx) => (
                    <div
                      key={`${idx}-${group}`}
                      className="rounded-xl px-2 py-1.5 flex items-center justify-between gap-1 min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.84)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span
                        className="text-[10px] font-mono tabular-nums shrink-0"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {String(idx + 1).padStart(2, "0")}
                      </span>
                      <span
                        className="selectable-text font-mono text-[12.5px] font-bold tracking-wider truncate"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {group}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const fullText = recoveryPayload.recovery_code || recoveryGroups.join("-");
                      void copyTextSafe(fullText).then((ok) => {
                        if (ok) {
                          scheduleTempFlag(setCopiedRecovery, 1800);
                          onToast?.("已复制 56 位应急恢复码，请存入密码保险箱后清空剪贴板");
                        }
                      });
                    }}
                    className="spring-btn flex-1 min-w-[128px] py-2 px-3 rounded-full text-[11.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    style={{
                      background: "var(--accent)",
                      color: "var(--accent-text)",
                    }}
                  >
                    {copiedRecovery ? (
                      <Check className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <Copy className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{copiedRecovery ? "已复制恢复码" : "一键复制"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRecoveryPayload(null)}
                    className="spring-btn py-2 px-3.5 rounded-full text-[11.5px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.78)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <EyeOff className="w-3.5 h-3.5 shrink-0" />
                    <span>立即隐藏</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Sub-block D3: Restore Existing Account via Recovery Code or Migration URI */}
          <div
            className="rounded-2xl p-3.5 space-y-2.5 min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.48)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-[13px] font-semibold flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                <span>用恢复码 / 迁移码恢复旧账号</span>
              </div>
              <button
                type="button"
                onClick={() => void handlePasteRestore()}
                className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer shrink-0"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent)",
                }}
              >
                <ClipboardPaste className="w-3 h-3 shrink-0" />
                <span>粘贴</span>
              </button>
            </div>

            <textarea
              rows={2}
              value={restoreInput}
              onChange={(e) => {
                setRestoreInput(e.target.value);
                if (restoreError) setRestoreError(null);
                if (restoreSuccess) setRestoreSuccess(null);
              }}
              placeholder="粘贴 56 位应急恢复码，或老设备生成的迁移码…"
              className="selectable-text w-full rounded-xl px-3 py-2 text-[12px] font-mono leading-relaxed resize-none outline-none break-all"
              style={{
                background: "rgba(var(--surface-rgb), 0.8)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            />

            {/* Real-time Validation Feedback */}
            {restoreAnalysis.mode === "migration" && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] space-y-1 break-words"
                style={{
                  background:
                    restoreAnalysis.preview.valid && !restoreAnalysis.preview.expired
                      ? "rgba(18, 184, 134, 0.12)"
                      : "rgba(229, 72, 77, 0.12)",
                  color:
                    restoreAnalysis.preview.valid && !restoreAnalysis.preview.expired
                      ? "var(--ok)"
                      : "var(--danger)",
                }}
              >
                {restoreAnalysis.preview.valid ? (
                  restoreAnalysis.preview.expired ? (
                    <span>该设备迁移码已过期，请在老设备重新生成后再粘贴。</span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="inline-flex items-center gap-1 font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        迁移码有效
                      </span>
                      {restoreAnalysis.preview.confirm_code && (
                        <span>
                          6 位核对码：
                          <strong className="font-mono">
                            {formatConfirmCodeSpaced(restoreAnalysis.preview.confirm_code)}
                          </strong>
                        </span>
                      )}
                    </div>
                  )
                ) : (
                  <span>{restoreAnalysis.preview.error || "设备迁移码格式无效"}</span>
                )}
              </div>
            )}

            {restoreAnalysis.mode === "recovery" && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] flex items-center gap-1.5 break-words"
                style={{
                  background: restoreAnalysis.validation.valid
                    ? "rgba(18, 184, 134, 0.12)"
                    : "rgba(229, 72, 77, 0.12)",
                  color: restoreAnalysis.validation.valid ? "var(--ok)" : "var(--danger)",
                }}
              >
                {restoreAnalysis.validation.valid ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>56 位应急恢复码校验通过，可立即恢复旧账号身份</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{restoreAnalysis.validation.error || "恢复码格式无效"}</span>
                  </>
                )}
              </div>
            )}

            {restoreAnalysis.mode !== "empty" && (
              <input
                type="text"
                maxLength={32}
                value={restoreExtraLabel}
                onChange={(e) => setRestoreExtraLabel(e.target.value)}
                placeholder={
                  restoreAnalysis.mode === "migration"
                    ? "为本设备取个名字（选填，例如：新手机、家用电脑）"
                    : "恢复后展示给好友的昵称（选填）"
                }
                className="selectable-text w-full px-3 py-2 rounded-xl text-[12.5px] outline-none"
                style={{
                  background: "rgba(var(--surface-rgb), 0.78)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              />
            )}

            {isInitialized && restoreAnalysis.mode !== "empty" && (
              <div className="text-[11px] leading-relaxed" style={{ color: "var(--warn)" }}>
                提示：提交后将用导入的旧账号替换本机当前的好友身份。
              </div>
            )}

            {restoreError && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(229, 72, 77, 0.12)",
                  color: "var(--danger)",
                }}
              >
                {restoreError}
              </div>
            )}

            {restoreSuccess && (
              <div
                className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                style={{
                  background: "rgba(18, 184, 134, 0.12)",
                  color: "var(--ok)",
                }}
              >
                {restoreSuccess}
              </div>
            )}

            <button
              type="button"
              disabled={!canSubmitRestore}
              onClick={() => void handleSubmitRestore()}
              className="spring-btn w-full py-2.5 px-4 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              {restoring && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
              <span>
                {restoring
                  ? "正在恢复旧账号…"
                  : restoreAnalysis.mode === "migration"
                    ? "确认并迁入老设备账号"
                    : "确认并恢复旧账号"}
              </span>
            </button>
          </div>
        </div>
      </CollapsibleSubCard>

      {/* Card E: Cloud Friend Staging Storage Quota */}
      {quotaMetrics && (
        <CollapsibleSubCard
          icon={<Cloud className="w-4 h-4" />}
          title="云端好友暂存空间"
          summary={`已用 ${formatBytes(quotaMetrics.used)} / ${formatBytes(quotaMetrics.total)}（${quotaMetrics.pctText}）`}
          expanded={expandedCards.quota}
          onToggle={() => toggleCard("quota")}
        >
          <div className="space-y-3 pt-1.5 min-w-0">
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2 text-[12px] flex-wrap tabular-nums">
                <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                  云端加密暂存占用
                </span>
                <span style={{ color: "var(--text-secondary)" }}>
                  <strong style={{ color: "var(--text-primary)" }}>{formatBytes(quotaMetrics.used)}</strong> /{" "}
                  {formatBytes(quotaMetrics.total)}（{quotaMetrics.pctText}）
                </span>
              </div>

              <div
                className="h-2.5 rounded-full overflow-hidden"
                style={{ background: "rgba(var(--surface-muted-rgb), 0.9)" }}
              >
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${quotaMetrics.pctBar}%`,
                    background: quotaMetrics.toneColor,
                  }}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
              <div
                className="rounded-2xl px-3 py-2.5 space-y-0.5 min-w-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.48)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  单文件发送上限
                </div>
                <div className="text-[13.5px] font-bold" style={{ color: "var(--text-primary)" }}>
                  {quotaMetrics.maxFileLabel}
                </div>
              </div>
              <div
                className="rounded-2xl px-3 py-2.5 space-y-0.5 min-w-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.48)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  离线云端密文暂存
                </div>
                <div className="text-[13.5px] font-bold" style={{ color: "var(--text-primary)" }}>
                  最长 {quotaMetrics.retentionDays} 天自动清理
                </div>
              </div>
            </div>

            <div
              className="rounded-2xl px-3 py-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
              style={{
                background: "rgba(18, 184, 134, 0.10)",
                border: "1px solid rgba(18, 184, 134, 0.24)",
                color: "var(--text-secondary)",
              }}
            >
              <HardDrive className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
              <span className="min-w-0 break-words">
                好友离线时，端到端加密消息与文件会在云端密文暂存最多 {quotaMetrics.retentionDays} 天，好友上线收妥后即自动释放云端空间；你本机的聊天记录与已保存文件永久留存。
              </span>
            </div>
          </div>
        </CollapsibleSubCard>
      )}

      {cropAvatarFile && (
        <AvatarCropModal
          file={cropAvatarFile}
          title="裁剪好友展示头像"
          maxBytes={22 * 1024}
          onCancel={() => setCropAvatarFile(null)}
          onConfirm={({ dataUrl }) => {
            setCropAvatarFile(null);
            void commitAvatarDataUrl(dataUrl);
          }}
        />
      )}
    </section>
  );
}
