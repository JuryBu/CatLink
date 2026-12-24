import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Film,
  Flame,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Lightbulb,
  Loader2,
  Music,
  Play,
  Sparkles,
  WrapText,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { detectPlatform, openExternalUrl } from "../api/platform";
import {
  classifyLinkMediaKind,
  parseMarkdown,
  safeDecodeUriLoose,
  type InlineNode,
  type LinkMediaKind,
  type LocalFileMediaKind,
  type MarkdownBlock,
  type TableAlign,
} from "../utils/markdownParser";
import {
  extractFileExtension,
  inferMimeTypeFromName,
  type FileAttachmentDescriptor,
} from "../utils/fileAttachment";
import { parseChartJsonSpec, type AgentCalloutTone } from "../utils/agentBlocks";
import { HorizontalScrollShell } from "./HorizontalScrollShell";
import type { LightboxImageItem } from "./ImageLightboxModal";
import { ChartBlockCard, DiagramBlockCard, SvgBlockCard } from "./rich/VisualBlocksCards";
import { CalloutBlockCard } from "./rich/WorkflowBlocksCards";

type KatexRenderer = (expr: string, displayMode: boolean) => string | null;

let cachedKatexRenderer: KatexRenderer | null = null;
let katexLoadPromise: Promise<KatexRenderer | null> | null = null;

function ensureKatexLoaded(): Promise<KatexRenderer | null> {
  if (cachedKatexRenderer) return Promise.resolve(cachedKatexRenderer);
  if (!katexLoadPromise) {
    katexLoadPromise = import("../utils/katexLoader")
      .then((mod) => {
        if (mod && typeof mod.renderLatexToHtml === "function") {
          cachedKatexRenderer = mod.renderLatexToHtml;
          return mod.renderLatexToHtml;
        }
        katexLoadPromise = null;
        return null;
      })
      .catch(() => {
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}

function inlineNodesHaveMath(nodes: InlineNode[]): boolean {
  for (const n of nodes) {
    if (n.type === "math_inline") return true;
    if ((n.type === "bold" || n.type === "italic" || n.type === "strike") && inlineNodesHaveMath(n.children)) {
      return true;
    }
  }
  return false;
}

function blocksHaveMath(blocks: MarkdownBlock[]): boolean {
  for (const b of blocks) {
    if (b.type === "math_block") return true;
    if (b.type === "paragraph" || b.type === "heading" || b.type === "blockquote") {
      if (inlineNodesHaveMath(b.children)) return true;
    } else if (b.type === "list") {
      if (b.items.some((item) => inlineNodesHaveMath(item))) return true;
    } else if (b.type === "table") {
      if (b.headers.some((h) => inlineNodesHaveMath(h))) return true;
      if (b.rows.some((r) => r.some((c) => inlineNodesHaveMath(c)))) return true;
    }
  }
  return false;
}

function InlineMarkdownImage({
  alt,
  src,
  resolveImageSrc,
  loadCachedImageUrl,
  onOpenLightbox,
}: {
  alt: string;
  src: string;
  resolveImageSrc?: (rawSrc: string) => string | null;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
}): JSX.Element {
  const isRelativeApiPath = src.startsWith("/api/v1/");
  const resolvedSrc = useMemo(() => {
    const out = resolveImageSrc ? resolveImageSrc(src) : src;
    if (!out || !out.trim()) return null;
    // Unresolved relative `/api/v1/...` cannot load in Tauri (`http://tauri.localhost`) or Android asset WebView
    if (out.startsWith("/api/v1/") && detectPlatform() !== "web") {
      return null;
    }
    return out.trim();
  }, [resolveImageSrc, src]);

  const [cachedBlobUrl, setCachedBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const label = alt || "图片";

  useEffect(() => {
    setFailed(false);
    setCachedBlobUrl(null);
    if (!resolvedSrc || !isRelativeApiPath || !loadCachedImageUrl) return;
    let cancelled = false;
    void loadCachedImageUrl(resolvedSrc)
      .then((blobUrl) => {
        if (!cancelled && blobUrl) {
          setCachedBlobUrl(blobUrl);
        }
      })
      .catch(() => {
        // Fallback directly to resolvedSrc below
      });
    return () => {
      cancelled = true;
    };
  }, [isRelativeApiPath, loadCachedImageUrl, resolvedSrc]);

  const effectiveImgSrc = cachedBlobUrl || resolvedSrc;

  if (!resolvedSrc) {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 my-0.5 rounded-lg text-[0.9em] align-middle opacity-80"
        style={{
          background: "rgba(var(--surface-rgb), 0.45)",
          border: "1px solid var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        <ImageIcon className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate max-w-[200px]">{label}（网关未连接）</span>
      </span>
    );
  }

  if (failed) {
    const canOpenExternal = /^https?:\/\//i.test(resolvedSrc);
    if (!canOpenExternal) {
      return (
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 my-0.5 rounded-lg text-[0.9em] align-middle opacity-80"
          style={{
            background: "rgba(var(--surface-rgb), 0.45)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-secondary)",
          }}
        >
          <ImageIcon className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate max-w-[200px]">{label}（图片加载失败）</span>
        </span>
      );
    }
    return (
      <a
        href={resolvedSrc}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (detectPlatform() === "tauri") {
            e.preventDefault();
            void openExternalUrl(resolvedSrc);
          }
        }}
        className="inline-flex items-center gap-1 px-2 py-0.5 my-0.5 rounded-lg text-[0.9em] underline decoration-dotted align-middle"
        style={{
          background: "rgba(var(--surface-rgb), 0.45)",
          border: "1px solid var(--border-subtle)",
          color: "var(--accent-strong)",
        }}
      >
        <ImageIcon className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate max-w-[200px]">{label}</span>
        <ExternalLink className="w-3 h-3 shrink-0 opacity-75" />
      </a>
    );
  }

  return (
    <span className="block my-1.5 max-w-full">
      <button
        type="button"
        onClick={() => {
          if (onOpenLightbox) {
            onOpenLightbox(
              [{ url: effectiveImgSrc || resolvedSrc, rawUrl: resolvedSrc, name: label }],
              0
            );
          } else if (detectPlatform() === "tauri" && /^https?:\/\//i.test(resolvedSrc)) {
            void openExternalUrl(resolvedSrc);
          } else {
            window.open(resolvedSrc, "_blank", "noopener,noreferrer");
          }
        }}
        title={`点击查看大图：${label}`}
        className="block rounded-xl overflow-hidden max-w-full cursor-pointer shadow-sm bg-black/5 select-none"
      >
        <img
          src={effectiveImgSrc || resolvedSrc}
          alt={label}
          loading="lazy"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(true)}
          className="block max-h-[280px] max-w-full w-auto h-auto object-contain rounded-xl"
        />
      </button>
    </span>
  );
}

function deriveDisplayNameForLink(
  href: string,
  label: string,
  mediaKind: LinkMediaKind
): string {
  const cleanLabel = (label || "").trim();
  const labelIsRawUrl = /^https?:\/\//i.test(cleanLabel) || /^\/api\/v1\//i.test(cleanLabel);

  let pathname = href;
  if (/^https?:\/\//i.test(href)) {
    try {
      pathname = new URL(href).pathname;
    } catch {
      pathname = href;
    }
  }
  const cleanPath = safeDecodeUriLoose(pathname.split(/[?#]/)[0] || "");
  const pathBase = (cleanPath.split(/[/\\]/).pop() || "").trim();
  const pathExt = extractFileExtension(pathBase);

  if (cleanLabel && !labelIsRawUrl) {
    const labelExt = extractFileExtension(cleanLabel);
    if (!labelExt && pathExt) {
      return `${cleanLabel}.${pathExt}`;
    }
    return cleanLabel;
  }
  if (pathBase && !/^f_[a-z0-9_]+$/i.test(pathBase)) {
    return pathBase;
  }
  if (mediaKind === "image") return pathExt ? `图片.${pathExt}` : "图片.png";
  if (mediaKind === "svg") return "矢量图.svg";
  if (mediaKind === "video") return pathExt ? `视频.${pathExt}` : "视频.mp4";
  if (mediaKind === "audio") return pathExt ? `音频.${pathExt}` : "音频.mp3";
  return pathBase || "文件附件";
}

function buildLinkFileDescriptor(
  href: string,
  resolvedUrl: string,
  label: string,
  mediaKind: LinkMediaKind
): FileAttachmentDescriptor {
  const displayName = deriveDisplayNameForLink(href, label, mediaKind);
  const fileMatch = /^\/api\/v1\/files\/([^/?#]+)/i.exec(href.trim());
  const fileId = fileMatch ? safeDecodeUriLoose(fileMatch[1]) : undefined;
  const fallbackMime =
    mediaKind === "video"
      ? "video/mp4"
      : mediaKind === "audio"
        ? "audio/mpeg"
        : mediaKind === "svg"
          ? "image/svg+xml"
          : undefined;
  const mime = inferMimeTypeFromName(displayName, fallbackMime);
  return {
    key: `mdlink_${fileId || href}`,
    fileId,
    name: displayName,
    bytes: 0,
    mime,
    url: resolvedUrl,
    rawUrl: resolvedUrl,
  };
}

function InlineMarkdownLink({
  label,
  href,
  resolveImageSrc,
  loadCachedImageUrl,
  onOpenLightbox,
  onOpenFile,
}: {
  label: string;
  href: string;
  resolveImageSrc?: (rawSrc: string) => string | null;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
}): JSX.Element {
  const mediaKind = useMemo(() => classifyLinkMediaKind(href, label), [href, label]);
  const isGatewayPath = href.startsWith("/api/v1/");
  const [opening, setOpening] = useState(false);

  const resolvedUrl = useMemo(() => {
    if (!isGatewayPath) return href;
    const out = resolveImageSrc ? resolveImageSrc(href) : href;
    if (!out || !out.trim()) return null;
    if (out.startsWith("/api/v1/") && detectPlatform() !== "web") {
      return null;
    }
    return out.trim();
  }, [href, isGatewayPath, resolveImageSrc]);

  const displayName = useMemo(
    () => deriveDisplayNameForLink(href, label, mediaKind),
    [href, label, mediaKind]
  );

  if (mediaKind === "web") {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (detectPlatform() === "tauri") {
            e.preventDefault();
            void openExternalUrl(href);
          }
        }}
        className="underline decoration-dotted break-all hover:opacity-85"
        style={{ color: "var(--accent-strong)" }}
      >
        {label}
      </a>
    );
  }

  const badgeStyle =
    mediaKind === "video"
      ? {
          color: "#6366f1",
          bg: "rgba(99, 102, 241, 0.14)",
          border: "rgba(99, 102, 241, 0.34)",
          actionHint: "播放视频",
        }
      : mediaKind === "image"
        ? {
            color: "var(--accent-strong)",
            bg: "var(--accent-soft)",
            border: "var(--border-subtle)",
            actionHint: "查看大图",
          }
        : mediaKind === "svg"
          ? {
              color: "#0d9488",
              bg: "rgba(20, 184, 166, 0.14)",
              border: "rgba(20, 184, 166, 0.34)",
              actionHint: "缩放矢量图",
            }
          : mediaKind === "audio"
            ? {
                color: "#0284c7",
                bg: "rgba(14, 165, 233, 0.14)",
                border: "rgba(14, 165, 233, 0.34)",
                actionHint: "播放音频",
              }
            : {
                color: "var(--accent-strong)",
                bg: "rgba(var(--surface-rgb), 0.52)",
                border: "var(--border-subtle)",
                actionHint: "预览文件",
              };

  const renderIcon = () => {
    if (opening) return <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />;
    if (mediaKind === "video") return <Film className="w-3.5 h-3.5 shrink-0" />;
    if (mediaKind === "image" || mediaKind === "svg") {
      return <ImageIcon className="w-3.5 h-3.5 shrink-0" />;
    }
    if (mediaKind === "audio") return <Music className="w-3.5 h-3.5 shrink-0" />;
    return <FileText className="w-3.5 h-3.5 shrink-0" />;
  };

  if (!resolvedUrl) {
    return (
      <span
        data-md-media-link={mediaKind}
        className="inline-flex items-center gap-1.5 px-2 py-0.5 my-0.5 rounded-lg text-[0.9em] align-middle max-w-full opacity-75"
        style={{
          background: "rgba(var(--surface-rgb), 0.45)",
          border: "1px solid var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
        title="需要连接到对应电脑网关后才可查看此附件"
      >
        {renderIcon()}
        <span className="truncate max-w-[220px]">{displayName}</span>
        <span className="text-[0.82em] opacity-75 shrink-0">（网关未连接）</span>
      </span>
    );
  }

  const handleOpen = async () => {
    if (opening) return;
    if (mediaKind === "image" && onOpenLightbox) {
      let previewUrl = resolvedUrl;
      if (isGatewayPath && loadCachedImageUrl) {
        setOpening(true);
        try {
          const cached = await loadCachedImageUrl(resolvedUrl);
          if (cached) previewUrl = cached;
        } catch {
          // Fallback to direct resolved URL
        } finally {
          setOpening(false);
        }
      }
      onOpenLightbox([{ url: previewUrl, rawUrl: resolvedUrl, name: displayName }], 0);
      return;
    }

    if (onOpenFile && (mediaKind === "video" || mediaKind === "audio" || mediaKind === "svg" || mediaKind === "gateway_file")) {
      onOpenFile(buildLinkFileDescriptor(href, resolvedUrl, label, mediaKind));
      return;
    }

    if (mediaKind === "svg" && onOpenLightbox) {
      onOpenLightbox([{ url: resolvedUrl, rawUrl: resolvedUrl, name: displayName }], 0);
      return;
    }

    if (/^https?:\/\//i.test(resolvedUrl)) {
      if (detectPlatform() === "tauri") {
        void openExternalUrl(resolvedUrl);
      } else {
        window.open(resolvedUrl, "_blank", "noopener,noreferrer");
      }
    }
  };

  return (
    <button
      type="button"
      data-md-media-link={mediaKind}
      onClick={() => void handleOpen()}
      title={`点击${badgeStyle.actionHint}：${displayName}`}
      className="spring-btn inline-flex items-center gap-1.5 px-2.5 py-0.5 my-0.5 rounded-xl text-[0.92em] font-medium align-middle max-w-full cursor-pointer transition-opacity hover:opacity-90"
      style={{
        background: badgeStyle.bg,
        border: `1px solid ${badgeStyle.border}`,
        color: badgeStyle.color,
      }}
    >
      {renderIcon()}
      <span className="truncate max-w-[210px] sm:max-w-[280px]">{displayName}</span>
      {mediaKind === "video" ? (
        <span
          className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[0.78em] font-semibold shrink-0"
          style={{ background: "rgba(99, 102, 241, 0.18)" }}
        >
          <Play className="w-2.5 h-2.5 fill-current" />
          <span>播放</span>
        </span>
      ) : (
        <span className="text-[0.8em] opacity-80 shrink-0">
          {mediaKind === "image" ? "看图" : mediaKind === "svg" ? "查看" : mediaKind === "audio" ? "播放" : "打开"}
        </span>
      )}
    </button>
  );
}

function InlineLocalFileRefChip({
  label,
  decodedPath,
  basename,
  mediaKind,
  isRelativeRef = false,
}: {
  label: string;
  decodedPath: string;
  basename: string;
  mediaKind: LocalFileMediaKind;
  isRelativeRef?: boolean;
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const icon =
    mediaKind === "image" ? (
      <ImageIcon className="w-3.5 h-3.5 shrink-0 opacity-80" />
    ) : mediaKind === "video" ? (
      <Film className="w-3.5 h-3.5 shrink-0 opacity-80" />
    ) : mediaKind === "audio" ? (
      <Music className="w-3.5 h-3.5 shrink-0 opacity-80" />
    ) : (
      <FolderOpen className="w-3.5 h-3.5 shrink-0 opacity-80" />
    );

  const visibleTitle = label || basename;

  return (
    <button
      type="button"
      data-local-file-ref="1"
      data-local-media-kind={mediaKind}
      onClick={() => {
        void copyTextSafe(decodedPath).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
          }
          timerRef.current = window.setTimeout(() => {
            setCopied(false);
            timerRef.current = null;
          }, 1800);
        });
      }}
      title={`电脑本地路径（需由桥接转为附件或 /api/v1/files 才可在手机直接打开，点击复制路径）：\n${decodedPath}`}
      className="spring-btn inline-flex items-center gap-1.5 px-2 py-0.5 my-0.5 rounded-lg text-[0.9em] align-middle max-w-full cursor-pointer transition-opacity hover:opacity-95"
      style={{
        background: "rgba(var(--surface-rgb), 0.56)",
        border: "1px dashed var(--border-subtle)",
        color: "var(--text-primary)",
      }}
    >
      {icon}
      <span className="truncate max-w-[190px] sm:max-w-[260px] font-medium">{visibleTitle}</span>
      <span
        className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-full text-[0.76em] shrink-0"
        style={{
          background: copied ? "rgba(18, 184, 134, 0.16)" : "rgba(128, 148, 178, 0.18)",
          color: copied ? "var(--ok)" : "var(--text-secondary)",
        }}
      >
        {copied ? (
          <>
            <Check className="w-2.5 h-2.5 shrink-0" />
            <span>已复制路径</span>
          </>
        ) : (
          <span>{isRelativeRef ? "文档插图" : "本机路径"}</span>
        )}
      </span>
    </button>
  );
}

export interface MarkdownMessageProps {
  content: string;
  className?: string;
  compact?: boolean;
  disableRichCodeBlocks?: boolean;
  onCopyCode?: (code: string, blockIndex: number) => void;
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
  resolveImageSrc?: (rawSrc: string) => string | null;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
}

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
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface InlineRenderCallbacks {
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
  resolveImageSrc?: (rawSrc: string) => string | null;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
}

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  renderMath: KatexRenderer | null,
  callbacks: InlineRenderCallbacks
): JSX.Element[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.text}</Fragment>;
      case "br":
        return <br key={key} />;
      case "code":
        return (
          <code
            key={key}
            className="px-1.5 py-0.5 rounded-md text-[0.88em] font-mono break-all"
            style={{ background: "rgba(128, 148, 178, 0.22)" }}
          >
            {node.text}
          </code>
        );
      case "math_inline": {
        const isDisplay = Boolean(node.display);
        const html = renderMath ? renderMath(node.content, isDisplay) : null;
        if (isDisplay) {
          return (
            <span
              key={key}
              className="catlink-math-block block w-full max-w-full overflow-x-auto rounded-lg my-1.5 px-2 py-1.5 text-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.28)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {html ? (
                <span
                  className="inline-block min-w-0"
                  // Safe: generated offline by KaTeX with trust: false (no raw HTML/URL protocols allowed)
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              ) : (
                <code className="font-mono text-[0.88em]">{node.content}</code>
              )}
            </span>
          );
        }
        if (html) {
          return (
            <span
              key={key}
              className="catlink-math-inline"
              // Safe: generated offline by KaTeX with trust: false (no raw HTML/URL protocols allowed)
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }
        return (
          <code
            key={key}
            className="px-1.5 py-0.5 rounded-md text-[0.88em] font-mono break-all"
            style={{ background: "rgba(128, 148, 178, 0.16)" }}
          >
            {node.content}
          </code>
        );
      }
      case "bold":
        return (
          <strong key={key} className="font-semibold">
            {renderInlineNodes(node.children, key, renderMath, callbacks)}
          </strong>
        );
      case "italic":
        return (
          <em key={key} className="italic">
            {renderInlineNodes(node.children, key, renderMath, callbacks)}
          </em>
        );
      case "strike":
        return (
          <del key={key} className="line-through opacity-75">
            {renderInlineNodes(node.children, key, renderMath, callbacks)}
          </del>
        );
      case "image":
        return (
          <InlineMarkdownImage
            key={key}
            alt={node.alt}
            src={node.src}
            resolveImageSrc={callbacks.resolveImageSrc}
            loadCachedImageUrl={callbacks.loadCachedImageUrl}
            onOpenLightbox={callbacks.onOpenLightbox}
          />
        );
      case "link":
        return (
          <InlineMarkdownLink
            key={key}
            label={node.label}
            href={node.href}
            resolveImageSrc={callbacks.resolveImageSrc}
            loadCachedImageUrl={callbacks.loadCachedImageUrl}
            onOpenLightbox={callbacks.onOpenLightbox}
            onOpenFile={callbacks.onOpenFile}
          />
        );
      case "anchor_link":
        return (
          <span
            key={key}
            className="underline decoration-dotted"
            style={{ color: "var(--accent-strong)" }}
          >
            {node.label}
          </span>
        );
      case "local_file_ref":
        return (
          <InlineLocalFileRefChip
            key={key}
            label={node.label}
            decodedPath={node.decodedPath}
            basename={node.basename}
            mediaKind={node.mediaKind}
            isRelativeRef={node.rawHref === ""}
          />
        );
    }
  });
}

function alignClass(align: TableAlign): string {
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  return "text-left";
}

function headingClass(level: 1 | 2 | 3 | 4 | 5 | 6): string {
  if (level === 1) return "text-[1.14em] font-bold leading-snug";
  if (level === 2) return "text-[1.06em] font-semibold leading-snug";
  if (level === 3) return "text-[0.99em] font-semibold leading-snug opacity-95";
  return "text-[0.95em] font-semibold leading-snug opacity-90";
}

export function MarkdownMessage({
  content,
  className = "",
  compact = false,
  disableRichCodeBlocks = false,
  onCopyCode,
  onOpenLightbox,
  onOpenFile,
  resolveImageSrc,
  loadCachedImageUrl,
}: MarkdownMessageProps): JSX.Element {
  const inlineCallbacks = useMemo<InlineRenderCallbacks>(
    () => ({ onOpenLightbox, onOpenFile, resolveImageSrc, loadCachedImageUrl }),
    [loadCachedImageUrl, onOpenFile, onOpenLightbox, resolveImageSrc]
  );
  const blocks = useMemo(() => parseMarkdown(content), [content]);
  const hasMath = useMemo(() => blocksHaveMath(blocks), [blocks]);
  const [katexRenderer, setKatexRenderer] = useState<KatexRenderer | null>(
    () => cachedKatexRenderer
  );
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [wrappedMap, setWrappedMap] = useState<Record<number, boolean>>({});
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return detectPlatform() === "android" || window.innerWidth < 640;
  });
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasMath || katexRenderer) return;
    let cancelled = false;
    void ensureKatexLoaded().then((fn) => {
      if (!cancelled && fn) {
        setKatexRenderer(() => fn);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hasMath, katexRenderer]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => {
      setIsNarrowViewport(detectPlatform() === "android" || mq.matches || window.innerWidth < 640);
    };
    sync();
    mq.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  const defaultWrapOnNarrow = isNarrowViewport;

  const toggleBlockWrap = useCallback((idx: number, currentWrapped: boolean) => {
    setWrappedMap((prev) => ({ ...prev, [idx]: !currentWrapped }));
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(
    async (code: string, idx: number) => {
      onCopyCode?.(code, idx);
      const ok = await copyTextSafe(code);
      if (ok || onCopyCode) {
        setCopiedIdx(idx);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopiedIdx(null);
          timerRef.current = null;
        }, 1600);
      }
    },
    [onCopyCode]
  );

  const renderBlock = (block: MarkdownBlock, idx: number): JSX.Element => {
    switch (block.type) {
      case "heading": {
        const cls = `m-0 break-words ${headingClass(block.level)}`;
        const inner = renderInlineNodes(block.children, `h-${idx}`, katexRenderer, inlineCallbacks);
        if (block.level === 1) return <h1 key={idx} className={cls}>{inner}</h1>;
        if (block.level === 2) return <h2 key={idx} className={cls}>{inner}</h2>;
        if (block.level === 3) return <h3 key={idx} className={cls}>{inner}</h3>;
        return <h4 key={idx} className={cls}>{inner}</h4>;
      }

      case "hr":
        return (
          <hr
            key={idx}
            className="my-2.5 border-0"
            style={{ borderTop: "1px solid var(--border-subtle)" }}
          />
        );

      case "paragraph":
        return (
          <p key={idx} className="m-0 break-words whitespace-pre-wrap">
            {renderInlineNodes(block.children, `p-${idx}`, katexRenderer, inlineCallbacks)}
          </p>
        );

      case "math_block": {
        const html = katexRenderer ? katexRenderer(block.content, true) : null;
        return (
          <div
            key={idx}
            className="catlink-math-block w-full max-w-full overflow-hidden rounded-xl my-1 px-2.5 py-2"
            style={{
              background: "rgba(var(--surface-rgb), 0.30)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <HorizontalScrollShell enabled tone="surface" ariaLabel="数学公式横向滚动条">
              {html ? (
                <div
                  className="w-max min-w-full text-center py-0.5"
                  // Safe: generated offline by KaTeX with trust: false
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              ) : (
                <pre className="m-0 font-mono text-[0.88em] whitespace-pre w-max min-w-full text-center opacity-85">
                  {block.content}
                </pre>
              )}
            </HorizontalScrollShell>
          </div>
        );
      }

      case "code": {
        const cleanLang = (block.lang || "").trim().toLowerCase();
        if (!disableRichCodeBlocks && cleanLang === "mermaid" && block.content.trim()) {
          return (
            <div key={idx} className="my-1 max-w-full min-w-0">
              <DiagramBlockCard
                block={{
                  id: `md_mermaid_${idx}`,
                  type: "diagram",
                  format: "mermaid",
                  code: block.content.trim(),
                }}
              />
            </div>
          );
        }
        if (!disableRichCodeBlocks && cleanLang === "svg" && /<svg\b/i.test(block.content)) {
          return (
            <div key={idx} className="my-1 max-w-full min-w-0">
              <SvgBlockCard
                block={{
                  id: `md_svg_${idx}`,
                  type: "svg",
                  svg: block.content.trim(),
                }}
              />
            </div>
          );
        }
        if (
          !disableRichCodeBlocks &&
          (cleanLang === "chart" || cleanLang === "catlink-chart") &&
          block.content.trim()
        ) {
          const parsedChart = parseChartJsonSpec(block.content.trim(), `md_chart_${idx}`);
          if (parsedChart) {
            return (
              <div key={idx} className="my-1 max-w-full min-w-0">
                <ChartBlockCard block={parsedChart} />
              </div>
            );
          }
        }

        const isCopied = copiedIdx === idx;
        const isWrapped = wrappedMap[idx] ?? defaultWrapOnNarrow;
        return (
          <div
            key={idx}
            className="w-full max-w-full rounded-xl overflow-hidden text-[0.88em] my-1"
            style={{
              background: "rgba(12, 18, 30, 0.84)",
              color: "#e6f1ff",
              border: "1px solid rgba(255, 255, 255, 0.12)",
            }}
          >
            <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-white/5 text-[0.86em] select-none">
              <span className="opacity-70 font-mono truncate select-none">{block.lang || "code"}</span>
              <div className="flex items-center gap-2.5 shrink-0 select-none">
                <button
                  type="button"
                  onClick={() => toggleBlockWrap(idx, isWrapped)}
                  className="flex items-center gap-1 opacity-75 hover:opacity-100 cursor-pointer"
                  aria-label={isWrapped ? "切换为横向滚动" : "切换为自动换行"}
                  title={isWrapped ? "当前已自动换行，点击切换横向滚动" : "点击自动换行查看完整代码"}
                >
                  <WrapText className="w-3 h-3" />
                  <span>{isWrapped ? "横滑" : "换行"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy(block.content, idx)}
                  className="flex items-center gap-1 opacity-85 hover:opacity-100 cursor-pointer"
                  aria-label="复制代码"
                >
                  {isCopied ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  <span>{isCopied ? "已复制" : "复制"}</span>
                </button>
              </div>
            </div>
            <HorizontalScrollShell
              enabled={!isWrapped}
              tone="dark"
              ariaLabel="代码块横向滚动条"
            >
              <pre
                className={`p-2.5 m-0 font-mono leading-relaxed ${
                  isWrapped
                    ? "max-w-full whitespace-pre-wrap break-all overflow-x-hidden"
                    : "whitespace-pre w-max min-w-full"
                }`}
              >
                <code>{block.content}</code>
              </pre>
            </HorizontalScrollShell>
          </div>
        );
      }

      case "blockquote": {
        const firstNode = block.children[0];
        if (firstNode && firstNode.type === "text") {
          const alertMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(firstNode.text);
          if (alertMatch) {
            const tone = alertMatch[1].toLowerCase() as AgentCalloutTone;
            const remainderText = firstNode.text.slice(alertMatch[0].length);
            const restNodes: InlineNode[] = remainderText
              ? [{ type: "text", text: remainderText }, ...block.children.slice(1)]
              : [...block.children.slice(1)];
            while (restNodes.length > 0 && restNodes[0]?.type === "br") {
              restNodes.shift();
            }
            const plainText = restNodes
              .map((n) => (n.type === "text" || n.type === "code" ? n.text : n.type === "br" ? "\n" : ""))
              .join("")
              .trim();
            const isSimpleTextOnly = restNodes.every((n) => n.type === "text" || n.type === "br");
            if (isSimpleTextOnly && plainText) {
              return (
                <div key={idx} className="my-1 max-w-full min-w-0">
                  <CalloutBlockCard
                    block={{
                      id: `md_alert_${idx}`,
                      type: "callout",
                      tone,
                      content: plainText,
                    }}
                  />
                </div>
              );
            }
            const tonePalette: Record<
              AgentCalloutTone,
              { label: string; color: string; bg: string; border: string; icon: JSX.Element }
            > = {
              note: {
                label: "说明",
                color: "#2563eb",
                bg: "rgba(37, 99, 235, 0.10)",
                border: "rgba(37, 99, 235, 0.34)",
                icon: <Info className="w-3.5 h-3.5 shrink-0" />,
              },
              tip: {
                label: "建议",
                color: "#10b981",
                bg: "rgba(16, 185, 129, 0.10)",
                border: "rgba(16, 185, 129, 0.34)",
                icon: <Lightbulb className="w-3.5 h-3.5 shrink-0" />,
              },
              important: {
                label: "重要",
                color: "#8b5cf6",
                bg: "rgba(139, 92, 246, 0.11)",
                border: "rgba(139, 92, 246, 0.36)",
                icon: <Sparkles className="w-3.5 h-3.5 shrink-0" />,
              },
              warning: {
                label: "注意",
                color: "#d97706",
                bg: "rgba(217, 119, 6, 0.11)",
                border: "rgba(217, 119, 6, 0.36)",
                icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0" />,
              },
              caution: {
                label: "高风险提醒",
                color: "#dc2626",
                bg: "rgba(220, 38, 38, 0.11)",
                border: "rgba(220, 38, 38, 0.36)",
                icon: <Flame className="w-3.5 h-3.5 shrink-0" />,
              },
            };
            const pal = tonePalette[tone];
            return (
              <div
                key={idx}
                className="my-1 rounded-[13px] px-3 py-2 space-y-1 max-w-full min-w-0"
                style={{
                  background: pal.bg,
                  border: `1px solid ${pal.border}`,
                  borderLeft: `3.5px solid ${pal.color}`,
                }}
              >
                <div className="flex items-center gap-1.5 text-[0.9em] font-semibold" style={{ color: pal.color }}>
                  {pal.icon}
                  <span>{pal.label}</span>
                </div>
                <div className="break-words whitespace-pre-wrap">
                  {renderInlineNodes(restNodes, `bq-alert-${idx}`, katexRenderer, inlineCallbacks)}
                </div>
              </div>
            );
          }
        }
        return (
          <blockquote
            key={idx}
            className="m-0 pl-2.5 py-0.5 rounded-r-md break-words opacity-90"
            style={{
              borderLeft: "3px solid var(--accent)",
              background: "rgba(128, 148, 178, 0.10)",
            }}
          >
            {renderInlineNodes(block.children, `bq-${idx}`, katexRenderer, inlineCallbacks)}
          </blockquote>
        );
      }

      case "list": {
        const listItems = block.items.map((itemNodes, itemIdx) => {
          const meta = block.itemMeta?.[itemIdx];
          const indentPx = meta && meta.indent > 0 ? Math.min(4, meta.indent) * 14 : 0;
          const isTask = meta && typeof meta.checked === "boolean";
          const taskOffsetPx = isTask ? indentPx - 16 : indentPx;
          return (
            <li
              key={itemIdx}
              className={`break-words pl-0.5 ${isTask ? "list-none flex items-start gap-1.5" : ""}`}
              style={
                isTask || indentPx > 0
                  ? { marginLeft: `${taskOffsetPx}px` }
                  : undefined
              }
            >
              {isTask && (
                <span
                  aria-label={meta.checked ? "已完成" : "未完成"}
                  className="inline-flex items-center justify-center w-3.5 h-3.5 mt-[3px] rounded-[4px] shrink-0 text-[10px] font-bold"
                  style={{
                    background: meta.checked ? "var(--accent)" : "transparent",
                    border: meta.checked ? "1px solid var(--accent)" : "1.5px solid var(--border-strong, var(--border-subtle))",
                    color: meta.checked ? "var(--accent-text)" : "transparent",
                  }}
                >
                  {meta.checked ? "✓" : ""}
                </span>
              )}
              <span className="min-w-0 flex-1">
                {renderInlineNodes(itemNodes, `li-${idx}-${itemIdx}`, katexRenderer, inlineCallbacks)}
              </span>
            </li>
          );
        });
        if (block.ordered) {
          return (
            <ol
              key={idx}
              start={block.start}
              className="m-0 pl-5 list-decimal space-y-0.5 break-words"
            >
              {listItems}
            </ol>
          );
        }
        return (
          <ul key={idx} className="m-0 pl-4 list-disc space-y-0.5 break-words">
            {listItems}
          </ul>
        );
      }

      case "table":
        return (
          <div
            key={idx}
            className="w-full max-w-full overflow-hidden rounded-lg my-1"
            style={{
              border: "1px solid var(--border-subtle)",
              background: "rgba(var(--surface-rgb), 0.32)",
            }}
          >
            <HorizontalScrollShell enabled tone="surface" ariaLabel="表格横向滚动条">
              <table className="w-full border-collapse text-[0.9em]">
                <thead>
                  <tr style={{ background: "rgba(128, 148, 178, 0.16)" }}>
                    {block.headers.map((cell, cIdx) => (
                      <th
                        key={cIdx}
                        className={`px-2 py-1 font-semibold whitespace-nowrap ${alignClass(
                          block.alignments[cIdx] ?? null
                        )}`}
                        style={{ borderBottom: "1px solid var(--border-subtle)" }}
                      >
                        {renderInlineNodes(cell, `th-${idx}-${cIdx}`, katexRenderer, inlineCallbacks)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      style={{
                        borderTop: rIdx > 0 ? "1px solid var(--border-subtle)" : undefined,
                      }}
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className={`px-2 py-1 align-top ${alignClass(
                            block.alignments[cIdx] ?? null
                          )}`}
                        >
                          {renderInlineNodes(cell, `td-${idx}-${rIdx}-${cIdx}`, katexRenderer, inlineCallbacks)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </HorizontalScrollShell>
          </div>
        );
    }
  };

  return (
    <div
      className={`min-w-0 max-w-full selectable-text break-words ${
        compact ? "space-y-1" : "space-y-1.5"
      } ${className}`}
    >
      {blocks.map((block, idx) => renderBlock(block, idx))}
    </div>
  );
}
