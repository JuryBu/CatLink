import {
  AlertCircle,
  CheckCircle2,
  Download,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef } from "react";
import {
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
  type AppRuntimeInfo,
} from "../api/platform";
import { formatBytes } from "../utils/themeSchedule";
import {
  formatTransferSpeed,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from "../utils/updater";
import { MarkdownMessage } from "./MarkdownMessage";

export interface UpdateModalProps {
  open: boolean;
  appRuntimeInfo: AppRuntimeInfo;
  updateCheckResult: UpdateCheckResult | null;
  updateProgress: UpdateProgressEvent | null;
  onStartSelfUpdate: () => Promise<void>;
  onResumeAndroidInstall: () => void;
  onRemindLater: () => void;
  onSkipVersion: (version: string) => void;
  onDismissError: () => void;
}

export function UpdateModal({
  open,
  appRuntimeInfo,
  updateCheckResult,
  updateProgress,
  onStartSelfUpdate,
  onResumeAndroidInstall,
  onRemindLater,
  onSkipVersion,
  onDismissError,
}: UpdateModalProps) {
  const isVisible = Boolean(open && updateCheckResult && updateCheckResult.status === "available");
  const isBusy =
    updateProgress !== null &&
    (updateProgress.phase === "downloading" ||
      updateProgress.phase === "verifying" ||
      updateProgress.phase === "installing" ||
      updateProgress.phase === "reloading");
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const onRemindLaterRef = useRef(onRemindLater);
  onRemindLaterRef.current = onRemindLater;

  useEffect(() => {
    if (!isVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(80)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!isBusyRef.current) {
        onRemindLaterRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      if (!isBusyRef.current) {
        onRemindLaterRef.current();
      }
      return true;
    }, 80);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [isVisible]);

  if (!isVisible || !updateCheckResult) {
    return null;
  }

  const asset = updateCheckResult.asset;
  const canOneClick =
    appRuntimeInfo.platform !== "web" &&
    Boolean(asset) &&
    Boolean(updateCheckResult.sha256VerifiedAvailable);
  const isWebOta = updateCheckResult.updateKind === "web_ota";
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
  const hasChannelIndexBadge =
    updateProgress?.phase === "downloading" &&
    Boolean(updateProgress.channel_index) &&
    Boolean(updateProgress.channel_total) &&
    (updateProgress.channel_total ?? 0) > 1;

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center p-4"
      style={{ background: "rgba(9, 13, 24, 0.56)", backdropFilter: "blur(8px)" }}
      role="dialog"
      aria-modal="true"
      aria-label={`发现新版本 v${updateCheckResult.latestVersion}`}
      onClick={() => {
        if (!isBusy) onRemindLater();
      }}
    >
      <div
        className="anim-pop glass-panel w-full max-w-[460px] rounded-[28px] p-5 sm:p-6 space-y-4 shadow-2xl max-h-[86vh] flex flex-col"
        style={{
          border: "1px solid rgba(56, 189, 248, 0.34)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-sm"
              style={{
                background: isWebOta
                  ? "linear-gradient(135deg, #0ea5e9 0%, #10b981 100%)"
                  : "linear-gradient(135deg, #2563eb 0%, #38bdf8 100%)",
                color: "#ffffff",
              }}
            >
              {isWebOta ? <Zap className="w-5 h-5" /> : <Sparkles className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[16px] font-bold tracking-tight">
                  发现新版本 v{updateCheckResult.latestVersion}
                </h2>
                {asset && asset.sizeBytes > 0 && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold tabular-nums"
                    style={{
                      background: "var(--accent-soft)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    {formatBytes(asset.sizeBytes)}
                  </span>
                )}
              </div>
              <p className="text-[11.5px] mt-0.5 truncate" style={{ color: "var(--text-secondary)" }}>
                v{updateCheckResult.currentVersion} → v{updateCheckResult.latestVersion} ·{" "}
                {isWebOta ? "轻量流量包 · 免重装秒生效" : "应用内一键自动更新"}
              </p>
            </div>
          </div>

          {!isBusy && (
            <button
              type="button"
              onClick={onRemindLater}
              aria-label="稍后提醒"
              className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 hover:bg-black/10 transition cursor-pointer"
              style={{ color: "var(--text-secondary)" }}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Mode & Integrity Badges */}
        <div className="flex items-center gap-2 flex-wrap shrink-0 min-w-0 max-w-full">
          {isWebOta ? (
            <span
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold"
              style={{
                background: "rgba(16, 185, 129, 0.14)",
                color: "var(--ok)",
              }}
            >
              <Zap className="w-3.5 h-3.5 shrink-0" />
              <span>流量包热更新 · 无需系统安装确认</span>
            </span>
          ) : (
            <span
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold"
              style={{
                background: "rgba(16, 185, 129, 0.14)",
                color: "var(--ok)",
              }}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>SHA-256 校验就绪 · 自动切换高速通道</span>
            </span>
          )}
        </div>

        {/* Rendered Markdown Release Notes */}
        <div
          className="flex-1 min-h-[96px] max-h-[260px] overflow-y-auto rounded-2xl px-3.5 pt-4 pb-3.5 text-[12.5px] leading-relaxed selectable-text"
          style={{
            background: "rgba(var(--surface-rgb), 0.56)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <MarkdownMessage
            content={updateCheckResult.releaseNotes || "本次更新包含体验打磨、性能优化与稳定性改进。"}
            compact
          />
        </div>

        {/* Live Download / Verify / Reload / Install Progress */}
        {updateProgress && (
          <div
            className="rounded-2xl p-3.5 space-y-2 shrink-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.65)",
              border:
                updateProgress.phase === "error"
                  ? "1px solid rgba(229, 72, 77, 0.45)"
                  : "1px solid rgba(56, 189, 248, 0.35)",
            }}
          >
            <div className="flex items-center justify-between gap-2 text-[12px] font-semibold">
              <div className="flex items-center gap-1.5 min-w-0">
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
                    ? isWebOta
                      ? "正在高速下载流量包"
                      : "正在应用内下载更新"
                    : updateProgress.phase === "verifying"
                      ? "正在核验 SHA-256 完整性"
                      : updateProgress.phase === "need_install_permission"
                        ? "请开启允许安装未知应用权限"
                        : updateProgress.phase === "reloading"
                          ? "热更新完成，正在 1 秒刷新…"
                          : updateProgress.phase === "installing"
                            ? appRuntimeInfo.platform === "tauri"
                              ? "验签通过，正在自动替换并重启…"
                              : "验签通过，正在调起覆盖安装…"
                            : "更新未完成"}
                </span>
              </div>

              {updateProgress.phase === "downloading" && (
                <span className="tabular-nums shrink-0" style={{ color: "var(--accent-strong)" }}>
                  {Math.round(updateProgress.percent)}%
                </span>
              )}
            </div>

            {updateProgress.phase === "downloading" &&
              (channelSpeedBadgeText || hasChannelIndexBadge) && (
                <div className="flex items-center gap-2 flex-wrap">
                  {channelSpeedBadgeText && (
                    <span
                      className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-0.5 rounded-full text-[11px] font-semibold tabular-nums"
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
                  )}
                  {hasChannelIndexBadge && (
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
              <div className="h-2 rounded-full bg-black/10 overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${
                      updateProgress.phase === "downloading"
                        ? Math.min(100, Math.max(4, updateProgress.percent))
                        : 100
                    }%`,
                    background:
                      updateProgress.phase === "installing" || updateProgress.phase === "reloading"
                        ? "linear-gradient(90deg, #10b981 0%, #34d399 100%)"
                        : "linear-gradient(90deg, var(--accent) 0%, #38bdf8 100%)",
                  }}
                />
              </div>
            )}

            <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <span className="min-w-0 break-words">{updateProgress.message}</span>
              {updateProgress.total_bytes > 0 && updateProgress.phase === "downloading" && (
                <span className="shrink-0 tabular-nums">
                  {formatBytes(updateProgress.downloaded_bytes)} / {formatBytes(updateProgress.total_bytes)}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col gap-2 pt-1 shrink-0">
          {updateProgress?.phase === "need_install_permission" ? (
            <button
              type="button"
              onClick={onResumeAndroidInstall}
              className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>已开启权限，继续覆盖安装</span>
            </button>
          ) : canOneClick ? (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                if (updateProgress?.phase === "error") onDismissError();
                void onStartSelfUpdate();
              }}
              className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13.5px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-65"
              style={{
                background: isWebOta
                  ? "linear-gradient(135deg, #0ea5e9 0%, #10b981 100%)"
                  : "var(--accent)",
                color: "#ffffff",
              }}
            >
              {isBusy ? (
                <RefreshCw className="w-4 h-4 shrink-0 animate-spin" />
              ) : isWebOta ? (
                <Zap className="w-4 h-4 shrink-0" />
              ) : (
                <Download className="w-4 h-4 shrink-0" />
              )}
              <span>
                {isBusy
                  ? "正在应用内更新…"
                  : updateProgress?.phase === "error"
                    ? "重试一键更新"
                    : isWebOta
                      ? `立即秒更流量包（${asset && asset.sizeBytes > 0 ? formatBytes(asset.sizeBytes) : "极速"}）`
                      : `立即一键更新（${asset && asset.sizeBytes > 0 ? formatBytes(asset.sizeBytes) : "自动"}）`}
              </span>
            </button>
          ) : (
            <div className="text-[11.5px] text-center py-1" style={{ color: "var(--text-secondary)" }}>
              {updateCheckResult.message}
            </div>
          )}

          {!isBusy && (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => onSkipVersion(updateCheckResult.latestVersion)}
                className="text-[11.5px] px-2.5 py-1.5 rounded-xl hover:bg-black/5 transition cursor-pointer"
                style={{ color: "var(--text-secondary)" }}
              >
                忽略此版本
              </button>
              <button
                type="button"
                onClick={onRemindLater}
                className="glass-chrome spring-btn text-[12px] font-medium px-4 py-1.5 rounded-full cursor-pointer"
              >
                稍后提醒
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
