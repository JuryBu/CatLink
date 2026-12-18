import {
  AlertTriangle,
  Box,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Hand,
  Loader2,
  Maximize2,
  Play,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  createHtmlPreviewSource,
  decodeHtmlChunks,
  isDesktopTauriRuntime,
  revokeDesktopHtmlPreview,
} from "../../api/desktopPreview";
import {
  copyTextToClipboard,
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../../api/platform";
import type { AgentHtmlWidgetBlock } from "../../utils/agentBlocks";
import type { FileAttachmentDescriptor } from "../../utils/fileAttachment";
import { prepareSandboxedWidgetHtml } from "../../utils/richMediaSanitizer";

export interface HtmlWidgetBlockCardProps {
  block: AgentHtmlWidgetBlock;
  resolveFileUrl?: (fileId: string, variant?: "original" | "thumb") => string;
  resolveGatewayUrl?: (rawPath: string) => string | null;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
}

const MAX_INLINE_ACTIVE_SLOTS = 2;
const MAX_FETCH_HTML_BYTES = 25 * 1024 * 1024;
const SOURCE_PREVIEW_CHAR_LIMIT = 12_000;

interface ActiveSlotEntry {
  slotKey: string;
  deactivate: () => void;
}

/** Global LRU pool so multiple inline HTML/3D widgets never exhaust WebView memory or Tauri preview slots */
const activeInlineSlots: ActiveSlotEntry[] = [];

function claimInlineSlot(slotKey: string, deactivate: () => void): void {
  const existingIdx = activeInlineSlots.findIndex((s) => s.slotKey === slotKey);
  if (existingIdx >= 0) {
    activeInlineSlots.splice(existingIdx, 1);
  }
  activeInlineSlots.push({ slotKey, deactivate });
  while (activeInlineSlots.length > MAX_INLINE_ACTIVE_SLOTS) {
    const evicted = activeInlineSlots.shift();
    if (evicted && evicted.slotKey !== slotKey) {
      evicted.deactivate();
    }
  }
}

function releaseInlineSlot(slotKey: string): void {
  const idx = activeInlineSlots.findIndex((s) => s.slotKey === slotKey);
  if (idx >= 0) {
    activeInlineSlots.splice(idx, 1);
  }
}

async function fetchHtmlStreamBounded(
  url: string,
  signal: AbortSignal,
  maxBytes: number
): Promise<string> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`拉取交互网页失败（HTTP ${resp.status}）`);
  }
  const contentLen = Number(resp.headers.get("content-length") || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error("交互网页体积超过 25 MB，请改用附件菜单下载或浏览器打开");
  }

  if (!resp.body || typeof resp.body.getReader !== "function") {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error("交互网页体积超过 25 MB，请改用附件菜单下载或浏览器打开");
    }
    return decodeHtmlChunks([new Uint8Array(buf)]).html;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (loaded + value.byteLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new Error("交互网页体积超过 25 MB，请改用附件菜单下载或浏览器打开");
      }
      chunks.push(value);
      loaded += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return decodeHtmlChunks(chunks).html;
}

type WidgetLoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; url: string; externalHosts: string[] }
  | { status: "error"; message: string };

type SourceLoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; html: string }
  | { status: "error"; message: string };

export function HtmlWidgetBlockCard({
  block,
  resolveFileUrl,
  resolveGatewayUrl,
  onOpenFile,
}: HtmlWidgetBlockCardProps): JSX.Element {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const slotKey = `hw_${uid}_${block.id}`;
  const resizeToken = `clw_${uid}`;
  const isAndroidRuntime = detectPlatform() === "android";

  // Hard security invariant: Android main WebView mounts `CatLinkAndroid` JS bridge which Chromium
  // exposes to all child iframes regardless of `sandbox`. Never auto-mount inline iframes on Android;
  // instead launch the dedicated zero-JS-bridge native `AttachmentViewerActivity`.
  const [active, setActive] = useState<boolean>(
    !isAndroidRuntime && Boolean(block.auto_preview && block.html && !block.missing_content_hint)
  );
  const [fullscreen, setFullscreen] = useState<boolean>(false);
  const [showSource, setShowSource] = useState<boolean>(false);
  const [allowExternal, setAllowExternal] = useState<boolean>(false);
  const [lockInlineTouch, setLockInlineTouch] = useState<boolean>(false);
  const [copiedSource, setCopiedSource] = useState<boolean>(false);
  const [androidLaunching, setAndroidLaunching] = useState<boolean>(false);
  const [androidError, setAndroidError] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState<number>(block.height_px ?? 360);
  const [loadState, setLoadState] = useState<WidgetLoadState>({ status: "idle" });
  const [sourceState, setSourceState] = useState<SourceLoadState>({ status: "idle" });
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const activeDesktopIdRef = useRef<string | null>(null);
  const cachedRawHtmlRef = useRef<string | null>(block.html ?? null);
  const wasActiveBeforeFullscreenRef = useRef<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (block.html) {
      cachedRawHtmlRef.current = block.html;
    }
  }, [block.html]);

  const resolveWidgetFetchUrl = useCallback((): string => {
    if (block.file_id && resolveFileUrl) {
      return resolveFileUrl(block.file_id, "original") || "";
    }
    const rawAttach = (block.attachment_url || "").trim();
    if (!rawAttach) return "";
    if (resolveGatewayUrl) {
      return resolveGatewayUrl(rawAttach) || "";
    }
    if (rawAttach.startsWith("/api/v1/") && detectPlatform() === "web") {
      return rawAttach;
    }
    return "";
  }, [block.attachment_url, block.file_id, resolveFileUrl, resolveGatewayUrl]);

  const cleanupPreviewHandles = useCallback(() => {
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
    if (activeDesktopIdRef.current) {
      const id = activeDesktopIdRef.current;
      activeDesktopIdRef.current = null;
      void revokeDesktopHtmlPreview(id);
    }
  }, []);

  const collapseWidget = useCallback(() => {
    setActive(false);
    setFullscreen(false);
    setLockInlineTouch(false);
    if (!block.html) {
      cachedRawHtmlRef.current = null;
    }
  }, [block.html]);

  const closeFullscreen = useCallback(() => {
    setFullscreen(false);
    if (!wasActiveBeforeFullscreenRef.current) {
      setActive(false);
      if (!block.html) {
        cachedRawHtmlRef.current = null;
      }
    }
  }, [block.html]);

  // Register/release global LRU slot whenever inline preview activates on Desktop/Web
  useEffect(() => {
    if (!isAndroidRuntime && active && !fullscreen) {
      claimInlineSlot(slotKey, collapseWidget);
      return () => releaseInlineSlot(slotKey);
    }
    releaseInlineSlot(slotKey);
    return undefined;
  }, [active, collapseWidget, fullscreen, isAndroidRuntime, slotKey]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      releaseInlineSlot(slotKey);
      cleanupPreviewHandles();
      if (!block.html) {
        cachedRawHtmlRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [block.html, cleanupPreviewHandles, slotKey]);

  // Escape & back key for fullscreen modal
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(60)) return;
      e.preventDefault();
      e.stopPropagation();
      closeFullscreen();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregister = registerCatLinkBackHandler(() => {
      closeFullscreen();
      return true;
    }, 60);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregister();
    };
  }, [closeFullscreen, fullscreen]);

  // Verified auto-resize listener from sandboxed iframe
  useEffect(() => {
    if (isAndroidRuntime || !active || fullscreen) return;
    const onMessage = (e: MessageEvent) => {
      if (!iframeRef.current || e.source !== iframeRef.current.contentWindow) return;
      const data = e.data;
      if (!data || typeof data !== "object") return;
      if (data.type !== "catlink_widget_resize" || data.token !== resizeToken) return;
      const h = Number(data.height);
      if (Number.isFinite(h) && h >= 120) {
        setFrameHeight(Math.max(140, Math.min(540, Math.round(h))));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [active, fullscreen, isAndroidRuntime, resizeToken]);

  const shouldRenderIframe = !isAndroidRuntime && (active || fullscreen) && !showSource;

  // Desktop / Web sandboxed iframe loader (never triggered by source-only view or Android)
  useEffect(() => {
    if (!shouldRenderIframe || block.missing_content_hint) {
      cleanupPreviewHandles();
      if (!shouldRenderIframe) {
        setLoadState({ status: "idle" });
      }
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const run = async () => {
      cleanupPreviewHandles();
      setLoadState({ status: "loading" });

      try {
        let rawHtml = cachedRawHtmlRef.current || block.html || "";
        if (!rawHtml) {
          const url = resolveWidgetFetchUrl();
          if (!url) {
            throw new Error("未提供内联 HTML 内容或有效附件下载地址");
          }
          rawHtml = await fetchHtmlStreamBounded(url, controller.signal, MAX_FETCH_HTML_BYTES);
          cachedRawHtmlRef.current = rawHtml;
        }

        if (cancelled) return;
        const themeMode =
          typeof document !== "undefined" &&
          document.documentElement.dataset.theme &&
          document.documentElement.dataset.theme !== "light"
            ? "dark"
            : "light";

        const prepared = prepareSandboxedWidgetHtml(rawHtml, {
          resizeToken,
          allowExternalResources: allowExternal,
          themeMode,
        });

        const bytes = new TextEncoder().encode(prepared.html);
        const source = await createHtmlPreviewSource({
          chunks: [bytes],
          filename: block.filename || `${block.title}.html`,
          isTauriDesktop: isDesktopTauriRuntime(),
          allowExternalHttps: allowExternal,
          isCancelled: () => cancelled,
        });

        if (cancelled || !source) return;
        if (source.kind === "error") {
          throw new Error(source.message);
        }

        if (source.mode === "tauri-protocol") {
          activeDesktopIdRef.current = source.desktopPreviewId;
        } else {
          activeBlobUrlRef.current = source.url;
        }

        setLoadState({
          status: "ready",
          url: source.url,
          externalHosts: prepared.externalHosts,
        });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadState({
          status: "error",
          message: err instanceof Error && err.message ? err.message : "交互画布初始化失败",
        });
      }
    };

    void run();
    return () => {
      cancelled = true;
      controller.abort();
      cleanupPreviewHandles();
    };
  }, [
    allowExternal,
    block.filename,
    block.html,
    block.missing_content_hint,
    block.title,
    cleanupPreviewHandles,
    reloadNonce,
    resizeToken,
    resolveWidgetFetchUrl,
    shouldRenderIframe,
  ]);

  // Lightweight source loader (never creates Tauri preview slots or Blob URLs)
  useEffect(() => {
    if (!showSource || block.missing_content_hint) return;
    const cached = cachedRawHtmlRef.current || block.html || "";
    if (cached) {
      setSourceState({ status: "ready", html: cached });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setSourceState({ status: "loading" });

    void (async () => {
      try {
        const url = resolveWidgetFetchUrl();
        if (!url) {
          throw new Error("未提供内联 HTML 内容或有效附件下载地址");
        }
        const rawHtml = await fetchHtmlStreamBounded(url, controller.signal, MAX_FETCH_HTML_BYTES);
        if (cancelled) return;
        cachedRawHtmlRef.current = rawHtml;
        setSourceState({ status: "ready", html: rawHtml });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setSourceState({
          status: "error",
          message: err instanceof Error && err.message ? err.message : "加载 HTML 源码失败",
        });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [block.html, block.missing_content_hint, resolveWidgetFetchUrl, showSource]);

  const openAndroidNativeZeroBridge = useCallback(async () => {
    setAndroidError(null);
    const filename = block.filename || `${block.title.replace(/[\\/:*?"<>|]/g, "_") || "widget"}.html`;

    // 1. Attachment-backed widget: open directly in zero-JS-bridge native AttachmentViewerActivity
    const fetchUrl = resolveWidgetFetchUrl();
    if (!block.html && fetchUrl) {
      const bridge = typeof window !== "undefined" ? window.CatLinkAndroid : undefined;
      if (bridge && typeof bridge.openAttachmentInApp === "function") {
        try {
          const rawRes = bridge.openAttachmentInApp(fetchUrl, filename, "text/html", 0);
          const parsed = JSON.parse(rawRes || "{}") as { ok?: boolean; error?: string };
          if (parsed.ok) return;
        } catch {
          // fall through to onOpenFile or inline fetch
        }
      }
      if (onOpenFile) {
        onOpenFile({
          key: `widget_${block.id}`,
          fileId: block.file_id,
          name: filename,
          bytes: 0,
          mime: "text/html",
          url: fetchUrl,
          rawUrl: fetchUrl,
        });
        return;
      }
    }

    // 2. Inline HTML widget (or fallback): launch zero-JS-bridge native AttachmentViewerActivity via openInlineHtmlWidget
    const bridge = typeof window !== "undefined" ? window.CatLinkAndroid : undefined;
    if (!bridge || typeof bridge.openInlineHtmlWidget !== "function") {
      setAndroidError("当前手机壳版本尚未启用原生零桥画布，请升级到最新完整安装包，或先点击「源码 / 下载」查看");
      return;
    }

    setAndroidLaunching(true);
    try {
      let rawHtml = cachedRawHtmlRef.current || block.html || "";
      if (!rawHtml && fetchUrl) {
        const controller = new AbortController();
        rawHtml = await fetchHtmlStreamBounded(fetchUrl, controller.signal, MAX_FETCH_HTML_BYTES);
        cachedRawHtmlRef.current = rawHtml;
      }
      if (!rawHtml) {
        throw new Error("未获取到交互网页内容");
      }
      const themeMode =
        typeof document !== "undefined" &&
        document.documentElement.dataset.theme &&
        document.documentElement.dataset.theme !== "light"
          ? "dark"
          : "light";
      const prepared = prepareSandboxedWidgetHtml(rawHtml, {
        resizeToken,
        allowExternalResources: allowExternal,
        themeMode,
        disableResizeHelper: true,
      });
      const resText = bridge.openInlineHtmlWidget(prepared.html, block.title, filename, allowExternal);
      const res = JSON.parse(resText || "{}") as { ok?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(res.error || "启动原生零桥画布失败");
      }
    } catch (err) {
      setAndroidError(err instanceof Error && err.message ? err.message : "启动原生交互画布失败");
    } finally {
      setAndroidLaunching(false);
    }
  }, [allowExternal, block.file_id, block.filename, block.html, block.id, block.title, onOpenFile, resizeToken, resolveWidgetFetchUrl]);

  const handleCopySource = async () => {
    const src =
      sourceState.status === "ready"
        ? sourceState.html
        : cachedRawHtmlRef.current || block.html || "";
    if (!src) return;
    const ok = await copyTextToClipboard(src);
    if (ok) {
      setCopiedSource(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSource(false);
        copyTimerRef.current = null;
      }, 1800);
    }
  };

  const handleDownloadHtml = async () => {
    const filename = block.filename || `${block.title.replace(/[\\/:*?"<>|]/g, "_") || "widget"}.html`;
    let src = cachedRawHtmlRef.current || block.html || "";
    if (!src) {
      const fetchUrl = resolveWidgetFetchUrl();
      if (!fetchUrl) return;
      try {
        const controller = new AbortController();
        src = await fetchHtmlStreamBounded(fetchUrl, controller.signal, MAX_FETCH_HTML_BYTES);
      } catch {
        return;
      }
    }
    if (!src || typeof document === "undefined") return;
    const blob = new Blob([src], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = filename.toLowerCase().endsWith(".html") || filename.toLowerCase().endsWith(".htm")
        ? filename
        : `${filename}.html`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
  };

  if (block.missing_content_hint) {
    return (
      <div
        className="rounded-[16px] p-3 space-y-1.5 max-w-full min-w-0 overflow-hidden"
        style={{
          background: "rgba(var(--surface-rgb), 0.56)",
          border: "1px dashed rgba(47, 155, 244, 0.42)",
        }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 min-w-0">
            <Box className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
            <span className="text-[12px] font-semibold truncate">{block.title}</span>
            <span
              className="px-1.5 py-[1px] rounded-full text-[9.5px] font-medium shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              本地可视化文件
            </span>
          </div>
          {block.source_hint && (
            <span className="text-[10.5px] font-mono opacity-65 truncate max-w-[180px]">
              {block.source_hint}
            </span>
          )}
        </div>
        <p className="m-0 text-[11px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          该可视化网页目前仅存在于电脑本地硬盘。让本地桥接把该 HTML 作为附件随消息发出，或填入标准{" "}
          <code className="px-1 rounded bg-black/10 font-mono text-[10px]">html_widget</code>{" "}
          积木块后，手机与电脑即可直接启动 2D/3D 交互画布。
        </p>
      </div>
    );
  }

  const displayedSource =
    sourceState.status === "ready"
      ? sourceState.html
      : cachedRawHtmlRef.current || block.html || "";
  const isSourceTruncated = displayedSource.length > SOURCE_PREVIEW_CHAR_LIMIT;

  return (
    <div
      className="rounded-[17px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-elevated-rgb), 0.72)",
        border: "1px solid rgba(47, 155, 244, 0.34)",
      }}
    >
      {/* Header Bar */}
      <div
        className="flex items-center justify-between gap-2 px-3 py-2 flex-wrap min-w-0"
        style={{ background: "rgba(47, 155, 244, 0.09)" }}
      >
        <div className="flex items-center gap-1.5 min-w-[140px] flex-1">
          <Box className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[12px] font-semibold truncate">{block.title}</span>
          {block.badge && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              {block.badge}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 flex-wrap min-w-0 max-w-full">
          {isAndroidRuntime ? (
            <button
              type="button"
              disabled={androidLaunching}
              onClick={() => void openAndroidNativeZeroBridge()}
              className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-60"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              {androidLaunching ? (
                <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              ) : (
                <Maximize2 className="w-3 h-3 shrink-0" />
              )}
              <span>{androidLaunching ? "启动中…" : "全屏打开画布"}</span>
            </button>
          ) : (
            <>
              {!active ? (
                <button
                  type="button"
                  onClick={() => {
                    setShowSource(false);
                    setActive(true);
                  }}
                  className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <Play className="w-3 h-3 shrink-0" />
                  <span>启动交互画布</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={collapseWidget}
                  className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] font-medium cursor-pointer"
                  title="收起并释放画布内存"
                >
                  <EyeOff className="w-3 h-3 shrink-0" />
                  <span>收起</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  wasActiveBeforeFullscreenRef.current = active;
                  setShowSource(false);
                  setFullscreen(true);
                }}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] font-medium cursor-pointer"
                style={{ color: "var(--accent-strong)" }}
                title="全屏交互与 3D 拖拽旋转"
              >
                <Maximize2 className="w-3 h-3 shrink-0" />
                <span>全屏</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] font-medium cursor-pointer"
            title={showSource ? "返回交互视图" : "查看 HTML 源码"}
          >
            {showSource ? <Eye className="w-3 h-3 shrink-0" /> : <Code2 className="w-3 h-3 shrink-0" />}
            <span>{showSource ? "返回" : "源码"}</span>
          </button>

          {!isAndroidRuntime && (
            <button
              type="button"
              onClick={() => void handleDownloadHtml()}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] font-medium cursor-pointer"
              title="保存为独立 .html 文件"
            >
              <Download className="w-3 h-3 shrink-0" />
            </button>
          )}
        </div>
      </div>

      {block.summary && (
        <div
          className="px-3 py-1.5 text-[11px] border-t border-[var(--border-subtle)]"
          style={{ color: "var(--text-secondary)" }}
        >
          {block.summary}
        </div>
      )}

      {/* Idle lightweight preview placeholder */}
      {(isAndroidRuntime || (!active && !fullscreen)) && !showSource && (
        <div className="px-3 py-3 space-y-1.5 border-t border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-[11px] min-w-0" style={{ color: "var(--text-secondary)" }}>
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
              <span className="truncate">
                {isAndroidRuntime
                  ? "独立零桥原生全屏沙盒（支持 3D 触摸旋转，零权限访问主应用）"
                  : "严格隔离沙盒运行（零权限访问主应用，支持 2D 图表与 3D 拖拽旋转）"}
              </span>
            </div>
            {block.filename && (
              <span className="text-[10.5px] font-mono opacity-65 shrink-0">{block.filename}</span>
            )}
          </div>
          {androidError && (
            <div className="text-[11px] leading-relaxed" style={{ color: "var(--danger)" }}>
              {androidError}
            </div>
          )}
        </div>
      )}

      {/* External CDN notice when offline CSP blocks remote scripts */}
      {!isAndroidRuntime &&
        active &&
        !showSource &&
        loadState.status === "ready" &&
        loadState.externalHosts.length > 0 &&
        !allowExternal && (
          <div
            className="px-3 py-1.5 flex items-center justify-between gap-2 flex-wrap text-[10.5px] border-t border-[var(--border-subtle)]"
            style={{ background: "rgba(245, 158, 11, 0.12)", color: "var(--warn)" }}
          >
            <span className="inline-flex items-center gap-1 min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                离线沙盒已拦截外链资源（{loadState.externalHosts.slice(0, 2).join(", ")}）
              </span>
            </span>
            <button
              type="button"
              onClick={() => setAllowExternal(true)}
              className="px-2 py-0.5 rounded-full font-semibold cursor-pointer shrink-0"
              style={{ background: "rgba(245, 158, 11, 0.22)", color: "var(--text-primary)" }}
            >
              允许外部脚本重载
            </button>
          </div>
        )}

      {/* Loading / Error / Inline Sandboxed Canvas (Desktop & Web only) */}
      {shouldRenderIframe && !fullscreen && (
        <div className="border-t border-[var(--border-subtle)] min-w-0 max-w-full">
          {loadState.status === "loading" && (
            <div className="py-10 flex items-center justify-center gap-2 text-[11.5px] opacity-75">
              <Loader2 className="w-4 h-4 animate-spin" style={{ color: "var(--accent)" }} />
              <span>正在启动隔离交互画布…</span>
            </div>
          )}

          {loadState.status === "error" && (
            <div className="p-3 flex items-center justify-between gap-2 flex-wrap text-[11.5px]">
              <span style={{ color: "var(--danger)" }}>{loadState.message}</span>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>重试</span>
              </button>
            </div>
          )}

          {loadState.status === "ready" && (
            <div className="w-full" style={{ overscrollBehavior: "contain" }}>
              <iframe
                ref={iframeRef}
                key={loadState.url}
                title={block.title}
                src={loadState.url}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                className="block w-full border-0 bg-white"
                style={{
                  height: `${frameHeight}px`,
                  touchAction: lockInlineTouch ? "none" : "pan-y",
                }}
              />
              <div
                className="px-2.5 py-1 flex items-center justify-between gap-2 text-[10px] border-t border-[var(--border-subtle)]"
                style={{ background: "rgba(var(--surface-muted-rgb), 0.42)", color: "var(--text-secondary)" }}
              >
                <span className="truncate opacity-80">
                  {lockInlineTouch ? "已锁定画布内拖拽旋转" : "上下滑动滚聊天 · 点右侧锁拖拽或全屏"}
                </span>
                <button
                  type="button"
                  onClick={() => setLockInlineTouch((v) => !v)}
                  className="px-2 py-0.5 rounded-full font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
                  style={{
                    background: lockInlineTouch ? "var(--accent)" : "rgba(var(--surface-rgb), 0.78)",
                    color: lockInlineTouch ? "var(--accent-text)" : "var(--text-primary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <Hand className="w-2.5 h-2.5 shrink-0" />
                  <span>{lockInlineTouch ? "解锁滚动" : "锁定拖拽"}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Source Viewer */}
      {showSource && (
        <div className="p-2.5 space-y-1.5 border-t border-[var(--border-subtle)] min-w-0">
          <div className="flex items-center justify-between gap-2 text-[10.5px] flex-wrap">
            <span className="opacity-70 font-mono truncate">
              {block.filename || "widget.html"}
              {displayedSource ? ` · ${displayedSource.length.toLocaleString()} 字` : ""}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleDownloadHtml()}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>保存 .html</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopySource()}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full cursor-pointer"
              >
                {copiedSource ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSource ? "已复制" : "复制源码"}</span>
              </button>
            </div>
          </div>
          {sourceState.status === "error" ? (
            <div className="text-[11px]" style={{ color: "var(--danger)" }}>
              {sourceState.message}
            </div>
          ) : (
            <>
              <pre
                className="m-0 p-2.5 rounded-xl text-[10.5px] leading-relaxed font-mono whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[260px] overflow-y-auto selectable-text"
                style={{ background: "rgba(0, 0, 0, 0.06)" }}
              >
                {sourceState.status === "loading" && !displayedSource
                  ? "正在加载源码…"
                  : displayedSource.slice(0, SOURCE_PREVIEW_CHAR_LIMIT)}
              </pre>
              {isSourceTruncated && (
                <div className="text-[10px] opacity-70">
                  源码较长，预览已截取前 {SOURCE_PREVIEW_CHAR_LIMIT.toLocaleString()} 字（共{" "}
                  {displayedSource.length.toLocaleString()} 字），点击「复制源码」或「保存 .html」获取完整文件。
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Fullscreen Interactive Modal (Desktop & Web) */}
      {!isAndroidRuntime &&
        fullscreen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[1200] flex flex-col"
            style={{
              background: "rgba(10, 16, 28, 0.92)",
              paddingTop: "env(safe-area-inset-top, 0px)",
              paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }}
            role="dialog"
            aria-modal="true"
            aria-label={block.title}
          >
            <div
              className="flex items-center justify-between gap-2 px-3.5 py-2.5 shrink-0 border-b border-white/10 text-white"
              style={{ background: "rgba(15, 23, 42, 0.88)" }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Box className="w-4 h-4 shrink-0 text-sky-400" />
                <span className="text-[13.5px] font-semibold truncate">{block.title}</span>
                {block.badge && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] bg-sky-500/20 text-sky-200 shrink-0">
                    {block.badge}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {loadState.status === "ready" && loadState.externalHosts.length > 0 && !allowExternal && (
                  <button
                    type="button"
                    onClick={() => setAllowExternal(true)}
                    className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-amber-500/25 text-amber-200 cursor-pointer"
                  >
                    允许外部脚本
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleDownloadHtml()}
                  className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                  title="保存为独立 .html"
                >
                  <Download className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                  title="重新加载"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={closeFullscreen}
                  className="p-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer"
                  aria-label="关闭全屏画布"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 relative bg-white">
              {loadState.status === "ready" ? (
                <iframe
                  key={`fs_${loadState.url}`}
                  title={`${block.title}（全屏交互）`}
                  src={loadState.url}
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  className="block w-full h-full border-0 bg-white"
                />
              ) : loadState.status === "error" ? (
                <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-slate-700">
                  <div className="text-[13px] font-semibold text-red-600">{loadState.message}</div>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="px-4 py-1.5 rounded-full text-[12px] font-semibold bg-sky-500 text-white cursor-pointer"
                  >
                    重试加载
                  </button>
                </div>
              ) : (
                <div className="w-full h-full flex items-center justify-center gap-2 text-slate-600 text-[13px]">
                  <Loader2 className="w-5 h-5 animate-spin text-sky-500" />
                  <span>正在加载全屏交互画布…</span>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
