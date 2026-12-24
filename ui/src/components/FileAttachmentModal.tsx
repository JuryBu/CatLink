import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowLeft,
  Box,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  Film,
  FolderOpen,
  Forward,
  Loader2,
  MoreHorizontal,
  Music,
  RefreshCw,
  Share2,
  ShieldCheck,
  SunMoon,
  WrapText,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { createHtmlPreviewSource, decodeHtmlChunks, revokeDesktopHtmlPreview } from "../api/desktopPreview";
import {
  copyTextToClipboard,
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../api/platform";
import {
  classifyFileAttachment,
  type FileAttachmentClassification,
  type FileAttachmentDescriptor,
} from "../utils/fileAttachment";
import { prepareSandboxedWidgetHtml, sanitizeSvgMarkup } from "../utils/richMediaSanitizer";
import { formatBytes } from "../utils/themeSchedule";
import { parseFileFetchErrorHint } from "../utils/multiMachineSync";
import {
  OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES,
  readOfflineFileBlob,
  writeOfflineFileBlob,
} from "../utils/offlineMediaCache";
import { MarkdownMessage } from "./MarkdownMessage";
import { VectorZoomModal } from "./rich/VisualBlocksCards";

export interface FileAttachmentModalProps {
  file: FileAttachmentDescriptor | null;
  cacheScope?: string | null;
  hasOverlayAbove?: boolean;
  busyAction?: string | null;
  onClose: () => void;
  onCachedOnDisk?: (fileKey: string) => void;
  onForwardInApp?: (file: FileAttachmentDescriptor) => void;
  onShareOrReveal?: (file: FileAttachmentDescriptor) => void;
  onOpenExternal: (file: FileAttachmentDescriptor) => void;
  onSaveToDevice: (file: FileAttachmentDescriptor) => void;
  onOpenMenu: (file: FileAttachmentDescriptor) => void;
  onNotify?: (message: string, tone?: "info" | "success" | "error") => void;
}

const MAX_HTML_MODAL_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_PDF_MODAL_BYTES = 64 * 1024 * 1024;
const MAX_LINE_NUMBER_LINES = 4000;
const MAX_LINE_NUMBER_CHARS = 512 * 1024;

type PreviewState =
  | { status: "idle" }
  | { status: "loading"; percent: number; loadedBytes: number; totalBytes: number }
  | { status: "html_untrusted_confirm" }
  | { status: "android_html_fallback" }
  | { status: "html"; previewUrl: string; loadedBytes: number; externalHosts: string[] }
  | { status: "svg"; svgBlobUrl: string | null; rawSvg: string; loadedBytes: number }
  | { status: "html_too_large"; bytes: number }
  | { status: "markdown"; text: string; truncated: boolean }
  | { status: "code"; text: string; truncated: boolean }
  | { status: "audio"; audioUrl: string }
  | { status: "video"; videoUrl: string }
  | { status: "pdf"; blobUrl: string; loadedBytes: number }
  | { status: "android_pdf_fallback" }
  | { status: "unsupported" }
  | { status: "error"; message: string };

async function readResponseWithProgress(
  resp: Response,
  maxBytes: number,
  allowTruncate: boolean,
  onProgress: (loadedBytes: number, totalBytes: number, percent: number) => void
): Promise<{ chunks: Uint8Array[]; totalBytes: number; exceeded: boolean }> {
  const headerLen = Number(resp.headers.get("content-length") || 0);
  const expectedTotal = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;

  if (!resp.body || typeof resp.body.getReader !== "function") {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      if (allowTruncate) {
        return {
          chunks: [new Uint8Array(buf.slice(0, maxBytes))],
          totalBytes: buf.byteLength,
          exceeded: true,
        };
      }
      return { chunks: [], totalBytes: buf.byteLength, exceeded: true };
    }
    onProgress(buf.byteLength, buf.byteLength, 100);
    return { chunks: [new Uint8Array(buf)], totalBytes: buf.byteLength, exceeded: false };
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastEmitMs = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (loaded + value.byteLength > maxBytes) {
        exceeded = true;
        if (allowTruncate) {
          const remain = maxBytes - loaded;
          if (remain > 0) {
            chunks.push(value.slice(0, remain));
            loaded += remain;
          }
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          break;
        }
        try {
          await reader.cancel();
        } catch {
          // ignore cancel error
        }
        return {
          chunks: [],
          totalBytes: Math.max(expectedTotal, loaded + value.byteLength),
          exceeded: true,
        };
      }

      chunks.push(value);
      loaded += value.byteLength;
      const now = Date.now();
      if (now - lastEmitMs >= 100) {
        lastEmitMs = now;
        const pct =
          expectedTotal > 0
            ? Math.min(99, Math.max(2, Math.round((loaded * 100) / expectedTotal)))
            : Math.min(92, Math.max(6, Math.round(loaded / (128 * 1024))));
        onProgress(loaded, expectedTotal, pct);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release error
    }
  }

  onProgress(loaded, expectedTotal || loaded, 100);
  return { chunks, totalBytes: loaded, exceeded };
}

function renderLargeIcon(cls: FileAttachmentClassification): JSX.Element {
  switch (cls.kind) {
    case "html":
      return <span className="font-mono font-extrabold text-[22px]">&lt;/&gt;</span>;
    case "svg":
      return <span className="font-mono font-extrabold text-[19px]">SVG</span>;
    case "markdown":
      return <span className="font-mono font-extrabold text-[20px]">MD</span>;
    case "pdf":
      return <span className="font-mono font-extrabold text-[19px]">PDF</span>;
    case "word":
      return <span className="font-sans font-extrabold text-[28px] leading-none">W</span>;
    case "excel":
      return <span className="font-sans font-extrabold text-[28px] leading-none">X</span>;
    case "ppt":
      return <span className="font-sans font-extrabold text-[28px] leading-none">P</span>;
    case "code":
      return <FileCode2 className="w-8 h-8" />;
    case "archive":
      return <Archive className="w-8 h-8" />;
    case "model3d":
      return <Box className="w-8 h-8" />;
    case "audio":
      return <Music className="w-8 h-8" />;
    case "video":
      return <Film className="w-8 h-8" />;
    default:
      return <FileText className="w-8 h-8" />;
  }
}

export function FileAttachmentModal({
  file,
  cacheScope = null,
  hasOverlayAbove = false,
  busyAction = null,
  onClose,
  onCachedOnDisk,
  onForwardInApp,
  onShareOrReveal,
  onOpenExternal,
  onSaveToDevice,
  onOpenMenu,
  onNotify,
}: FileAttachmentModalProps): JSX.Element | null {
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [wordWrap, setWordWrap] = useState(false);
  const [copiedFullText, setCopiedFullText] = useState(false);
  const [showRichSource, setShowRichSource] = useState(false);
  const [svgBgLight, setSvgBgLight] = useState(true);
  const [svgZoomOpen, setSvgZoomOpen] = useState(false);
  const [allowExternalHtml, setAllowExternalHtml] = useState(false);
  const [confirmedUntrustedHtmlKey, setConfirmedUntrustedHtmlKey] = useState<string | null>(null);
  const [videoLoadFailed, setVideoLoadFailed] = useState(false);

  const activeBlobUrlRef = useRef<string | null>(null);
  const activeDesktopPreviewIdRef = useRef<string | null>(null);
  const rawHtmlSourceRef = useRef<string>("");
  const copyTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCachedOnDiskRef = useRef(onCachedOnDisk);
  onCachedOnDiskRef.current = onCachedOnDisk;
  const lastConsumedReloadNonceRef = useRef(0);

  const revokeActivePreviewResources = useCallback(() => {
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
    if (activeDesktopPreviewIdRef.current) {
      const previewId = activeDesktopPreviewIdRef.current;
      activeDesktopPreviewIdRef.current = null;
      void revokeDesktopHtmlPreview(previewId);
    }
    rawHtmlSourceRef.current = "";
  }, []);

  useEffect(() => {
    return () => {
      revokeActivePreviewResources();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [revokeActivePreviewResources]);

  // Escape & Android back button handling via ordered back stack (priority 55 < ActionSheet 65 / VectorZoomModal 60)
  useEffect(() => {
    if (!file || hasOverlayAbove || svgZoomOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(55)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);

    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 55);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [file, hasOverlayAbove, svgZoomOpen]);

  const cls = useMemo(
    () => (file ? classifyFileAttachment(file.name, file.mime) : null),
    [file]
  );

  useEffect(() => {
    setAllowExternalHtml(false);
    setConfirmedUntrustedHtmlKey(null);
    setSvgZoomOpen(false);
    setVideoLoadFailed(false);
    setReloadNonce(0);
    lastConsumedReloadNonceRef.current = 0;
  }, [file?.key]);

  // Fetch and prepare preview content for html / svg / markdown / pdf / code
  useEffect(() => {
    revokeActivePreviewResources();
    setCopiedFullText(false);
    setShowRichSource(false);

    if (!file || !cls) {
      setPreview({ status: "idle" });
      return;
    }

    const targetUrl = (file.rawUrl || file.url || "").trim();
    if (!cls.canPreviewInWebModal) {
      setPreview({ status: "unsupported" });
      return;
    }

    if (!targetUrl) {
      setPreview({ status: "error", message: "当前未获取到有效的文件下载地址，请先检查网关连接" });
      return;
    }

    if (cls.kind === "html" && detectPlatform() === "android") {
      // Never mount scripted iframes inside the Android main WebView (which exposes CatLinkAndroid bridge)
      setPreview({ status: "android_html_fallback" });
      return;
    }

    if (cls.kind === "html" && file.bytes > MAX_HTML_MODAL_BYTES) {
      setPreview({ status: "html_too_large", bytes: file.bytes });
      return;
    }

    if (cls.kind === "html" && file.isExternalUntrusted && confirmedUntrustedHtmlKey !== file.key) {
      setPreview({ status: "html_untrusted_confirm" });
      return;
    }

    if (cls.kind === "pdf" && detectPlatform() === "android") {
      // Android System WebView lacks built-in PDF plugin; avoid blank black iframe on legacy APK fallback
      setPreview({ status: "android_pdf_fallback" });
      return;
    }

    if (cls.kind === "pdf" && file.bytes > MAX_PDF_MODAL_BYTES) {
      setPreview({
        status: "error",
        message: `该 PDF 文件较大（${formatBytes(file.bytes)}），建议使用系统默认 PDF 阅读器直接打开`,
      });
      return;
    }

    const canPersistOffline = Boolean(cacheScope && !file.isExternalUntrusted);
    const forceNetworkReload = reloadNonce > lastConsumedReloadNonceRef.current;
    if (forceNetworkReload) {
      lastConsumedReloadNonceRef.current = reloadNonce;
    }
    const controller = new AbortController();
    let cancelled = false;

    const renderFromBlob = async (blob: Blob, truncated = false) => {
      if (cancelled) return;
      if (cls.kind === "audio") {
        const audioUrl = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(audioUrl);
          return;
        }
        activeBlobUrlRef.current = audioUrl;
        setPreview({ status: "audio", audioUrl });
        return;
      }
      if (cls.kind === "video") {
        const videoUrl = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(videoUrl);
          return;
        }
        activeBlobUrlRef.current = videoUrl;
        setVideoLoadFailed(false);
        setPreview({ status: "video", videoUrl });
        return;
      }
      if (cls.kind === "html") {
        const buf = new Uint8Array(await blob.arrayBuffer());
        if (cancelled) return;
        const decodedHtml = decodeHtmlChunks([buf]);
        const prepared = prepareSandboxedWidgetHtml(decodedHtml.html, {
          allowExternalResources: allowExternalHtml,
          disableResizeHelper: true,
        });
        const preparedBytes = new TextEncoder().encode(prepared.html);
        const resolved = await createHtmlPreviewSource({
          chunks: [preparedBytes],
          filename: file.name,
          isTauriDesktop: detectPlatform() === "tauri",
          allowExternalHttps: allowExternalHtml,
          isCancelled: () => cancelled,
        });
        if (!resolved || cancelled) {
          if (resolved?.kind === "ready") {
            if (resolved.desktopPreviewId) {
              void revokeDesktopHtmlPreview(resolved.desktopPreviewId);
            } else if (resolved.mode === "blob") {
              URL.revokeObjectURL(resolved.url);
            }
          }
          return;
        }
        if (resolved.kind === "error") {
          setPreview({ status: "error", message: resolved.message });
          return;
        }
        if (resolved.desktopPreviewId) {
          activeDesktopPreviewIdRef.current = resolved.desktopPreviewId;
        } else {
          activeBlobUrlRef.current = resolved.url;
        }
        rawHtmlSourceRef.current = decodedHtml.html;
        setPreview({
          status: "html",
          previewUrl: resolved.url,
          loadedBytes: decodedHtml.byteLength,
          externalHosts: prepared.externalHosts,
        });
        return;
      }
      if (cls.kind === "svg") {
        const rawSvg = await blob.text();
        if (cancelled) return;
        const safeSvg = sanitizeSvgMarkup(rawSvg);
        let svgBlobUrl: string | null = null;
        if (safeSvg) {
          svgBlobUrl = URL.createObjectURL(
            new Blob([safeSvg], { type: "image/svg+xml;charset=utf-8" })
          );
          if (cancelled) {
            URL.revokeObjectURL(svgBlobUrl);
            return;
          }
          activeBlobUrlRef.current = svgBlobUrl;
        }
        setPreview({
          status: "svg",
          svgBlobUrl,
          rawSvg,
          loadedBytes: blob.size,
        });
        return;
      }
      if (cls.kind === "pdf") {
        const pdfBlob =
          blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" });
        const blobUrl = URL.createObjectURL(pdfBlob);
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        activeBlobUrlRef.current = blobUrl;
        setPreview({ status: "pdf", blobUrl, loadedBytes: pdfBlob.size });
        return;
      }
      const text = await blob.text();
      if (cancelled) return;
      if (cls.kind === "markdown") {
        setPreview({ status: "markdown", text, truncated });
      } else {
        setPreview({ status: "code", text, truncated });
      }
    };

    if (cls.kind === "audio" || cls.kind === "video") {
      if (!canPersistOffline || forceNetworkReload) {
        if (cls.kind === "audio") {
          setPreview({ status: "audio", audioUrl: targetUrl });
        } else {
          setVideoLoadFailed(false);
          setPreview({ status: "video", videoUrl: targetUrl });
        }
        return () => {
          cancelled = true;
          revokeActivePreviewResources();
        };
      }
      void (async () => {
        try {
          const cached = await readOfflineFileBlob(targetUrl, cacheScope);
          if (cancelled) return;
          if (cached && cached.size > 0) {
            onCachedOnDiskRef.current?.(file.key);
            await renderFromBlob(cached);
            return;
          }
        } catch {
          // fall through to streaming URL
        }
        if (cancelled) return;
        if (cls.kind === "audio") {
          setPreview({ status: "audio", audioUrl: targetUrl });
        } else {
          setVideoLoadFailed(false);
          setPreview({ status: "video", videoUrl: targetUrl });
        }
      })();
      return () => {
        cancelled = true;
        revokeActivePreviewResources();
      };
    }

    setPreview({
      status: "loading",
      percent: 4,
      loadedBytes: 0,
      totalBytes: file.bytes > 0 ? file.bytes : 0,
    });

    void (async () => {
      try {
        // Layer 1: Scoped persistent IndexedDB offline cache (instant hit even when source PC is offline)
        if (canPersistOffline && !forceNetworkReload) {
          try {
            const cached = await readOfflineFileBlob(targetUrl, cacheScope);
            if (cancelled) return;
            if (cached && cached.size > 0) {
              onCachedOnDiskRef.current?.(file.key);
              await renderFromBlob(cached, false);
              return;
            }
          } catch {
            // Disk cache failure must never block network preview
          }
        }

        const resp = await fetch(targetUrl, { signal: controller.signal });
        if (cancelled) return;
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => "");
          if (cancelled) return;
          const hint = parseFileFetchErrorHint(resp.status, errBody);
          setPreview({ status: "error", message: hint });
          return;
        }

        const updateProgress = (loadedBytes: number, totalBytes: number, percent: number) => {
          if (!cancelled) {
            setPreview({ status: "loading", percent, loadedBytes, totalBytes });
          }
        };

        const persistIfBounded = (blob: Blob) => {
          if (
            canPersistOffline &&
            cacheScope &&
            blob.size > 0 &&
            blob.size <= OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES
          ) {
            void writeOfflineFileBlob(targetUrl, blob, cacheScope)
              .then((saved) => {
                if (saved) onCachedOnDiskRef.current?.(file.key);
              })
              .catch(() => {});
          }
        };

        if (cls.kind === "html") {
          const { chunks, totalBytes, exceeded } = await readResponseWithProgress(
            resp,
            MAX_HTML_MODAL_BYTES,
            false,
            updateProgress
          );
          if (cancelled) return;
          if (exceeded) {
            setPreview({ status: "html_too_large", bytes: totalBytes || file.bytes });
            return;
          }
          const rawBlob = new Blob(chunks as BlobPart[], { type: "text/html;charset=utf-8" });
          persistIfBounded(rawBlob);
          await renderFromBlob(rawBlob, false);
          return;
        }

        if (cls.kind === "svg") {
          const { chunks, totalBytes, exceeded } = await readResponseWithProgress(
            resp,
            MAX_TEXT_PREVIEW_BYTES,
            false,
            updateProgress
          );
          if (cancelled) return;
          if (exceeded) {
            setPreview({
              status: "error",
              message: `该 SVG 矢量图超过应用内预览上限（${formatBytes(totalBytes || file.bytes)}），请保存后查看`,
            });
            return;
          }
          const svgRawBlob = new Blob(chunks as BlobPart[], { type: "image/svg+xml;charset=utf-8" });
          persistIfBounded(svgRawBlob);
          await renderFromBlob(svgRawBlob, false);
          return;
        }

        if (cls.kind === "pdf") {
          const { chunks, totalBytes, exceeded } = await readResponseWithProgress(
            resp,
            MAX_PDF_MODAL_BYTES,
            false,
            updateProgress
          );
          if (cancelled) return;
          if (exceeded) {
            setPreview({
              status: "error",
              message: `该 PDF 文件超过应用内预览上限（${formatBytes(totalBytes)}），请点击右上角用系统默认应用打开`,
            });
            return;
          }
          const pdfBlob = new Blob(chunks as BlobPart[], { type: "application/pdf" });
          persistIfBounded(pdfBlob);
          await renderFromBlob(pdfBlob, false);
          return;
        }

        // markdown or code
        const { chunks, exceeded } = await readResponseWithProgress(
          resp,
          MAX_TEXT_PREVIEW_BYTES,
          true,
          updateProgress
        );
        if (cancelled) return;
        const textBlob = new Blob(chunks as BlobPart[], { type: "text/plain;charset=utf-8" });
        if (!exceeded) {
          persistIfBounded(textBlob);
        }
        await renderFromBlob(textBlob, exceeded);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setPreview({
          status: "error",
          message: err instanceof Error ? err.message : "加载文件内容时发生网络异常",
        });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      revokeActivePreviewResources();
    };
  }, [allowExternalHtml, cacheScope, cls, confirmedUntrustedHtmlKey, file, reloadNonce, revokeActivePreviewResources]);

  const handleCopyText = useCallback(
    async (text: string, label = "已复制全文") => {
      const ok = await copyTextToClipboard(text);
      if (ok) {
        setCopiedFullText(true);
        onNotify?.(label, "success");
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedFullText(false);
          copyTimerRef.current = null;
        }, 1800);
      } else {
        onNotify?.("复制失败，请手动选中复制", "error");
      }
    },
    [onNotify]
  );

  const codeLines = useMemo(() => {
    if (preview.status !== "code") return null;
    const normalized = preview.text.replace(/\r\n/g, "\n");
    const split = normalized.split("\n");
    return split;
  }, [preview]);

  if (!file || !cls) return null;

  const platform = detectPlatform();
  const externalBtnLabel =
    cls.kind === "html"
      ? platform === "web"
        ? "新标签打开"
        : "浏览器打开"
      : cls.kind === "word" || cls.kind === "excel" || cls.kind === "ppt"
        ? "默认应用打开"
        : platform === "web"
          ? "新标签打开"
          : "默认应用打开";

  const cardPrimaryOpenLabel =
    cls.kind === "word" || cls.kind === "excel" || cls.kind === "ppt"
      ? "用系统默认应用（WPS / Office）打开"
      : cls.kind === "html"
        ? "用系统浏览器全速打开"
        : "用系统默认应用打开";

  const unsupportedHint =
    cls.kind === "word" || cls.kind === "excel" || cls.kind === "ppt"
      ? "桌面与网页端暂不直接编辑 Office 排版，建议使用本机 WPS / Microsoft Office 打开以获得完整表格、图表与批注体验。"
      : cls.kind === "model3d"
        ? "三维模型文件建议使用系统 3D 查看器、Blender 或专业建模工具打开查看细节。"
        : cls.kind === "archive"
          ? "压缩包文件建议保存到下载目录后使用系统解压工具查看内部内容。"
          : "该格式暂不支持应用内直接预览，可使用系统默认应用打开或保存到本地。";

  const modalNode = (
    <div
      className="fixed inset-0 z-[65] flex flex-col overflow-hidden"
      style={{
        background: "rgb(var(--dim-color))",
        color: "var(--text-primary)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`文件预览：${file.name}`}
    >
      {/* Top Bar */}
      <header
        className="shrink-0 w-full px-2.5 sm:px-4 pb-2.5 flex items-center justify-between gap-2 z-20 box-border"
        style={{
          paddingTop: "calc(10px + var(--safe-top))",
          background: "rgba(var(--surface-elevated-rgb), 0.94)",
          backdropFilter: "blur(20px) saturate(1.4)",
          WebkitBackdropFilter: "blur(20px) saturate(1.4)",
          borderBottom: "1px solid var(--border-subtle)",
        }}
      >
        {/* Left: Back / Close */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭文件预览"
            title="关闭 (Esc)"
            className="spring-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:bg-black/8"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.72)",
              color: "var(--text-primary)",
            }}
          >
            <ArrowLeft className="w-4 h-4 sm:hidden" />
            <X className="w-4 h-4 hidden sm:block" />
          </button>

          <span
            className="hidden sm:inline-flex items-center justify-center px-2 py-0.5 rounded-lg text-[11px] font-mono font-bold shrink-0"
            style={{
              background: cls.bg,
              color: cls.color,
              border: `1px solid ${cls.border}`,
            }}
          >
            {cls.shortBadge}
          </span>

          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold truncate" title={file.name}>
              {file.name}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] opacity-75 truncate">
              <span>{cls.label}</span>
              {file.bytes > 0 && (
                <>
                  <span>·</span>
                  <span className="tabular-nums">{formatBytes(file.bytes)}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right: Source toggle (html/svg), In-app forward, Share/Reveal external, External open, Save, More */}
        <div className="flex items-center gap-1.5 shrink-0">
          {(preview.status === "html" || preview.status === "svg" || preview.status === "markdown") && (
            <button
              type="button"
              onClick={() => setShowRichSource((v) => !v)}
              title={showRichSource ? "返回渲染预览" : "查看源码"}
              className="spring-btn h-8 px-2.5 sm:px-3 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.85)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              {showRichSource ? <Eye className="w-3.5 h-3.5 shrink-0" /> : <Code2 className="w-3.5 h-3.5 shrink-0" />}
              <span className="hidden sm:inline">{showRichSource ? "预览" : "源码"}</span>
            </button>
          )}
          {preview.status === "svg" && !showRichSource && preview.svgBlobUrl && (
            <button
              type="button"
              onClick={() => setSvgBgLight((v) => !v)}
              title="切换浅/深底色"
              className="spring-btn w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.85)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <SunMoon className="w-3.5 h-3.5" />
            </button>
          )}
          {onForwardInApp && (
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => onForwardInApp(file)}
              title="转发给猫猫连线其他对话或文件传输助手"
              aria-label="转发到其他对话"
              className="spring-btn h-8 px-2.5 sm:px-3 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              style={{
                background: "rgba(18, 184, 134, 0.16)",
                border: "1px solid rgba(18, 184, 134, 0.34)",
                color: "var(--ok)",
              }}
            >
              <Forward className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">转发</span>
            </button>
          )}
          {onShareOrReveal && (
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => onShareOrReveal(file)}
              title={
                platform === "android"
                  ? "转发分享到微信 / QQ 等外部应用"
                  : platform === "tauri"
                    ? "保存并打开文件所在位置（便于发给 QQ / 微信）"
                    : "分享或保存文件"
              }
              aria-label={platform === "tauri" ? "打开文件位置" : "分享到外部应用"}
              className="spring-btn h-8 px-2.5 sm:px-3 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              style={{
                background: "rgba(245, 158, 11, 0.16)",
                border: "1px solid rgba(245, 158, 11, 0.34)",
                color: "#d97706",
              }}
            >
              {busyAction === "share" ? (
                <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
              ) : platform === "tauri" ? (
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Share2 className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">
                {platform === "tauri" ? "打开位置" : "分享外部"}
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => onOpenExternal(file)}
            title={cardPrimaryOpenLabel}
            className="spring-btn h-8 px-2.5 sm:px-3 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {busyAction === "external" ? (
              <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
            ) : (
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="hidden sm:inline">
              {busyAction === "external" ? "准备中..." : externalBtnLabel}
            </span>
          </button>

          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => onSaveToDevice(file)}
            title="保存到下载目录"
            className="spring-btn h-8 px-2.5 sm:px-3 rounded-full text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.85)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          >
            {busyAction === "save" ? (
              <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="hidden sm:inline">
              {busyAction === "save" ? "保存中..." : "保存"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onOpenMenu(file)}
            aria-label="更多文件操作"
            title="更多操作"
            className="spring-btn w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.85)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Preview Stage */}
      <div
        className="relative flex-1 min-h-0 w-full overflow-hidden flex flex-col"
        style={{ paddingBottom: "var(--safe-bottom)" }}
      >
        {preview.status === "loading" && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div
              className="w-16 h-16 rounded-3xl flex items-center justify-center shadow-sm"
              style={{
                background: cls.bg,
                color: cls.color,
                border: `1px solid ${cls.border}`,
              }}
            >
              <Loader2 className="w-7 h-7 animate-spin" />
            </div>
            <div className="space-y-1.5 w-full max-w-[300px]">
              <div className="text-[13.5px] font-semibold">
                正在加载 {cls.label} 预览...
              </div>
              <div className="h-2 rounded-full bg-black/10 overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-200"
                  style={{
                    width: `${Math.min(100, Math.max(4, preview.percent))}%`,
                    background: "linear-gradient(90deg, var(--accent) 0%, #38bdf8 100%)",
                  }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] opacity-75 tabular-nums">
                <span>{preview.percent}%</span>
                <span>
                  {preview.loadedBytes > 0
                    ? preview.totalBytes > 0
                      ? `${formatBytes(preview.loadedBytes)} / ${formatBytes(preview.totalBytes)}`
                      : formatBytes(preview.loadedBytes)
                    : "连接通道中..."}
                </span>
              </div>
            </div>
          </div>
        )}

        {preview.status === "html_untrusted_confirm" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[26px] p-6 sm:p-8 max-w-[460px] w-full text-center space-y-4">
              <div
                className="w-16 h-16 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: "rgba(16, 185, 129, 0.14)",
                  color: "var(--ok)",
                  border: "1px solid rgba(16, 185, 129, 0.34)",
                }}
              >
                <ShieldCheck className="w-8 h-8" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-[15.5px] font-bold break-all">{file.name}</h2>
                <p
                  className="text-[12.5px] leading-relaxed pt-1 m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  该交互网页来自外部好友。预览将在严格离线隔离沙盒中运行（默认拦截外部网络请求且无法访问你的账号与聊天数据）。
                </p>
              </div>
              <div className="flex flex-col gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setConfirmedUntrustedHtmlKey(file.key)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>在离线隔离沙盒中预览</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSaveToDevice(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-2 cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.8)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <Download className="w-4 h-4 shrink-0" />
                  <span>仅保存到下载目录</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "android_html_fallback" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[26px] p-6 sm:p-8 max-w-[440px] w-full text-center space-y-4">
              <div
                className="w-16 h-16 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: cls.bg,
                  color: cls.color,
                  border: `1px solid ${cls.border}`,
                }}
              >
                {renderLargeIcon(cls)}
              </div>
              <div className="space-y-1.5">
                <h2 className="text-[15.5px] font-bold break-all">{file.name}</h2>
                <p
                  className="text-[12.5px] leading-relaxed m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  为确保零桥沙盒安全隔离，手机端交互网页将交由独立原生零桥查看器或系统浏览器打开。
                </p>
              </div>
              <div className="flex flex-col gap-2 pt-1">
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onOpenExternal(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <ExternalLink className="w-4 h-4 shrink-0" />
                  <span>使用浏览器打开</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onSaveToDevice(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.8)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <Download className="w-4 h-4 shrink-0" />
                  <span>保存到下载目录</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "html" && !showRichSource && preview.externalHosts.length > 0 && !allowExternalHtml && (
          <div
            className="shrink-0 px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap min-w-0 max-w-full text-[11.5px] border-b border-[var(--border-subtle)]"
            style={{ background: "rgba(245, 158, 11, 0.14)", color: "var(--warn)" }}
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                离线沙盒已拦截外链资源（{preview.externalHosts.slice(0, 2).join(", ")}）
              </span>
            </span>
            <button
              type="button"
              onClick={() => setAllowExternalHtml(true)}
              className="px-2.5 py-0.5 rounded-full font-semibold cursor-pointer shrink-0"
              style={{ background: "rgba(245, 158, 11, 0.24)", color: "var(--text-primary)" }}
            >
              允许外部脚本重载
            </button>
          </div>
        )}

        {preview.status === "html" && !showRichSource && (
          <iframe
            key={preview.previewUrl}
            title={file.name}
            src={preview.previewUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            className="w-full h-full flex-1 border-0 bg-white"
          />
        )}

        {preview.status === "html" && showRichSource && (
          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5">
            <div className="max-w-4xl mx-auto space-y-3">
              <div
                className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl text-[11.5px] flex-wrap"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.82)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <span style={{ color: "var(--text-secondary)" }}>
                  HTML 源码查看 · {formatBytes(preview.loadedBytes)}
                  {rawHtmlSourceRef.current.length > 200_000 ? "（预览已截断至前 20 万字，复制可得全文）" : ""}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(rawHtmlSourceRef.current, "已复制 HTML 源码")}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  {copiedFullText ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedFullText ? "已复制" : "复制全文"}</span>
                </button>
              </div>
              <pre
                className="m-0 p-4 rounded-2xl font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] selectable-text"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.90)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {rawHtmlSourceRef.current.slice(0, 200_000)}
              </pre>
            </div>
          </div>
        )}

        {preview.status === "svg" && !showRichSource && preview.svgBlobUrl && (
          <div
            role="button"
            tabIndex={0}
            onClick={() => setSvgZoomOpen(true)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setSvgZoomOpen(true);
              }
            }}
            title="点击全屏手势缩放查看（支持双指缩放与单指拖动）"
            className="flex-1 overflow-auto p-6 flex flex-col items-center justify-center gap-3 cursor-zoom-in"
            style={{ background: svgBgLight ? "#f8fafc" : "#0f172a" }}
          >
            <img
              src={preview.svgBlobUrl}
              alt={file.name}
              draggable={false}
              className="block max-w-full max-h-full w-auto h-auto object-contain select-none"
            />
            <span
              className="px-3 py-1 rounded-full text-[11px] opacity-75"
              style={{
                background: svgBgLight ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.12)",
                color: svgBgLight ? "#0f172a" : "#f8fafc",
              }}
            >
              点击全屏手势缩放与拖动
            </span>
          </div>
        )}

        {svgZoomOpen && preview.status === "svg" && preview.svgBlobUrl && (
          <VectorZoomModal
            title={file.name}
            svgMarkup={sanitizeSvgMarkup(preview.rawSvg)}
            surfaceTone={svgBgLight ? "light" : "dark"}
            onClose={() => setSvgZoomOpen(false)}
          />
        )}

        {preview.status === "svg" && (showRichSource || !preview.svgBlobUrl) && (
          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5">
            <div className="max-w-4xl mx-auto space-y-3">
              <div
                className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl text-[11.5px] flex-wrap"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.82)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <span style={{ color: "var(--text-secondary)" }}>
                  {preview.svgBlobUrl ? "SVG 源码查看" : "该 SVG 含受限元素或超限，已安全切至源码视图"}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(preview.rawSvg, "已复制 SVG 源码")}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  {copiedFullText ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedFullText ? "已复制" : "复制全文"}</span>
                </button>
              </div>
              <pre
                className="m-0 p-4 rounded-2xl font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] selectable-text"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.90)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {preview.rawSvg.slice(0, 200_000)}
              </pre>
            </div>
          </div>
        )}

        {preview.status === "html_too_large" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[26px] p-6 sm:p-8 max-w-[460px] w-full text-center space-y-4">
              <div
                className="w-16 h-16 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: cls.bg,
                  color: cls.color,
                  border: `1px solid ${cls.border}`,
                }}
              >
                {renderLargeIcon(cls)}
              </div>
              <div className="space-y-1.5">
                <h2 className="text-[15.5px] font-bold break-all">{file.name}</h2>
                <div className="text-[12px] opacity-75 tabular-nums">
                  {cls.label} · {formatBytes(preview.bytes)}
                </div>
                <p
                  className="text-[12.5px] leading-relaxed pt-1 m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  该交互网页体积超过 25 MB，为避免内置视图内存占用过高或卡顿，推荐一键使用系统浏览器全速打开。
                </p>
              </div>
              <div className="flex flex-col gap-2 pt-1">
                {onForwardInApp && (
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onForwardInApp(file)}
                    className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                    style={{
                      background: "rgba(18, 184, 134, 0.16)",
                      border: "1px solid rgba(18, 184, 134, 0.34)",
                      color: "var(--ok)",
                    }}
                  >
                    <Forward className="w-4 h-4 shrink-0" />
                    <span>转发到猫猫连线其他对话</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onOpenExternal(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  {busyAction === "external" ? (
                    <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
                  ) : (
                    <ExternalLink className="w-4 h-4 shrink-0" />
                  )}
                  <span>{busyAction === "external" ? "正在拉取文件..." : "立即用系统浏览器打开"}</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onSaveToDevice(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.8)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  {busyAction === "save" ? (
                    <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4 shrink-0" />
                  )}
                  <span>{busyAction === "save" ? "正在保存..." : "保存到下载目录"}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "markdown" && (
          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5">
            <div className="max-w-3xl mx-auto space-y-3">
              <div
                className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl text-[11.5px] flex-wrap"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.82)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <span style={{ color: "var(--text-secondary)" }}>
                  {showRichSource ? "Markdown 源码查看" : "Markdown 排版预览"}
                  {preview.truncated ? "（文件超过 4 MB，已展示前段内容）" : ""}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(preview.text, "已复制 Markdown 全文")}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-medium cursor-pointer"
                  style={{
                    background: "var(--accent-soft)",
                    color: "var(--accent-strong)",
                  }}
                >
                  {copiedFullText ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedFullText ? "已复制" : "复制全文"}</span>
                </button>
              </div>

              {showRichSource ? (
                <pre
                  className="m-0 p-4 sm:p-5 rounded-[22px] font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] selectable-text"
                  style={{
                    background: "rgba(var(--surface-elevated-rgb), 0.90)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  {preview.text}
                </pre>
              ) : (
                <div
                  className="glass-panel rounded-[22px] p-5 sm:p-7 text-[14px] leading-relaxed"
                  style={{ background: "rgba(var(--surface-elevated-rgb), 0.90)" }}
                >
                  <MarkdownMessage content={preview.text} />
                </div>
              )}
            </div>
          </div>
        )}

        {preview.status === "android_pdf_fallback" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[26px] p-6 sm:p-8 max-w-[440px] w-full text-center space-y-4">
              <div
                className="w-16 h-16 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: cls.bg,
                  color: cls.color,
                  border: `1px solid ${cls.border}`,
                }}
              >
                {renderLargeIcon(cls)}
              </div>
              <div className="space-y-1.5">
                <h2 className="text-[15.5px] font-bold break-all">{file.name}</h2>
                <p
                  className="text-[12.5px] leading-relaxed m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  当前客户端内核不支持网页视图内嵌 PDF，请使用本机阅读器（WPS / PDF 阅读器）打开，或升级到最新完整安装包以体验原生内置 PDF 翻页预览。
                </p>
              </div>
              <div className="flex flex-col gap-2 pt-1">
                {onForwardInApp && (
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onForwardInApp(file)}
                    className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                    style={{
                      background: "rgba(18, 184, 134, 0.16)",
                      border: "1px solid rgba(18, 184, 134, 0.34)",
                      color: "var(--ok)",
                    }}
                  >
                    <Forward className="w-4 h-4 shrink-0" />
                    <span>转发到猫猫连线其他对话</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onOpenExternal(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <ExternalLink className="w-4 h-4 shrink-0" />
                  <span>使用其他应用打开</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => onSaveToDevice(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.8)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <Download className="w-4 h-4 shrink-0" />
                  <span>保存到手机下载目录</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "pdf" && (
          <iframe
            title={file.name}
            src={preview.blobUrl}
            className="w-full h-full flex-1 border-0 bg-neutral-900"
          />
        )}

        {preview.status === "code" && (
          <div className="flex-1 min-h-0 flex flex-col">
            <div
              className="shrink-0 px-3 sm:px-5 py-2 flex items-center justify-between gap-2 flex-wrap min-w-0 max-w-full text-[11.5px]"
              style={{
                background: "rgba(var(--surface-elevated-rgb), 0.84)",
                borderBottom: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="px-2 py-0.5 rounded-md font-mono font-semibold"
                  style={{ background: cls.bg, color: cls.color }}
                >
                  {cls.ext ? `.${cls.ext}` : "TEXT"}
                </span>
                <span className="opacity-75 tabular-nums">
                  {codeLines ? `${codeLines.length} 行` : ""}
                </span>
                {preview.truncated && (
                  <span style={{ color: "var(--warn)" }}>
                    已截取前 4 MB，完整查看请用外部应用打开
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setWordWrap((v) => !v)}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full cursor-pointer font-medium"
                  style={{
                    background: wordWrap
                      ? "var(--accent-soft)"
                      : "rgba(var(--surface-muted-rgb), 0.72)",
                    color: wordWrap ? "var(--accent-strong)" : "var(--text-secondary)",
                  }}
                >
                  <WrapText className="w-3.5 h-3.5" />
                  <span>{wordWrap ? "自动换行：开" : "自动换行：关"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyText(preview.text, "已复制文件全部内容")}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full cursor-pointer font-medium"
                  style={{
                    background: "var(--accent)",
                    color: "var(--accent-text)",
                  }}
                >
                  {copiedFullText ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedFullText ? "已复制全文" : "复制全文"}</span>
                </button>
              </div>
            </div>

            <div
              className="flex-1 min-h-0 overflow-auto p-3 sm:p-5 selectable-text"
              style={{
                background: "rgba(12, 18, 30, 0.94)",
                color: "#e6f1ff",
              }}
            >
              {codeLines &&
              codeLines.length <= MAX_LINE_NUMBER_LINES &&
              preview.text.length <= MAX_LINE_NUMBER_CHARS ? (
                <pre
                  className={`m-0 font-mono text-[12.5px] leading-relaxed ${
                    wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                  }`}
                >
                  {codeLines.map((line, i) => (
                    <div key={i} className="flex items-start gap-3">
                      <span
                        className="select-none shrink-0 text-right opacity-40 tabular-nums"
                        style={{ minWidth: `${Math.max(2, String(codeLines.length).length)}ch` }}
                      >
                        {i + 1}
                      </span>
                      <span className="flex-1 min-w-0">{line || " "}</span>
                    </div>
                  ))}
                </pre>
              ) : (
                <pre
                  className={`m-0 font-mono text-[12.5px] leading-relaxed ${
                    wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                  }`}
                >
                  <code>{preview.text}</code>
                </pre>
              )}
            </div>
          </div>
        )}

        {preview.status === "audio" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[28px] p-6 sm:p-8 max-w-[480px] w-full text-center space-y-5 shadow-2xl">
              <div
                className="w-20 h-20 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: cls.bg,
                  color: cls.color,
                  border: `1px solid ${cls.border}`,
                }}
              >
                {renderLargeIcon(cls)}
              </div>

              <div className="space-y-1.5">
                <h2 className="text-[16px] font-bold leading-snug break-all">{file.name}</h2>
                <div className="flex items-center justify-center gap-2 text-[12px]">
                  <span
                    className="px-2 py-0.5 rounded-full font-semibold"
                    style={{ background: cls.bg, color: cls.color }}
                  >
                    {cls.label}
                  </span>
                  {file.bytes > 0 && (
                    <span className="opacity-75 tabular-nums">{formatBytes(file.bytes)}</span>
                  )}
                </div>
              </div>

              <div
                className="rounded-2xl p-3"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.65)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <audio
                  controls
                  preload="metadata"
                  src={preview.audioUrl}
                  className="w-full"
                />
              </div>

              <div className="flex flex-col gap-2.5 pt-1">
                {onShareOrReveal && (
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onShareOrReveal(file)}
                    className="spring-btn w-full py-3 px-4 rounded-2xl text-[13.5px] font-semibold flex items-center justify-center gap-2 cursor-pointer shadow-sm disabled:opacity-60"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    {platform === "tauri" ? (
                      <FolderOpen className="w-4 h-4 shrink-0" />
                    ) : (
                      <Share2 className="w-4 h-4 shrink-0" />
                    )}
                    <span>
                      {platform === "android"
                        ? "分享到微信 / QQ 等外部应用"
                        : platform === "tauri"
                          ? "保存并打开文件位置（发给外部应用）"
                          : "分享或保存此音频"}
                    </span>
                  </button>
                )}

                {onForwardInApp && (
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onForwardInApp(file)}
                    className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                    style={{
                      background: "rgba(18, 184, 134, 0.16)",
                      border: "1px solid rgba(18, 184, 134, 0.34)",
                      color: "var(--ok)",
                    }}
                  >
                    <Forward className="w-4 h-4 shrink-0" />
                    <span>转发到猫猫连线其他对话</span>
                  </button>
                )}

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onOpenExternal(file)}
                    className="spring-btn py-2.5 px-3 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                    style={{
                      background: "rgba(var(--surface-muted-rgb), 0.85)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{platform === "tauri" ? "默认播放器" : "其他应用"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onSaveToDevice(file)}
                    className="spring-btn py-2.5 px-3 rounded-2xl text-[12.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                    style={{
                      background: "rgba(var(--surface-muted-rgb), 0.85)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <Download className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">保存本地</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void handleCopyText(file.name, "已复制文件名")}
                  className="spring-btn w-full py-2 px-4 rounded-2xl text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer opacity-80 hover:opacity-100"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                  <span>复制文件名</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "video" && (
          <div className="flex-1 overflow-y-auto flex flex-col items-center justify-center p-3 sm:p-5 gap-3.5">
            <div className="w-full max-w-[960px] flex flex-col items-center gap-3">
              {videoLoadFailed ? (
                <div className="glass-panel rounded-[26px] p-6 sm:p-8 max-w-[460px] w-full text-center space-y-4 shadow-2xl">
                  <div
                    className="w-16 h-16 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                    style={{
                      background: cls.bg,
                      color: cls.color,
                      border: `1px solid ${cls.border}`,
                    }}
                  >
                    {renderLargeIcon(cls)}
                  </div>
                  <div className="space-y-1.5">
                    <h2 className="text-[15.5px] font-bold leading-snug break-all">{file.name}</h2>
                    <p
                      className="text-[12.5px] leading-relaxed m-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      当前内置播放器未能直接解码该视频（可能为特殊编码、链接失效或需要外部播放器），可一键用系统默认播放器打开或保存到本地。
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setVideoLoadFailed(false);
                        setReloadNonce((n) => n + 1);
                      }}
                      className="spring-btn w-full sm:w-auto px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-muted-rgb), 0.85)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>重试播放</span>
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={() => onOpenExternal(file)}
                      className="spring-btn w-full sm:w-auto px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>{platform === "tauri" ? "用默认播放器打开" : "用其他应用播放"}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className="w-full rounded-[22px] overflow-hidden shadow-2xl flex items-center justify-center bg-black"
                  style={{ border: "1px solid rgba(255, 255, 255, 0.14)" }}
                >
                  <video
                    key={`${preview.videoUrl}#${reloadNonce}`}
                    src={preview.videoUrl}
                    controls
                    playsInline
                    preload="metadata"
                    onLoadedMetadata={() => setVideoLoadFailed(false)}
                    onError={() => setVideoLoadFailed(true)}
                    className="w-full max-h-[68vh] object-contain bg-black"
                  />
                </div>
              )}

              {!videoLoadFailed && (
                <div
                  className="glass-panel rounded-2xl px-3.5 py-2.5 w-full flex items-center justify-between gap-2.5 flex-wrap"
                  style={{ border: "1px solid var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2 min-w-[140px] flex-1">
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
                      style={{ background: cls.bg, color: cls.color }}
                    >
                      {cls.shortBadge}
                    </span>
                    <span className="text-[12.5px] font-semibold truncate">{file.name}</span>
                    {file.bytes > 0 && (
                      <span className="text-[11.5px] opacity-70 tabular-nums shrink-0">
                        {formatBytes(file.bytes)}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
                    {onForwardInApp && (
                      <button
                        type="button"
                        disabled={Boolean(busyAction)}
                        onClick={() => onForwardInApp(file)}
                        className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                        style={{
                          background: "rgba(18, 184, 134, 0.16)",
                          border: "1px solid rgba(18, 184, 134, 0.34)",
                          color: "var(--ok)",
                        }}
                      >
                        <Forward className="w-3.5 h-3.5 shrink-0" />
                        <span>转发</span>
                      </button>
                    )}
                    {onShareOrReveal && (
                      <button
                        type="button"
                        disabled={Boolean(busyAction)}
                        onClick={() => onShareOrReveal(file)}
                        className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                        style={{
                          background: "rgba(var(--surface-muted-rgb), 0.85)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                      >
                        {platform === "tauri" ? (
                          <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Share2 className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{platform === "tauri" ? "定位文件" : "分享"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={() => onOpenExternal(file)}
                      className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      style={{
                        background: "rgba(var(--surface-muted-rgb), 0.85)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      <span>{platform === "tauri" ? "默认播放器" : "外部播放"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={() => onSaveToDevice(file)}
                      className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      <Download className="w-3.5 h-3.5 shrink-0" />
                      <span>保存</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {preview.status === "unsupported" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[28px] p-6 sm:p-8 max-w-[460px] w-full text-center space-y-5 shadow-2xl">
              <div
                className="w-20 h-20 mx-auto rounded-3xl flex items-center justify-center shadow-sm"
                style={{
                  background: cls.bg,
                  color: cls.color,
                  border: `1px solid ${cls.border}`,
                }}
              >
                {renderLargeIcon(cls)}
              </div>

              <div className="space-y-1.5">
                <h2 className="text-[16px] font-bold leading-snug break-all">{file.name}</h2>
                <div className="flex items-center justify-center gap-2 text-[12px]">
                  <span
                    className="px-2 py-0.5 rounded-full font-semibold"
                    style={{ background: cls.bg, color: cls.color }}
                  >
                    {cls.label}
                  </span>
                  {file.bytes > 0 && (
                    <span className="opacity-75 tabular-nums">{formatBytes(file.bytes)}</span>
                  )}
                </div>
                <p
                  className="text-[12.5px] leading-relaxed pt-1.5 m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {unsupportedHint}
                </p>
              </div>

              <div className="flex flex-col gap-2.5 pt-1">
                {onForwardInApp && (
                  <button
                    type="button"
                    onClick={() => onForwardInApp(file)}
                    className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer"
                    style={{
                      background: "rgba(18, 184, 134, 0.16)",
                      border: "1px solid rgba(18, 184, 134, 0.34)",
                      color: "var(--ok)",
                    }}
                  >
                    <Forward className="w-4 h-4 shrink-0" />
                    <span>转发到猫猫连线其他对话</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onOpenExternal(file)}
                  className="spring-btn w-full py-3 px-4 rounded-2xl text-[13.5px] font-semibold flex items-center justify-center gap-2 cursor-pointer shadow-sm"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <ExternalLink className="w-4 h-4 shrink-0" />
                  <span>{cardPrimaryOpenLabel}</span>
                </button>

                <button
                  type="button"
                  onClick={() => onSaveToDevice(file)}
                  className="spring-btn w-full py-2.5 px-4 rounded-2xl text-[13px] font-medium flex items-center justify-center gap-2 cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.85)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <Download className="w-4 h-4 shrink-0" />
                  <span>保存到下载目录</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyText(file.name, "已复制文件名")}
                  className="spring-btn w-full py-2 px-4 rounded-2xl text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer opacity-80 hover:opacity-100"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                  <span>复制文件名</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {preview.status === "error" && (
          <div className="flex-1 overflow-y-auto flex items-center justify-center p-5">
            <div className="glass-panel rounded-[26px] p-6 max-w-[420px] w-full text-center space-y-4">
              <div
                className="w-14 h-14 mx-auto rounded-2xl flex items-center justify-center"
                style={{
                  background: "rgba(229, 72, 77, 0.14)",
                  color: "var(--danger)",
                }}
              >
                <AlertCircle className="w-7 h-7" />
              </div>
              <div className="space-y-1">
                <div className="text-[14.5px] font-semibold">预览加载未完成</div>
                <div
                  className="text-[12.5px] leading-relaxed break-words"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {preview.message}
                </div>
              </div>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1 flex-wrap">
                {onForwardInApp && (
                  <button
                    type="button"
                    onClick={() => onForwardInApp(file)}
                    className="spring-btn w-full sm:w-auto px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                    style={{
                      background: "rgba(18, 184, 134, 0.16)",
                      border: "1px solid rgba(18, 184, 134, 0.34)",
                      color: "var(--ok)",
                    }}
                  >
                    <Forward className="w-3.5 h-3.5" />
                    <span>转发给其他对话</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="spring-btn w-full sm:w-auto px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>重新加载</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenExternal(file)}
                  className="spring-btn w-full sm:w-auto px-4 py-2 rounded-full text-[12.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.85)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{cls.kind === "html" ? externalBtnLabel : "用外部应用打开"}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
