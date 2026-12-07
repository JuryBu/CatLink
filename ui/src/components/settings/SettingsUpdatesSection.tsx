import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Globe,
  Lock,
  Monitor,
  RefreshCw,
  Shield,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import { detectPlatform, openExternalUrl, type AppRuntimeInfo } from "../../api/platform";
import type { UiPersonalization } from "../../api/types";
import { formatBytes } from "../../utils/themeSchedule";
import {
  GITHUB_RELEASES_PAGE_URL,
  formatTransferSpeed,
  isValidMirrorPrefix,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from "../../utils/updater";
import { MarkdownMessage } from "../MarkdownMessage";

function formatSyncTimestamp(tsMs: number | null | undefined): string {
  if (!tsMs || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatReleaseDate(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function getRuntimePlatformBadge(info: AppRuntimeInfo): { label: string; detail: string } {
  if (info.platform === "tauri") {
    const osName =
      info.os === "macos"
        ? "macOS 桌面版"
        : info.os === "linux"
          ? "Linux 桌面版"
          : "Windows 桌面版";
    const archPart = info.arch ? ` · ${info.arch}` : "";
    return { label: osName, detail: `Tauri 桌面客户端${archPart}` };
  }
  if (info.platform === "android") {
    const extras: string[] = [];
    if (info.sdk) extras.push(`API ${info.sdk}`);
    if (info.model) extras.push(info.model);
    return {
      label: "Android 通用版",
      detail: extras.length > 0 ? extras.join(" · ") : "安卓原生客户端",
    };
  }
  return { label: "网页预览端", detail: "浏览器运行环境" };
}

export interface SettingsUpdatesSectionProps {
  appRuntimeInfo: AppRuntimeInfo;
  updateCheckResult: UpdateCheckResult | null;
  checkingUpdate: boolean;
  updateProgress: UpdateProgressEvent | null;
  savedMirrorPrefix: string;
  onUpdatePersonalization: (
    patch: Partial<UiPersonalization>,
    opts?: { skipCloudSync?: boolean }
  ) => void;
  onCheckForUpdates: (mirrorPrefixOverride?: string) => Promise<void>;
  onStartSelfUpdate: (mirrorPrefixOverride?: string) => Promise<void>;
  onResumeAndroidInstall: () => void;
  onDismissUpdateProgress: () => void;
  onNotifyTip: (msg: string) => void;
}

export function SettingsUpdatesSection({
  appRuntimeInfo,
  updateCheckResult,
  checkingUpdate,
  updateProgress,
  savedMirrorPrefix,
  onUpdatePersonalization,
  onCheckForUpdates,
  onStartSelfUpdate,
  onResumeAndroidInstall,
  onDismissUpdateProgress,
  onNotifyTip,
}: SettingsUpdatesSectionProps) {
  const [mirrorDraft, setMirrorDraft] = useState(savedMirrorPrefix);
  const [mirrorExpanded, setMirrorExpanded] = useState(() => Boolean(savedMirrorPrefix.trim()));

  useEffect(() => {
    setMirrorDraft(savedMirrorPrefix);
  }, [savedMirrorPrefix]);

  const isUpdateBusy =
    updateProgress !== null &&
    (updateProgress.phase === "downloading" ||
      updateProgress.phase === "verifying" ||
      updateProgress.phase === "installing" ||
      updateProgress.phase === "reloading");
  const isWebOtaAvailable = updateCheckResult?.updateKind === "web_ota";
  const runtimePlatformBadge = getRuntimePlatformBadge(appRuntimeInfo);
  const mirrorDraftTrimmed = mirrorDraft.trim();
  const mirrorDraftValid = isValidMirrorPrefix(mirrorDraftTrimmed);
  const mirrorDirty = mirrorDraftTrimmed !== savedMirrorPrefix.trim();
  const formattedDownloadSpeed =
    updateProgress?.phase === "downloading"
      ? formatTransferSpeed(updateProgress.speed_bytes_per_sec)
      : "";
  const activeChannelLabel =
    updateProgress?.phase === "downloading" ? updateProgress.channel_label?.trim() || "" : "";
  const isSlowDownloadSpeed =
    typeof updateProgress?.speed_bytes_per_sec === "number" &&
    updateProgress.speed_bytes_per_sec > 0 &&
    updateProgress.speed_bytes_per_sec < 180 * 1024;
  const isFastDownloadSpeed =
    typeof updateProgress?.speed_bytes_per_sec === "number" &&
    updateProgress.speed_bytes_per_sec >= 512 * 1024;
  const channelSpeedBadgeText =
    activeChannelLabel && formattedDownloadSpeed
      ? `${activeChannelLabel} · ${formattedDownloadSpeed}`
      : activeChannelLabel || formattedDownloadSpeed;

  const handleSaveMirrorPrefix = () => {
    if (!mirrorDraftValid) {
      onNotifyTip("下载加速镜像前缀必须是合法的公网 https:// 地址（或留空使用自动优选）");
      return;
    }
    onUpdatePersonalization({ update_mirror_prefix: mirrorDraftTrimmed }, { skipCloudSync: true });
    onNotifyTip(
      mirrorDraftTrimmed
        ? "下载加速镜像前缀已保存，立即生效"
        : "已恢复自动优选加速通道（含官方直连兜底）"
    );
  };

  const handleClearMirrorPrefix = () => {
    setMirrorDraft("");
    onUpdatePersonalization({ update_mirror_prefix: "" }, { skipCloudSync: true });
    onNotifyTip("已清空自定义镜像，恢复自动优选加速通道");
  };

  return (
    <>
      {/* Brand Identity + Current Version + Permanent Protection Badges */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-w-0">
          <div className="flex items-center gap-3.5 min-w-0">
            <div
              className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl flex items-center justify-center shrink-0 shadow-sm"
              style={{
                background: "rgba(24, 34, 54, 0.88)",
                border: "1.5px solid var(--accent)",
              }}
            >
              <svg viewBox="0 0 36 36" className="w-8 h-8 sm:w-9 sm:h-9 shrink-0" aria-hidden="true">
                <path
                  d="M7 13L9.5 5.5L15 10.2C16.8 9.6 19.2 9.6 21 10.2L26.5 5.5L29 13C30.8 15.2 32 18 32 21C32 27.6 25.8 32 18 32C10.2 32 4 27.6 4 21C4 18 5.2 15.2 7 13Z"
                  fill="rgba(24, 34, 54, 0.92)"
                  stroke="var(--accent)"
                  strokeWidth="1.6"
                />
                <circle cx="14.2" cy="21" r="3.6" fill="none" stroke="#f8be6e" strokeWidth="2.3" />
                <circle cx="21.8" cy="21" r="3.6" fill="none" stroke="#66d6ff" strokeWidth="2.3" />
              </svg>
            </div>

            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[15px] sm:text-[16px] font-bold tracking-tight">猫猫连线 CatLink</h2>
                <span
                  className="px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold tabular-nums shrink-0"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  v{appRuntimeInfo.version}
                </span>
                {appRuntimeInfo.webOtaVersion && (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                    style={{ background: "rgba(16, 185, 129, 0.14)", color: "var(--ok)" }}
                  >
                    <Zap className="w-3 h-3 shrink-0" />
                    <span>流量包热更生效中</span>
                  </span>
                )}
              </div>
              <div
                className="text-[11.5px] flex items-center gap-1.5 flex-wrap"
                style={{ color: "var(--text-secondary)" }}
              >
                {appRuntimeInfo.platform === "android" ? (
                  <Smartphone className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                ) : (
                  <Monitor className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                )}
                <span className="font-medium" style={{ color: "var(--text-primary)" }}>
                  {runtimePlatformBadge.label}
                </span>
                <span className="opacity-70">· {runtimePlatformBadge.detail}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={checkingUpdate || isUpdateBusy}
            onClick={() =>
              void onCheckForUpdates(mirrorDraftValid ? mirrorDraftTrimmed : savedMirrorPrefix)
            }
            className="spring-btn self-start sm:self-center max-w-full px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${checkingUpdate ? "animate-spin" : ""}`} />
            <span>{checkingUpdate ? "正在检查更新…" : "立即检查更新"}</span>
          </button>
        </div>

        {/* Permanent Overwrite Update Safety Protection Badges */}
        <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-subtle)]">
          <span
            className="inline-flex items-center gap-1.5 max-w-full px-3 py-1 rounded-full text-[11px] font-semibold"
            style={{
              background: "rgba(16, 185, 129, 0.13)",
              color: "var(--ok)",
              border: "1px solid rgba(16, 185, 129, 0.24)",
            }}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="break-words">永久覆盖更新保护 · SHA-256 强制验签</span>
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium"
            style={{
              background: "rgba(var(--surface-rgb), 0.5)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <Sparkles className="w-3 h-3 shrink-0" style={{ color: "var(--accent)" }} />
            <span>自动清理旧安装包</span>
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium"
            style={{
              background: "rgba(var(--surface-rgb), 0.5)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <Lock className="w-3 h-3 shrink-0" style={{ color: "var(--accent)" }} />
            <span>升级保留网关配对与全部偏好</span>
          </span>
        </div>
      </section>

      {/* Live Native Download / Verify / Permission / Install Progress Card */}
      {updateProgress && (
        <section
          className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3"
          style={{
            border:
              updateProgress.phase === "error"
                ? "1.5px solid rgba(229, 72, 77, 0.45)"
                : updateProgress.phase === "need_install_permission"
                  ? "1.5px solid rgba(229, 153, 24, 0.48)"
                  : updateProgress.phase === "installing"
                    ? "1.5px solid rgba(18, 184, 134, 0.48)"
                    : "1.5px solid var(--accent)",
          }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-[13.5px] font-semibold flex items-center gap-1.5 min-w-0">
              {updateProgress.phase === "error" ? (
                <AlertCircle className="w-4 h-4 shrink-0" style={{ color: "var(--danger)" }} />
              ) : updateProgress.phase === "verifying" ? (
                <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: "#8b5cf6" }} />
              ) : updateProgress.phase === "need_install_permission" ? (
                <Shield className="w-4 h-4 shrink-0" style={{ color: "var(--warn)" }} />
              ) : updateProgress.phase === "installing" || updateProgress.phase === "reloading" ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} />
              ) : (
                <Download className="w-4 h-4 shrink-0 animate-bounce" style={{ color: "var(--accent)" }} />
              )}
              <span className="truncate">
                {updateProgress.phase === "downloading"
                  ? isWebOtaAvailable
                    ? "正在下载轻量流量包"
                    : "正在应用内下载更新包"
                  : updateProgress.phase === "verifying"
                    ? "正在核验 SHA-256 指纹"
                    : updateProgress.phase === "need_install_permission"
                      ? "需要授予安装未知应用权限"
                      : updateProgress.phase === "reloading"
                        ? "验签通过，正在 1 秒原地热刷新"
                        : updateProgress.phase === "installing"
                          ? appRuntimeInfo.platform === "tauri"
                            ? "验签通过，正在自动替换并重启"
                            : "验签通过，正在拉起覆盖安装"
                          : "自动更新未完成"}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0 tabular-nums text-[11.5px] font-semibold">
              {updateProgress.phase === "downloading" && (
                <span style={{ color: "var(--accent-strong)" }}>{Math.round(updateProgress.percent)}%</span>
              )}
              {(updateProgress.phase === "downloading" || updateProgress.phase === "verifying") &&
                updateProgress.total_bytes > 0 && (
                  <span style={{ color: "var(--text-secondary)" }}>
                    {formatBytes(updateProgress.downloaded_bytes)} / {formatBytes(updateProgress.total_bytes)}
                  </span>
                )}
            </div>
          </div>

          {updateProgress.phase === "downloading" && channelSpeedBadgeText && (
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-full text-[11px] font-semibold tabular-nums"
                style={{
                  background: isFastDownloadSpeed
                    ? "rgba(16, 185, 129, 0.14)"
                    : isSlowDownloadSpeed
                      ? "rgba(229, 153, 24, 0.15)"
                      : "var(--accent-soft)",
                  color: isFastDownloadSpeed
                    ? "var(--ok)"
                    : isSlowDownloadSpeed
                      ? "var(--warn)"
                      : "var(--accent-strong)",
                  border: isFastDownloadSpeed
                    ? "1px solid rgba(16, 185, 129, 0.28)"
                    : isSlowDownloadSpeed
                      ? "1px solid rgba(229, 153, 24, 0.30)"
                      : "1px solid transparent",
                }}
              >
                <Zap className="w-3 h-3 shrink-0" />
                <span className="truncate">{channelSpeedBadgeText}</span>
              </span>
              {updateProgress.channel_index &&
                updateProgress.channel_total &&
                updateProgress.channel_total > 1 && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.52)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    通道 {updateProgress.channel_index}/{updateProgress.channel_total}
                  </span>
                )}
            </div>
          )}

          {updateProgress.phase !== "error" && (
            <div className="h-2.5 rounded-full bg-black/10 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  updateProgress.phase === "verifying" || updateProgress.phase === "installing"
                    ? "animate-pulse"
                    : ""
                }`}
                style={{
                  width: `${
                    updateProgress.phase === "downloading"
                      ? Math.min(100, Math.max(4, updateProgress.percent))
                      : 100
                  }%`,
                  background:
                    updateProgress.phase === "verifying"
                      ? "linear-gradient(90deg, #6366f1 0%, #38bdf8 100%)"
                      : updateProgress.phase === "need_install_permission"
                        ? "linear-gradient(90deg, #f59e0b 0%, #fbbf24 100%)"
                        : updateProgress.phase === "installing"
                          ? "linear-gradient(90deg, #10b981 0%, #34d399 100%)"
                          : "linear-gradient(90deg, var(--accent) 0%, #38bdf8 100%)",
                }}
              />
            </div>
          )}

          <p className="text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
            {updateProgress.message ||
              (updateProgress.phase === "downloading"
                ? "正在下载最新版本安装包，请保持网络连接…"
                : updateProgress.phase === "verifying"
                  ? "下载完成，正在逐字节比对 SHA-256 安全摘要…"
                  : updateProgress.phase === "need_install_permission"
                    ? "请在系统弹出的权限页面允许「猫猫连线」安装未知来源应用，开启后返回点击下方按钮即可继续安装。"
                    : updateProgress.phase === "installing"
                      ? "正在执行安全覆盖安装，完成后将自动保留原有配对与偏好。"
                      : "下载或校验过程中遇到异常，请检查网络或镜像前缀后重试。")}
          </p>

          {updateProgress.phase === "need_install_permission" && (
            <div className="flex items-center gap-2 flex-wrap pt-1">
              <button
                type="button"
                onClick={onResumeAndroidInstall}
                className="spring-btn max-w-full px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>已开启权限，继续安装</span>
              </button>
            </div>
          )}

          {updateProgress.phase === "error" && (
            <div className="flex items-center gap-2 flex-wrap pt-1">
              {updateCheckResult?.status === "available" &&
                updateCheckResult.asset &&
                updateCheckResult.sha256VerifiedAvailable && (
                  <button
                    type="button"
                    onClick={() =>
                      void onStartSelfUpdate(mirrorDraftValid ? mirrorDraftTrimmed : savedMirrorPrefix)
                    }
                    className="spring-btn px-4 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span>重试下载更新</span>
                  </button>
                )}
              <button
                type="button"
                onClick={onDismissUpdateProgress}
                className="glass-chrome spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
              >
                收起提示
              </button>
            </div>
          )}
        </section>
      )}

      {/* Release Check Result Card */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
            <Sparkles className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <span>版本检查结果</span>
          </div>
          {updateCheckResult?.checkedAtMs && (
            <span className="text-[11px] opacity-65 tabular-nums">
              最近检查：{formatSyncTimestamp(updateCheckResult.checkedAtMs)}
            </span>
          )}
        </div>

        {!updateCheckResult && checkingUpdate && (
          <div
            className="p-4 rounded-2xl flex items-center gap-3 text-[12px]"
            style={{
              background: "rgba(var(--surface-rgb), 0.42)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <RefreshCw className="w-4 h-4 animate-spin shrink-0" style={{ color: "var(--accent)" }} />
            <span>正在连接 GitHub 查询最新版本与 SHA-256 校验清单…</span>
          </div>
        )}

        {!updateCheckResult && !checkingUpdate && (
          <div
            className="p-4 rounded-2xl text-[12px] leading-relaxed"
            style={{
              background: "rgba(var(--surface-rgb), 0.42)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            尚未执行版本检查。点击上方「立即检查更新」即可检测 GitHub 最新正式版本并自动准备安全验签。
          </div>
        )}

        {updateCheckResult?.status === "up_to_date" && (
          <div
            className="p-4 rounded-2xl space-y-2.5"
            style={{
              background: "rgba(18, 184, 134, 0.10)",
              border: "1px solid rgba(18, 184, 134, 0.28)",
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-semibold"
                style={{ background: "rgba(18, 184, 134, 0.18)", color: "var(--ok)" }}
              >
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>已是最新版本</span>
              </span>
              <a
                href={updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  if (detectPlatform() === "tauri") {
                    e.preventDefault();
                    void openExternalUrl(updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL);
                  }
                }}
                className="inline-flex items-center gap-1 text-[11.5px] font-medium hover:underline"
                style={{ color: "var(--accent-strong)" }}
              >
                <span>查看 GitHub 发布页</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            </div>
            <p className="text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              {updateCheckResult.message}
            </p>
          </div>
        )}

        {updateCheckResult?.status === "error" && (
          <div
            className="p-4 rounded-2xl space-y-2.5"
            style={{
              background: "rgba(229, 153, 24, 0.10)",
              border: "1px solid rgba(229, 153, 24, 0.30)",
            }}
          >
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: "var(--warn)" }}>
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>暂未获取到最新版本号</span>
            </div>
            <p className="text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              {updateCheckResult.message}
            </p>
          </div>
        )}

        {updateCheckResult?.status === "available" && (
          <div
            className="p-4 rounded-2xl space-y-3.5"
            style={{
              background:
                "linear-gradient(135deg, rgba(47, 155, 244, 0.10) 0%, rgba(56, 189, 248, 0.06) 100%)",
              border: "1px solid rgba(56, 189, 248, 0.36)",
            }}
          >
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{
                      background: "#38bdf8",
                      boxShadow: "0 0 8px rgba(56, 189, 248, 0.75)",
                    }}
                  />
                  <span className="text-[14px] font-bold">发现新版本 v{updateCheckResult.latestVersion}</span>
                  {isWebOtaAvailable && (
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold"
                      style={{ background: "rgba(16, 185, 129, 0.16)", color: "var(--ok)" }}
                    >
                      <Zap className="w-3 h-3 shrink-0" />
                      <span>流量包热更 · 免弹安装器</span>
                    </span>
                  )}
                  {updateCheckResult.asset && updateCheckResult.asset.sizeBytes > 0 && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.65)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {formatBytes(updateCheckResult.asset.sizeBytes)}
                    </span>
                  )}
                </div>
                <div className="text-[11.5px] flex items-center gap-2 flex-wrap" style={{ color: "var(--text-secondary)" }}>
                  {updateCheckResult.publishedAt && (
                    <span>发布时间：{formatReleaseDate(updateCheckResult.publishedAt)}</span>
                  )}
                  {updateCheckResult.asset?.name && (
                    <span className="font-mono text-[11px] break-all">· {updateCheckResult.asset.name}</span>
                  )}
                </div>
              </div>

              <a
                href={updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  if (detectPlatform() === "tauri") {
                    e.preventDefault();
                    void openExternalUrl(updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL);
                  }
                }}
                className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0"
                style={{ color: "var(--accent-strong)" }}
              >
                <span>Release 详情</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            </div>

            <div
              className="px-3.5 pt-4 pb-3.5 rounded-xl max-h-60 overflow-y-auto text-[12.5px] leading-relaxed selectable-text"
              style={{
                background: "rgba(var(--surface-rgb), 0.56)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <MarkdownMessage
                content={updateCheckResult.releaseNotes || "本次更新包含体验打磨与稳定性改进。"}
                compact
              />
            </div>

            {updateCheckResult.asset?.sha256 && (
              <div
                className="text-[11px] font-mono flex items-center gap-1.5 min-w-0"
                style={{ color: "var(--text-secondary)" }}
                title={`SHA-256: ${updateCheckResult.asset.sha256}`}
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                <span className="truncate">
                  SHA-256: {updateCheckResult.asset.sha256.slice(0, 16)}…
                  {updateCheckResult.asset.sha256.slice(-12)}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
              <span className="text-[11.5px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                {updateCheckResult.message}
              </span>

              {appRuntimeInfo.platform !== "web" &&
              updateCheckResult.asset &&
              updateCheckResult.sha256VerifiedAvailable ? (
                <button
                  type="button"
                  disabled={isUpdateBusy}
                  onClick={() =>
                    void onStartSelfUpdate(mirrorDraftValid ? mirrorDraftTrimmed : savedMirrorPrefix)
                  }
                  className="spring-btn max-w-full px-5 py-2 rounded-full text-[12.5px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                  style={{
                    background: isWebOtaAvailable
                      ? "linear-gradient(135deg, #0ea5e9 0%, #10b981 100%)"
                      : "var(--accent)",
                    color: "#ffffff",
                  }}
                >
                  {isWebOtaAvailable ? (
                    <Zap className="w-4 h-4 shrink-0" />
                  ) : (
                    <Download className="w-4 h-4 shrink-0" />
                  )}
                  <span>
                    {isUpdateBusy
                      ? "正在更新中…"
                      : isWebOtaAvailable
                        ? "一键秒更流量包"
                        : "应用内一键更新"}
                  </span>
                </button>
              ) : (
                <a
                  href={updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    if (detectPlatform() === "tauri") {
                      e.preventDefault();
                      void openExternalUrl(updateCheckResult.releaseUrl || GITHUB_RELEASES_PAGE_URL);
                    }
                  }}
                  className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <span>前往 GitHub 下载</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                </a>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Optional Download Acceleration Mirror Prefix (Collapsible) */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3">
        <button
          type="button"
          onClick={() => setMirrorExpanded((v) => !v)}
          className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <div className="min-w-0 flex items-center gap-2 flex-wrap">
            <Globe className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <span className="text-[13px] font-semibold">下载加速镜像前缀（可选）</span>
            <span
              className="px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0"
              style={{
                background: savedMirrorPrefix ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.5)",
                color: savedMirrorPrefix ? "var(--accent-strong)" : "var(--text-secondary)",
              }}
            >
              {savedMirrorPrefix ? "已启用自定义镜像" : "自动优选加速 + 官方兜底"}
            </span>
          </div>
          <span className="opacity-70 shrink-0">
            {mirrorExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </span>
        </button>

        {mirrorExpanded && (
          <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
            <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              默认留空会自动并发测速优选内置多路 HTTPS 加速通道，遇低速自动熔断切源，并以 GitHub 官方直连保底兜底；如需指定个人镜像，可填入合法的{" "}
              <code className="font-mono">https://</code> 前缀（如{" "}
              <code className="font-mono">https://cdn.gh-proxy.org/</code>
              ），仅保存在本机。无论走哪条通道，安装前都会强制核验 SHA-256 指纹。
            </p>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                value={mirrorDraft}
                onChange={(e) => setMirrorDraft(e.target.value)}
                placeholder="留空自动测速优选，或填入 https://cdn.gh-proxy.org/"
                className="flex-1 min-w-0 w-full px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12px] font-mono"
                style={{
                  color: "var(--text-primary)",
                  border: mirrorDraftValid ? "1px solid transparent" : "1px solid var(--danger)",
                }}
              />
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <button
                  type="button"
                  disabled={!mirrorDraftValid || !mirrorDirty}
                  onClick={handleSaveMirrorPrefix}
                  className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  保存生效
                </button>
                {(savedMirrorPrefix || mirrorDraftTrimmed) && (
                  <button
                    type="button"
                    onClick={handleClearMirrorPrefix}
                    className="glass-chrome spring-btn px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer"
                  >
                    恢复自动优选
                  </button>
                )}
              </div>
            </div>

            {!mirrorDraftValid && (
              <div className="text-[11px]" style={{ color: "var(--danger)" }}>
                请输入合法的公网 https:// 镜像前缀（例如 https://cdn.gh-proxy.org/），不能使用 http://、内网地址或包含空格。
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
