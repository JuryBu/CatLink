import {
  AlertCircle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  Lightbulb,
  Loader2,
  MessageSquarePlus,
  Package,
  Plug,
  Share2,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  copyTextToClipboard,
  exportOfflineZipFile,
  hasCatLinkBackHandlerAbove,
  openExternalUrl,
  registerCatLinkBackHandler,
} from "../api/platform";
import {
  FEEDBACK_CATEGORY_META,
  buildGitHubIssueUrl,
  buildOfflineFeedbackZip,
  buildSanitizedFeedbackMarkdown,
  compressFeedbackScreenshot,
  type CompressedFeedbackScreenshot,
  type FeedbackBundleDraft,
  type FeedbackCategory,
  type FeedbackEnvironmentSummary,
} from "../utils/offlineFeedback";

export interface FeedbackModalProps {
  open: boolean;
  env: FeedbackEnvironmentSummary;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

const MAX_SCREENSHOTS = 6;
const MAX_TITLE_LENGTH = 100;
const CATEGORY_ORDER: FeedbackCategory[] = ["feature", "ux", "bug", "agent_integration"];

function formatKb(bytes: number): string {
  return Math.max(0.1, bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1);
}

function calcSavedPercent(originalBytes: number, compressedBytes: number): number {
  if (!Number.isFinite(originalBytes) || originalBytes <= 0) return 0;
  return Math.max(0, Math.min(99, Math.round((1 - compressedBytes / originalBytes) * 100)));
}

function renderCategoryIcon(cat: FeedbackCategory): JSX.Element {
  switch (cat) {
    case "feature":
      return <Lightbulb className="w-3.5 h-3.5 shrink-0" />;
    case "ux":
      return <Sparkles className="w-3.5 h-3.5 shrink-0" />;
    case "bug":
      return <Bug className="w-3.5 h-3.5 shrink-0" />;
    case "agent_integration":
      return <Plug className="w-3.5 h-3.5 shrink-0" />;
  }
}

export function FeedbackModal({
  open,
  env,
  onClose,
  onNotify,
}: FeedbackModalProps): JSX.Element | null {
  const [category, setCategory] = useState<FeedbackCategory>("feature");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [includeDiagLogs, setIncludeDiagLogs] = useState(true);
  const [screenshots, setScreenshots] = useState<CompressedFeedbackScreenshot[]>([]);
  const [compressing, setCompressing] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    tone: "ok" | "warn" | "error";
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const busyRef = useRef(false);
  busyRef.current = compressing || exportingZip;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset transient notices whenever modal re-opens (preserve user's in-progress text safely? reset notices only)
  useEffect(() => {
    if (open) {
      setStatusNotice(null);
      setCopiedReport(false);
    }
  }, [open]);

  // Esc key & Android back button support
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(72)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!busyRef.current) onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unregisterBack = registerCatLinkBackHandler(() => {
      if (!busyRef.current) onCloseRef.current();
      return true;
    }, 72);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, [open]);

  const draft = useMemo<FeedbackBundleDraft>(
    () => ({
      category,
      title,
      description,
      includeDiagLogs,
      screenshots,
      env,
    }),
    [category, description, env, includeDiagLogs, screenshots, title]
  );

  const totalCompressedBytes = useMemo(
    () => screenshots.reduce((acc, s) => acc + s.bytes.byteLength, 0),
    [screenshots]
  );

  const emitFeedbackNotice = (tone: "ok" | "warn" | "error", text: string) => {
    if (mountedRef.current) {
      setStatusNotice({ tone, text });
    }
    onNotify?.(text);
  };

  if (!open) return null;

  const isBusy = compressing || exportingZip;
  const activeCatMeta = FEEDBACK_CATEGORY_META[category];

  const handleCompressFiles = async (incomingFiles: File[]) => {
    const imageFiles = incomingFiles.filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name));
    if (imageFiles.length === 0) {
      emitFeedbackNotice("warn", "请选择图片格式的截图文件（PNG / JPG / WebP）");
      return;
    }

    const remaining = Math.max(0, MAX_SCREENSHOTS - screenshots.length);
    if (remaining <= 0) {
      emitFeedbackNotice("warn", `最多可附带 ${MAX_SCREENSHOTS} 张截图，请先移除不需要的图片`);
      return;
    }

    const targets = imageFiles.slice(0, remaining);
    const skippedCount = imageFiles.length - targets.length;

    setCompressing(true);
    setStatusNotice(null);
    const added: CompressedFeedbackScreenshot[] = [];
    let failedCount = 0;

    try {
      for (const file of targets) {
        try {
          const shot = await compressFeedbackScreenshot(file, file.name || "screenshot.png");
          added.push(shot);
        } catch {
          failedCount += 1;
        }
      }

      if (!mountedRef.current) return;

      if (added.length > 0) {
        setScreenshots((prev) => [...prev, ...added].slice(0, MAX_SCREENSHOTS));
        const totalOutKb = formatKb(added.reduce((acc, s) => acc + s.bytes.byteLength, 0));
        const extraMsg =
          skippedCount > 0
            ? `（超出上限的 ${skippedCount} 张已跳过）`
            : failedCount > 0
              ? `（另有 ${failedCount} 张解码失败）`
              : "";
        emitFeedbackNotice("ok", `已自动压缩并添加 ${added.length} 张截图，合计 ${totalOutKb} KB${extraMsg}`);
      } else if (failedCount > 0) {
        emitFeedbackNotice("error", "图片压缩失败，请尝试重新选择清晰的常见图片格式");
      }
    } finally {
      if (mountedRef.current) {
        setCompressing(false);
      }
    }
  };

  const handleRemoveScreenshot = (id: string) => {
    if (isBusy) return;
    setScreenshots((prev) => prev.filter((item) => item.id !== id));
  };

  const handleExportOfflineZip = async () => {
    if (isBusy) return;
    setExportingZip(true);
    setStatusNotice(null);

    try {
      const { bytes, fileName } = buildOfflineFeedbackZip(draft);
      const exported = await exportOfflineZipFile(bytes, fileName);
      if (exported.ok) {
        emitFeedbackNotice(exported.cancelled ? "warn" : "ok", exported.message);
      } else {
        emitFeedbackNotice(
          "error",
          exported.error || "导出离线反馈包失败，请改用下方「复制脱敏报告」"
        );
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "打包离线反馈包失败，请减少图片后重试";
      emitFeedbackNotice("error", msg);
    } finally {
      if (mountedRef.current) {
        setExportingZip(false);
      }
    }
  };

  const handleCopyReport = async () => {
    if (isBusy) return;
    const markdown = buildSanitizedFeedbackMarkdown(draft);
    const ok = await copyTextToClipboard(markdown);
    if (ok) {
      if (mountedRef.current) {
        setCopiedReport(true);
        window.setTimeout(() => {
          if (mountedRef.current) setCopiedReport(false);
        }, 2200);
      }
      emitFeedbackNotice("ok", "已复制完整脱敏 Markdown 报告，可直接粘贴发送给作者");
    } else {
      emitFeedbackNotice("error", "剪贴板写入失败，请改用上方「打包脱敏图文包」导出");
    }
  };

  const handleOpenGitHubIssue = async () => {
    if (isBusy) return;
    const markdown = buildSanitizedFeedbackMarkdown(draft);
    const copied = await copyTextToClipboard(markdown);
    const url = buildGitHubIssueUrl(draft);
    const opened = await openExternalUrl(url);

    if (opened) {
      emitFeedbackNotice(
        "ok",
        copied
          ? "完整脱敏报告已复制到剪贴板，并已打开 GitHub 预填 Issue（无外网环境可改用左侧离线打包）"
          : "已打开 GitHub 预填 Issue 页面（完整截图请直接拖入导出的 .zip 包）"
      );
    } else {
      emitFeedbackNotice(
        "warn",
        copied
          ? "未能自动拉起浏览器，完整脱敏报告已复制到剪贴板，可使用离线打包直接发送"
          : "未能打开 GitHub 页面，建议直接使用「打包脱敏图文包」离线发送"
      );
    }
  };

  const modalNode = (
    <div
      className="fixed inset-0 z-[78] flex items-end sm:items-center justify-center sm:p-4"
      style={{
        background: "rgba(9, 13, 24, 0.56)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        paddingTop: "max(10px, var(--safe-top))",
      }}
      role="dialog"
      aria-modal="true"
      aria-label="CatLink 意见反馈中心"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="anim-pop glass-panel w-full sm:max-w-[560px] min-w-0 rounded-t-[26px] sm:rounded-[26px] flex flex-col overflow-hidden shadow-2xl box-border"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.97)",
          color: "var(--text-primary)",
          maxHeight: "min(90vh, 760px)",
          paddingBottom: "max(10px, var(--safe-bottom))",
        }}
      >
        {/* Mobile bottom-sheet grab handle */}
        <div className="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0">
          <span
            className="w-10 h-1 rounded-full"
            style={{ background: "rgba(128, 148, 178, 0.40)" }}
          />
        </div>

        {/* Header */}
        <div
          className="shrink-0 px-4 pt-2.5 sm:pt-4 pb-3 flex items-center justify-between gap-2.5 border-b min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <MessageSquarePlus className="w-4.5 h-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-bold truncate leading-tight">意见反馈中心</h2>
              <p className="text-[11px] truncate mt-0.5" style={{ color: "var(--text-secondary)" }}>
                免外网离线图文打包 · 本地自动压图与隐私脱敏
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="关闭意见反馈"
            title="关闭 (Esc)"
            className="spring-btn w-8 h-8 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0 disabled:opacity-40"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 py-3.5 space-y-3.5">
          {/* Local privacy reassurance banner */}
          <div
            className="px-3 py-2 rounded-2xl flex items-start gap-2 text-[11.5px] leading-snug"
            style={{
              background: "rgba(18, 184, 134, 0.11)",
              border: "1px solid rgba(18, 184, 134, 0.28)",
              color: "var(--text-primary)",
            }}
          >
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
            <span className="break-words">
              全程本地脱敏压缩，零私密信息上传，无外网也可打包发 QQ / 微信
            </span>
          </div>

          {/* Category pills (2x2 on 360px narrow screens, 4 columns on desktop) */}
          <div className="space-y-1.5 min-w-0">
            <div className="text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
              反馈类型
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 min-w-0">
              {CATEGORY_ORDER.map((cat) => {
                const meta = FEEDBACK_CATEGORY_META[cat];
                const active = category === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setCategory(cat)}
                    className="spring-btn min-w-0 px-2.5 py-2 rounded-2xl text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-55"
                    style={{
                      background: active
                        ? "var(--accent)"
                        : "rgba(var(--surface-rgb), 0.58)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      border: active
                        ? "1px solid var(--accent)"
                        : "1px solid var(--border-subtle)",
                    }}
                  >
                    {renderCategoryIcon(cat)}
                    <span className="truncate">{meta.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Title input */}
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <label htmlFor="catlink-feedback-title" className="font-semibold">
                简要标题
              </label>
              <span
                className="font-mono text-[10.5px] tabular-nums"
                style={{ color: "var(--text-secondary)" }}
              >
                {Array.from(title).length}/{MAX_TITLE_LENGTH}
              </span>
            </div>
            <input
              id="catlink-feedback-title"
              type="text"
              value={title}
              maxLength={MAX_TITLE_LENGTH}
              disabled={isBusy}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={`一句话概括你的${activeCatMeta.label}…`}
              className="w-full min-w-0 px-3 py-2 rounded-2xl text-[13px] outline-none selectable-text placeholder:opacity-55 box-border"
              style={{
                background: "rgba(var(--surface-rgb), 0.72)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            />
          </div>

          {/* Detailed description textarea (also supports direct paste of screenshot images) */}
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <label htmlFor="catlink-feedback-desc" className="font-semibold">
                详细说明
              </label>
              <span className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                支持直接粘贴截图
              </span>
            </div>
            <textarea
              id="catlink-feedback-desc"
              rows={4}
              value={description}
              disabled={isBusy}
              onChange={(e) => setDescription(e.target.value)}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items || []);
                const pastedImages = items
                  .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
                  .map((it) => it.getAsFile())
                  .filter((f): f is File => Boolean(f));
                if (pastedImages.length > 0) {
                  e.preventDefault();
                  void handleCompressFiles(pastedImages);
                }
              }}
              placeholder={activeCatMeta.placeholder}
              className="w-full min-w-0 px-3 py-2.5 rounded-2xl text-[12.5px] leading-relaxed outline-none resize-y selectable-text placeholder:opacity-55 box-border"
              style={{
                background: "rgba(var(--surface-rgb), 0.72)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            />
          </div>

          {/* Screenshot uploader + automatic <= 260 KB compression preview */}
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-[12px] font-semibold">
                  附带截图（{screenshots.length}/{MAX_SCREENSHOTS}）
                </span>
                {screenshots.length > 0 && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums"
                    style={{
                      background: "rgba(18, 184, 134, 0.13)",
                      color: "var(--ok)",
                    }}
                  >
                    合计 {formatKb(totalCompressedBytes)} KB
                  </span>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  e.target.value = "";
                  if (files.length > 0) {
                    void handleCompressFiles(files);
                  }
                }}
              />
              <button
                type="button"
                disabled={isBusy || screenshots.length >= MAX_SCREENSHOTS}
                onClick={() => fileInputRef.current?.click()}
                className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                style={{ color: "var(--accent-strong)" }}
              >
                {compressing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <ImagePlus className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{compressing ? "正在压图…" : "添加截图（自动省流）"}</span>
              </button>
            </div>

            {screenshots.length === 0 ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="w-full px-3 py-3 rounded-2xl text-center text-[11.5px] cursor-pointer transition-colors hover:opacity-90 disabled:opacity-50"
                style={{
                  background: "rgba(var(--surface-rgb), 0.44)",
                  border: "1px dashed var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                点击上传截图（最多 {MAX_SCREENSHOTS} 张，单张自动压至 ≤ 260 KB 清晰 WebP / JPEG，不占流量）
              </button>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 min-w-0">
                {screenshots.map((shot) => {
                  const compressedKb = formatKb(shot.bytes.byteLength);
                  const savedPct = calcSavedPercent(shot.originalBytes, shot.bytes.byteLength);
                  return (
                    <div
                      key={shot.id}
                      className="rounded-2xl overflow-hidden flex flex-col min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.62)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="relative h-24 w-full bg-black/10 overflow-hidden">
                        <img
                          src={shot.previewDataUrl}
                          alt={shot.name}
                          className="w-full h-full object-cover"
                        />
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRemoveScreenshot(shot.id)}
                          aria-label={`移除截图 ${shot.name}`}
                          className="spring-btn absolute top-1.5 right-1.5 w-6 h-6 rounded-full flex items-center justify-center cursor-pointer shadow-sm disabled:opacity-40"
                          style={{
                            background: "rgba(15, 23, 42, 0.72)",
                            color: "#ffffff",
                          }}
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      <div
                        className="px-2 py-1.5 text-[10.5px] leading-snug tabular-nums break-words"
                        style={{ color: "var(--text-secondary)" }}
                        title={`${shot.name} · ${shot.width}×${shot.height} · 原图 ${formatKb(shot.originalBytes)} KB`}
                      >
                        <div className="font-semibold" style={{ color: "var(--ok)" }}>
                          已压至 {compressedKb} KB（节省 {savedPct}% 流量）
                        </div>
                        <div className="truncate opacity-75">{shot.name}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sanitized environment summary & diagnostic logs checkbox */}
          <label
            className="flex items-start gap-2.5 p-3 rounded-2xl cursor-pointer select-none min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.52)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <input
              type="checkbox"
              checked={includeDiagLogs}
              disabled={isBusy}
              onChange={(e) => setIncludeDiagLogs(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded shrink-0 accent-[var(--accent)] cursor-pointer"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-[12px] font-semibold leading-snug break-words">
                自动附带脱敏运行摘要与最近日志（严滤令牌、IP、用户名与聊天正文）
              </div>
              <div
                className="text-[10.5px] flex items-center gap-1.5 flex-wrap tabular-nums"
                style={{ color: "var(--text-secondary)" }}
              >
                <span>CatLink v{env.version}</span>
                <span>·</span>
                <span>{env.platform}</span>
                <span>·</span>
                <span>{env.connected ? "网关在线" : "网关未连接"}</span>
                <span>·</span>
                <span>{env.endpointCount} 条链路</span>
              </div>
            </div>
          </label>

          {/* Inline feedback status banner */}
          {statusNotice && (
            <div
              className="px-3 py-2 rounded-2xl flex items-start gap-2 text-[11.5px] leading-relaxed break-words"
              style={{
                background:
                  statusNotice.tone === "ok"
                    ? "rgba(18, 184, 134, 0.12)"
                    : statusNotice.tone === "warn"
                      ? "rgba(229, 153, 24, 0.14)"
                      : "rgba(229, 72, 77, 0.12)",
                border:
                  statusNotice.tone === "ok"
                    ? "1px solid rgba(18, 184, 134, 0.30)"
                    : statusNotice.tone === "warn"
                      ? "1px solid rgba(229, 153, 24, 0.32)"
                      : "1px solid rgba(229, 72, 77, 0.30)",
                color:
                  statusNotice.tone === "ok"
                    ? "var(--ok)"
                    : statusNotice.tone === "warn"
                      ? "var(--warn)"
                      : "var(--danger)",
              }}
            >
              {statusNotice.tone === "ok" ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span style={{ color: "var(--text-primary)" }}>{statusNotice.text}</span>
            </div>
          )}
        </div>

        {/* Footer: three zero-barrier export actions (offline-first hierarchy) */}
        <div
          className="shrink-0 px-4 pt-3 pb-1.5 border-t space-y-2 min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {/* Primary export: Offline .zip bundle */}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleExportOfflineZip()}
            className="spring-btn w-full max-w-full px-4 py-2.5 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer shadow-sm disabled:opacity-55"
            style={{
              background: "linear-gradient(135deg, var(--accent) 0%, #0ea5e9 100%)",
              color: "#ffffff",
            }}
          >
            {exportingZip ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <Package className="w-4 h-4 shrink-0" />
            )}
            <span className="truncate">
              {exportingZip ? "正在生成脱敏图文包…" : "打包脱敏图文包（.zip · 离线可用）"}
            </span>
            {!exportingZip && (
              <span className="hidden sm:inline-flex items-center gap-0.5 text-[10.5px] opacity-90 shrink-0">
                <Share2 className="w-3 h-3" />
                <Download className="w-3 h-3" />
              </span>
            )}
          </button>

          {/* Secondary actions: Copy Markdown & Open GitHub Issue */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCopyReport()}
              className="glass-chrome spring-btn w-full min-w-0 px-3.5 py-2 rounded-2xl text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-55"
              style={{ color: "var(--text-primary)" }}
            >
              {copiedReport ? (
                <Check className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
              ) : (
                <Copy className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
              )}
              <span className="truncate">{copiedReport ? "已复制脱敏报告" : "复制脱敏报告"}</span>
            </button>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleOpenGitHubIssue()}
              className="glass-chrome spring-btn w-full min-w-0 px-3.5 py-2 rounded-2xl text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-55"
              style={{ color: "var(--accent-strong)" }}
            >
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">前往 GitHub 提 Issue</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
