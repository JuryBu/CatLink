import {
  Archive,
  Box,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Forward,
  Loader2,
  Music,
  Presentation,
  Share2,
  X,
} from "lucide-react";
import { useEffect, useRef, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../api/platform";
import {
  classifyFileAttachment,
  type FileAttachmentClassification,
  type FileAttachmentDescriptor,
} from "../utils/fileAttachment";
import { formatBytes } from "../utils/themeSchedule";

export interface FileActionSheetProps {
  file: FileAttachmentDescriptor | null;
  isCached?: boolean;
  inPreviewModal?: boolean;
  busyAction?: string | null;
  busyActions?: ReadonlySet<string>;
  onClose: () => void;
  onOpenInApp: (file: FileAttachmentDescriptor) => void;
  onForwardInApp?: (file: FileAttachmentDescriptor) => void;
  onOpenExternal: (file: FileAttachmentDescriptor) => void;
  onSaveToDevice: (file: FileAttachmentDescriptor) => void;
  onShareOrReveal: (file: FileAttachmentDescriptor) => void;
  onCopyFileName: (file: FileAttachmentDescriptor) => void;
}

function renderFileBadgeGlyph(cls: FileAttachmentClassification): JSX.Element {
  switch (cls.kind) {
    case "html":
      return <span className="font-mono font-extrabold text-[15px] tracking-tight">&lt;/&gt;</span>;
    case "svg":
      return <span className="font-mono font-extrabold text-[13px] tracking-tight">SVG</span>;
    case "markdown":
      return <span className="font-mono font-extrabold text-[14px] tracking-tight">MD</span>;
    case "pdf":
      return <span className="font-mono font-extrabold text-[13px] tracking-tight">PDF</span>;
    case "word":
      return <span className="font-sans font-extrabold text-[18px] leading-none">W</span>;
    case "excel":
      return <span className="font-sans font-extrabold text-[18px] leading-none">X</span>;
    case "ppt":
      return <span className="font-sans font-extrabold text-[18px] leading-none">P</span>;
    case "code":
      return <FileCode2 className="w-5 h-5" />;
    case "archive":
      return <Archive className="w-5 h-5" />;
    case "model3d":
      return <Box className="w-5 h-5" />;
    case "audio":
      return <Music className="w-5 h-5" />;
    default:
      return <FileText className="w-5 h-5" />;
  }
}

export function FileActionSheet({
  file,
  isCached = false,
  inPreviewModal = false,
  busyAction = null,
  busyActions,
  onClose,
  onOpenInApp,
  onForwardInApp,
  onOpenExternal,
  onSaveToDevice,
  onShareOrReveal,
  onCopyFileName,
}: FileActionSheetProps): JSX.Element | null {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!file) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(65)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);

    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 65);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, [file]);

  if (!file) return null;

  const platform = detectPlatform();
  const isAndroid = platform === "android";
  const isDesktop = platform === "tauri";
  const cls = classifyFileAttachment(file.name, file.mime);

  const inAppSubLabel =
    cls.kind === "html"
      ? "3D网页交互预览"
      : cls.kind === "audio"
        ? "内置音频播放"
        : cls.kind === "markdown" || cls.kind === "pdf" || cls.kind === "code"
          ? "内置文档预览"
          : isAndroid
            ? "文档/3D预览"
            : "查看文件详情";

  const externalSubLabel =
    cls.kind === "audio"
      ? isAndroid
        ? "音乐 / 音频应用"
        : isDesktop
          ? "默认播放器打开"
          : "新标签页打开"
      : isAndroid
        ? "Chrome / WPS"
        : isDesktop
          ? "默认应用打开"
          : "新标签页打开";

  const saveTitle = isAndroid ? "保存到手机" : "保存下载";
  const saveSubLabel = isAndroid ? "手机下载目录" : "下载/CatLink";

  const shareTitle = isAndroid
    ? "分享到外部"
    : isDesktop
      ? "打开位置"
      : "转发下载";
  const shareSubLabel = isAndroid
    ? "微信 / QQ 等应用"
    : isDesktop
      ? "保存并定位"
      : "分享或保存";

  const actions: Array<{
    id: string;
    title: string;
    subLabel: string;
    icon: JSX.Element;
    iconBg: string;
    iconColor: string;
    highlight?: boolean;
    onClick: () => void;
  }> = [
    ...(!inPreviewModal
      ? [
          {
            id: "in_app",
            title: "应用内打开",
            subLabel: inAppSubLabel,
            icon:
              cls.kind === "html" ? (
                <Code2 className="w-5 h-5" />
              ) : cls.kind === "excel" ? (
                <FileSpreadsheet className="w-5 h-5" />
              ) : cls.kind === "ppt" ? (
                <Presentation className="w-5 h-5" />
              ) : (
                <Eye className="w-5 h-5" />
              ),
            iconBg: "linear-gradient(135deg, var(--accent) 0%, #38bdf8 100%)",
            iconColor: "#ffffff",
            highlight: true,
            onClick: () => onOpenInApp(file),
          },
        ]
      : []),
    ...(onForwardInApp
      ? [
          {
            id: "forward_in_app",
            title: "转发到对话",
            subLabel: "猫猫连线内转发",
            icon: <Forward className="w-5 h-5" />,
            iconBg: "rgba(18, 184, 134, 0.16)",
            iconColor: "var(--ok)",
            highlight: inPreviewModal,
            onClick: () => onForwardInApp(file),
          },
        ]
      : []),
    {
      id: "external",
      title: "其他应用",
      subLabel: externalSubLabel,
      icon: <ExternalLink className="w-5 h-5" />,
      iconBg: "rgba(14, 165, 233, 0.16)",
      iconColor: "#0284c7",
      highlight: inPreviewModal && !onForwardInApp,
      onClick: () => onOpenExternal(file),
    },
    {
      id: "save",
      title: saveTitle,
      subLabel: saveSubLabel,
      icon: <Download className="w-5 h-5" />,
      iconBg: "rgba(16, 185, 129, 0.16)",
      iconColor: "#059669",
      onClick: () => onSaveToDevice(file),
    },
    {
      id: "share",
      title: shareTitle,
      subLabel: shareSubLabel,
      icon: isDesktop ? <FolderOpen className="w-5 h-5" /> : <Share2 className="w-5 h-5" />,
      iconBg: "rgba(245, 158, 11, 0.16)",
      iconColor: "#d97706",
      onClick: () => onShareOrReveal(file),
    },
    {
      id: "copy",
      title: "复制文件名",
      subLabel: "复制到剪贴板",
      icon: <Copy className="w-5 h-5" />,
      iconBg: "rgba(124, 58, 237, 0.15)",
      iconColor: "#7c3aed",
      onClick: () => onCopyFileName(file),
    },
  ];

  const sheetNode = (
    <div
      className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center sm:p-4"
      style={{ background: "rgba(9, 13, 24, 0.54)", backdropFilter: "blur(6px)" }}
      role="dialog"
      aria-modal="true"
      aria-label={`文件操作菜单：${file.name}`}
      onClick={onClose}
    >
      <div
        className="anim-pop w-full sm:max-w-[432px] rounded-t-[26px] sm:rounded-[26px] shadow-2xl overflow-hidden box-border"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          backdropFilter: "blur(24px) saturate(1.45)",
          WebkitBackdropFilter: "blur(24px) saturate(1.45)",
          border: "1px solid var(--border-color)",
          color: "var(--text-primary)",
          paddingBottom: "calc(12px + var(--safe-bottom))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="sm:hidden flex justify-center pt-2.5 pb-1">
          <span
            className="w-10 h-1 rounded-full"
            style={{ background: "rgba(128, 148, 178, 0.38)" }}
          />
        </div>

        {/* File summary header */}
        <div
          className="px-4 pt-3 sm:pt-4 pb-3 flex items-start gap-3 min-w-0"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div
            className="w-12 h-12 rounded-2xl flex flex-col items-center justify-center shrink-0 shadow-xs"
            style={{
              background: cls.bg,
              color: cls.color,
              border: `1px solid ${cls.border}`,
            }}
            aria-hidden="true"
          >
            {renderFileBadgeGlyph(cls)}
          </div>

          <div className="min-w-0 flex-1">
            <div
              className="text-[14px] font-semibold leading-snug line-clamp-2 break-all"
              title={file.name}
            >
              {file.name}
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap text-[11px]">
              {file.bytes > 0 && (
                <span className="tabular-nums opacity-75">{formatBytes(file.bytes)}</span>
              )}
              <span
                className="px-1.5 py-[1px] rounded-md font-medium"
                style={{ background: cls.bg, color: cls.color }}
              >
                {cls.label}
              </span>
              {isCached && (
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md font-medium"
                  style={{
                    background: "rgba(18, 184, 134, 0.14)",
                    color: "var(--ok)",
                  }}
                >
                  <Check className="w-3 h-3 shrink-0" />
                  <span>已下载</span>
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭文件菜单"
            className="spring-btn w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:bg-black/8"
            style={{ color: "var(--text-secondary)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Action icon grid (3 columns cleanly fits 360px phones without truncation or squeeze) */}
        <div className="px-3.5 pt-3.5 pb-2 grid grid-cols-3 gap-2">
          {actions.map((act) => {
            const isBusy = Boolean(busyActions?.has(act.id) || busyAction === act.id);
            const disabled = isBusy;
            return (
              <button
                key={act.id}
                type="button"
                disabled={disabled}
                onClick={act.onClick}
                className="spring-btn flex flex-col items-center justify-start gap-1.5 px-1.5 py-2.5 rounded-2xl text-center cursor-pointer disabled:opacity-55 transition-colors hover:bg-black/5"
                style={{
                  background: act.highlight
                    ? "rgba(var(--surface-rgb), 0.72)"
                    : "rgba(var(--surface-rgb), 0.45)",
                  border: act.highlight
                    ? "1px solid rgba(47, 155, 244, 0.30)"
                    : "1px solid var(--border-subtle)",
                }}
              >
                <span
                  className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-xs"
                  style={{
                    background: act.iconBg,
                    color: act.iconColor,
                  }}
                >
                  {isBusy ? <Loader2 className="w-5 h-5 animate-spin" /> : act.icon}
                </span>
                <span
                  className="text-[12px] font-semibold leading-tight max-w-full truncate"
                  style={{ color: "var(--text-primary)" }}
                >
                  {act.title}
                </span>
                <span
                  className="text-[10px] leading-tight max-w-full truncate opacity-70"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {act.subLabel}
                </span>
              </button>
            );
          })}
        </div>

        {/* Bottom cancel button */}
        <div className="px-3.5 pt-1.5">
          <button
            type="button"
            onClick={onClose}
            className="spring-btn w-full py-2.5 rounded-2xl text-[13px] font-medium cursor-pointer hover:opacity-90"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.75)",
              color: "var(--text-secondary)",
            }}
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(sheetNode, document.body) : sheetNode;
}
