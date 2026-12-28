import {
  Check,
  Copy,
  FileText,
  FolderSync,
  Image as ImageIcon,
  ImageOff,
  Loader2,
  Maximize2,
  MessageSquare,
  Mic,
  RefreshCw,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  copyTextToClipboard,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../api/platform";
import { formatMessageBubbleTime, formatSyncDateTime } from "../utils/dateFormat";
import { formatBytes } from "../utils/themeSchedule";
import {
  ORIGINAL_EVICTED_SENTINEL,
  ORIGIN_UNAVAILABLE_SENTINEL_PREFIX,
  SOURCE_OFFLINE_SENTINEL_PREFIX,
} from "./ImageLightboxModal";

import type { ContextRefPreviewItem } from "../api/types";
export type { ContextRefPreviewItem };

export interface ContextRefPreviewTarget {
  /** Ref id when inspecting an already-selected ContextReference chip (enables remove actions) */
  refId?: string;
  kind: "transfer" | "conversation" | "friend" | "room";
  title: string;
  subtitle?: string;
  badge?: string;
  items: ContextRefPreviewItem[];
  /** Optional fallback text when items is empty (e.g. "最近 3 轮对话上下文") */
  emptyHint?: string;
}

export interface ContextRefPreviewModalProps {
  target: ContextRefPreviewTarget | null;
  buildFileUrl?: (rawPath: string) => string;
  loadCachedImageUrl?: (url: string) => Promise<string>;
  onOpenLightbox?: (
    images: Array<{ url: string; rawUrl?: string; name: string }>,
    initialIndex: number
  ) => void;
  onRemoveItem?: (itemId: string) => void;
  onRemoveWholeRef?: () => void;
  onClose: () => void;
}

interface ResolvedPreviewImageUrls {
  thumbSrc: string;
  fullSrc: string;
}

const BACK_HANDLER_PRIORITY = 40;

function isDirectOrAbsoluteUrl(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("http://") ||
    lower.startsWith("https://")
  );
}

function isInlineReadyUrl(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.startsWith("data:") || lower.startsWith("blob:");
}

function resolvePreviewUrl(
  rawPath: string | undefined,
  buildFileUrl?: (rawPath: string) => string
): string {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return "";
  if (isDirectOrAbsoluteUrl(trimmed)) return trimmed;
  return buildFileUrl ? buildFileUrl(trimmed) : trimmed;
}

function getItemImageUrls(
  item: ContextRefPreviewItem,
  buildFileUrl?: (rawPath: string) => string
): ResolvedPreviewImageUrls {
  let rawThumb = (item.thumb_url || "").trim();
  let rawFull = (item.full_url || "").trim();

  if (item.kind === "image" && item.file_id && !rawThumb && !rawFull) {
    const encodedId = encodeURIComponent(item.file_id);
    rawThumb = `/api/v1/files/${encodedId}?variant=thumb`;
    rawFull = `/api/v1/files/${encodedId}`;
  }

  const thumbSrc = resolvePreviewUrl(rawThumb || rawFull, buildFileUrl);
  const fullSrc = resolvePreviewUrl(rawFull || rawThumb, buildFileUrl);
  return { thumbSrc, fullSrc };
}

function hasPreviewableImage(
  item: ContextRefPreviewItem,
  buildFileUrl?: (rawPath: string) => string
): boolean {
  if (item.kind === "image") return true;
  const { thumbSrc, fullSrc } = getItemImageUrls(item, buildFileUrl);
  return Boolean(thumbSrc || fullSrc);
}

function renderTargetKindBadge(kind: ContextRefPreviewTarget["kind"]): {
  icon: JSX.Element;
  background: string;
  color: string;
  label: string;
} {
  switch (kind) {
    case "transfer":
      return {
        icon: <FolderSync className="w-4 h-4" />,
        background: "rgba(6, 182, 212, 0.16)",
        color: "#06b6d4",
        label: "文件传输助手",
      };
    case "friend":
      return {
        icon: <User className="w-4 h-4" />,
        background: "rgba(18, 184, 134, 0.16)",
        color: "var(--ok)",
        label: "好友对话",
      };
    case "room":
      return {
        icon: <Users className="w-4 h-4" />,
        background: "rgba(229, 153, 24, 0.16)",
        color: "var(--warn)",
        label: "群聊房间",
      };
    case "conversation":
    default:
      return {
        icon: <MessageSquare className="w-4 h-4" />,
        background: "var(--accent-soft)",
        color: "var(--accent-strong)",
        label: "对话上下文",
      };
  }
}

function renderItemKindLabel(kind: ContextRefPreviewItem["kind"]): string {
  switch (kind) {
    case "image":
      return "图片";
    case "voice":
      return "语音";
    case "text":
      return "文本";
    case "message":
      return "消息";
    case "file":
    default:
      return "文件";
  }
}

export function ContextRefPreviewModal({
  target,
  buildFileUrl,
  loadCachedImageUrl,
  onOpenLightbox,
  onRemoveItem,
  onRemoveWholeRef,
  onClose,
}: ContextRefPreviewModalProps): JSX.Element | null {
  const [resolvedByUrl, setResolvedByUrl] = useState<Record<string, string>>({});
  const [loadingByUrl, setLoadingByUrl] = useState<Record<string, boolean>>({});
  const [errorByUrl, setErrorByUrl] = useState<Record<string, string>>({});
  const [brokenImgByUrl, setBrokenImgByUrl] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const sessionGenRef = useRef(0);
  const inFlightUrlsRef = useRef<Set<string>>(new Set());
  const resolvedByUrlRef = useRef<Record<string, string>>({});
  resolvedByUrlRef.current = resolvedByUrl;
  const copyTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      inFlightUrlsRef.current.clear();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Reset transient caches & copy feedback whenever modal closes or switches target ref
  const activeTargetRefId = target ? target.refId : null;
  useEffect(() => {
    sessionGenRef.current += 1;
    inFlightUrlsRef.current.clear();
    setResolvedByUrl({});
    setLoadingByUrl({});
    setErrorByUrl({});
    setBrokenImgByUrl({});
    setCopiedKey(null);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [activeTargetRefId]);

  // Register Android back button / edge-swipe handler at priority 82
  useEffect(() => {
    if (!target) return;
    return registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, BACK_HANDLER_PRIORITY);
  }, [target]);

  // Desktop Escape key dismissal respecting higher-priority back handlers
  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        hasCatLinkBackHandlerAbove(BACK_HANDLER_PRIORITY)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target]);

  const items = target?.items ?? [];

  const itemUrlMap = useMemo(() => {
    const map = new Map<string, ResolvedPreviewImageUrls>();
    for (const item of items) {
      if (hasPreviewableImage(item, buildFileUrl)) {
        map.set(item.id, getItemImageUrls(item, buildFileUrl));
      }
      if (Array.isArray(item.attached_items)) {
        for (const att of item.attached_items) {
          if (att.kind === "image") {
            const subItem: ContextRefPreviewItem = {
              id: att.id,
              kind: "image",
              name: att.name,
              file_id: att.file_id,
              thumb_url: att.thumb_url,
              full_url: att.full_url,
            };
            if (hasPreviewableImage(subItem, buildFileUrl)) {
              map.set(att.id, getItemImageUrls(subItem, buildFileUrl));
            }
          }
        }
      }
    }
    return map;
  }, [items, buildFileUrl]);

  const loadImageThumb = useCallback(
    (src: string, fallbackSrc?: string, forceRetry = false) => {
      const trimmed = src.trim();
      const fallbackTrimmed = (fallbackSrc || "").trim();
      if (!trimmed || isInlineReadyUrl(trimmed)) return;
      if (!loadCachedImageUrl) return;
      if (
        !forceRetry &&
        (resolvedByUrlRef.current[trimmed] || inFlightUrlsRef.current.has(trimmed))
      ) {
        return;
      }

      const gen = sessionGenRef.current;
      inFlightUrlsRef.current.add(trimmed);
      setLoadingByUrl((prev) => (prev[trimmed] ? prev : { ...prev, [trimmed]: true }));
      if (forceRetry) {
        setErrorByUrl((prev) => {
          if (!prev[trimmed]) return prev;
          const next = { ...prev };
          delete next[trimmed];
          return next;
        });
        setBrokenImgByUrl((prev) => {
          if (!prev[trimmed]) return prev;
          const next = { ...prev };
          delete next[trimmed];
          return next;
        });
      }

      const tryLoad = async (): Promise<string> => {
        let primaryErr: unknown = null;
        try {
          const primary = await loadCachedImageUrl(trimmed);
          if (primary) return primary;
        } catch (err) {
          primaryErr = err;
        }
        if (fallbackTrimmed && fallbackTrimmed !== trimmed) {
          if (isInlineReadyUrl(fallbackTrimmed)) return fallbackTrimmed;
          return loadCachedImageUrl(fallbackTrimmed);
        }
        if (primaryErr) throw primaryErr;
        return "";
      };

      void tryLoad()
        .then((resolved) => {
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          if (resolved && resolved.startsWith(SOURCE_OFFLINE_SENTINEL_PREFIX)) {
            const hint =
              resolved.slice(SOURCE_OFFLINE_SENTINEL_PREFIX.length).trim() ||
              "来源设备离线，上线后可查看";
            setErrorByUrl((prev) => (prev[trimmed] === hint ? prev : { ...prev, [trimmed]: hint }));
            return;
          }
          if (resolved && resolved.startsWith(ORIGIN_UNAVAILABLE_SENTINEL_PREFIX)) {
            const hint =
              resolved.slice(ORIGIN_UNAVAILABLE_SENTINEL_PREFIX.length).trim() ||
              "电脑原图已不可用";
            setErrorByUrl((prev) => (prev[trimmed] === hint ? prev : { ...prev, [trimmed]: hint }));
            return;
          }
          if (resolved === ORIGINAL_EVICTED_SENTINEL) {
            setErrorByUrl((prev) => ({
              ...prev,
              [trimmed]: "图片缓存已过期或已被清理",
            }));
            return;
          }
          if (resolved) {
            setResolvedByUrl((prev) =>
              prev[trimmed] === resolved ? prev : { ...prev, [trimmed]: resolved }
            );
            setErrorByUrl((prev) => {
              if (!prev[trimmed]) return prev;
              const next = { ...prev };
              delete next[trimmed];
              return next;
            });
          } else {
            setErrorByUrl((prev) => ({ ...prev, [trimmed]: "暂无法加载缩略图" }));
          }
        })
        .catch(() => {
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          setErrorByUrl((prev) => ({ ...prev, [trimmed]: "缩略图加载失败，点击重试" }));
        })
        .finally(() => {
          if (gen === sessionGenRef.current) {
            inFlightUrlsRef.current.delete(trimmed);
          }
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          setLoadingByUrl((prev) => {
            if (!prev[trimmed]) return prev;
            const next = { ...prev };
            delete next[trimmed];
            return next;
          });
        });
    },
    [loadCachedImageUrl]
  );

  // Trigger async cached thumbnail loading for all previewable image items
  useEffect(() => {
    if (!target || !loadCachedImageUrl) return;
    for (const urls of itemUrlMap.values()) {
      const candidate = urls.thumbSrc || urls.fullSrc;
      if (!candidate || isInlineReadyUrl(candidate)) continue;
      if (
        resolvedByUrl[candidate] ||
        errorByUrl[candidate] ||
        inFlightUrlsRef.current.has(candidate)
      ) {
        continue;
      }
      loadImageThumb(candidate, urls.fullSrc, false);
    }
  }, [target, itemUrlMap, loadCachedImageUrl, resolvedByUrl, errorByUrl, loadImageThumb]);

  // Separate pure image items for gallery presentation while preserving order for other items
  const { imageItems, nonImageItems } = useMemo(() => {
    const imgs: ContextRefPreviewItem[] = [];
    const others: ContextRefPreviewItem[] = [];
    for (const item of items) {
      if (item.kind === "image") {
        imgs.push(item);
      } else {
        others.push(item);
      }
    }
    return { imageItems: imgs, nonImageItems: others };
  }, [items]);

  // Unified lightbox album list across all image items (plus attached_items inside message cards)
  const { lightboxImages, lightboxIndexByItemId } = useMemo(() => {
    const orderedEntries: Array<{ id: string; name: string }> = [];
    for (const item of imageItems) {
      orderedEntries.push({ id: item.id, name: item.name?.trim() || "引用图片" });
    }
    for (const item of nonImageItems) {
      if (itemUrlMap.has(item.id)) {
        orderedEntries.push({ id: item.id, name: item.name?.trim() || "引用图片" });
      }
      if (Array.isArray(item.attached_items)) {
        for (const att of item.attached_items) {
          if (att.kind === "image" && itemUrlMap.has(att.id)) {
            orderedEntries.push({ id: att.id, name: att.name?.trim() || "引用图片" });
          }
        }
      }
    }
    const gallery: Array<{ url: string; rawUrl?: string; name: string }> = [];
    const indexMap = new Map<string, number>();

    for (const entry of orderedEntries) {
      const urls = itemUrlMap.get(entry.id);
      if (!urls) continue;
      const thumbCandidate = urls.thumbSrc || urls.fullSrc;
      const fullCandidate = urls.fullSrc || urls.thumbSrc;
      if (!thumbCandidate && !fullCandidate) continue;

      const resolvedThumb = thumbCandidate
        ? isInlineReadyUrl(thumbCandidate)
          ? thumbCandidate
          : resolvedByUrl[thumbCandidate] || thumbCandidate
        : fullCandidate;

      indexMap.set(entry.id, gallery.length);
      gallery.push({
        url: resolvedThumb,
        rawUrl: fullCandidate || undefined,
        name: entry.name,
      });
    }

    return { lightboxImages: gallery, lightboxIndexByItemId: indexMap };
  }, [imageItems, nonImageItems, itemUrlMap, resolvedByUrl]);

  const handleOpenItemLightbox = useCallback(
    (itemId: string) => {
      if (!onOpenLightbox || lightboxImages.length === 0) return;
      const idx = lightboxIndexByItemId.get(itemId);
      if (typeof idx !== "number") return;
      onOpenLightbox(lightboxImages, idx);
    },
    [onOpenLightbox, lightboxImages, lightboxIndexByItemId]
  );

  const handleCopyText = useCallback(async (key: string, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current || !ok) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }
    }, 1600);
  }, []);

  if (!target) return null;

  const targetBadgeMeta = renderTargetKindBadge(target.kind);
  const totalBytes = items.reduce(
    (acc, it) => acc + (typeof it.bytes === "number" && Number.isFinite(it.bytes) && it.bytes > 0 ? it.bytes : 0),
    0
  );

  const autoSubtitleParts: string[] = [];
  if (items.length > 0) {
    autoSubtitleParts.push(`共 ${items.length} 项内容`);
    if (imageItems.length > 0) {
      autoSubtitleParts.push(`${imageItems.length} 张图片`);
    }
    if (totalBytes > 0) {
      autoSubtitleParts.push(formatBytes(totalBytes));
    }
  } else {
    autoSubtitleParts.push(targetBadgeMeta.label);
  }
  const effectiveSubtitle = target.subtitle?.trim() || autoSubtitleParts.join(" · ");

  const renderThumbVisual = (
    item: ContextRefPreviewItem,
    sizeMode: "grid" | "card"
  ): JSX.Element => {
    const urls = itemUrlMap.get(item.id);
    const thumbCandidate = urls ? urls.thumbSrc || urls.fullSrc : "";
    const isInline = Boolean(thumbCandidate && isInlineReadyUrl(thumbCandidate));
    const displaySrc = thumbCandidate
      ? isInline
        ? thumbCandidate
        : loadCachedImageUrl
          ? resolvedByUrl[thumbCandidate] || ""
          : thumbCandidate
      : "";
    const isLoading = Boolean(thumbCandidate && !isInline && loadingByUrl[thumbCandidate]);
    const errorHint = thumbCandidate ? errorByUrl[thumbCandidate] : undefined;
    const isBroken = Boolean(thumbCandidate && brokenImgByUrl[thumbCandidate]);
    const canZoom = Boolean(onOpenLightbox && lightboxIndexByItemId.has(item.id));

    const containerClass =
      sizeMode === "grid"
        ? "relative w-full aspect-[4/3] rounded-xl overflow-hidden flex items-center justify-center"
        : "relative w-16 h-16 rounded-xl overflow-hidden flex items-center justify-center shrink-0";

    if (displaySrc && !isBroken) {
      return (
        <button
          type="button"
          onClick={() => handleOpenItemLightbox(item.id)}
          disabled={!canZoom}
          className={`${containerClass} group border transition-opacity ${
            canZoom ? "cursor-pointer hover:opacity-95" : "cursor-default"
          }`}
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.72)",
            borderColor: "var(--border-subtle)",
          }}
          title={canZoom ? "点击查看大图" : item.name || "引用图片"}
          aria-label={canZoom ? `放大查看图片 ${item.name || ""}`.trim() : item.name || "引用图片"}
        >
          <img
            src={displaySrc}
            alt={item.name || "引用图片"}
            decoding="async"
            loading="lazy"
            onError={() => {
              if (!thumbCandidate) return;
              setBrokenImgByUrl((prev) =>
                prev[thumbCandidate] ? prev : { ...prev, [thumbCandidate]: true }
              );
            }}
            className="w-full h-full object-cover"
          />
          {canZoom && (
            <span
              className="absolute bottom-1.5 right-1.5 w-6 h-6 rounded-full flex items-center justify-center shadow-sm transition-transform group-hover:scale-105"
              style={{
                background: "rgba(9, 13, 24, 0.58)",
                color: "#ffffff",
                backdropFilter: "blur(6px)",
                WebkitBackdropFilter: "blur(6px)",
              }}
              aria-hidden="true"
            >
              <Maximize2 className="w-3 h-3" />
            </span>
          )}
        </button>
      );
    }

    if (isLoading) {
      return (
        <div
          className={`${containerClass} border animate-pulse`}
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.75)",
            borderColor: "var(--border-subtle)",
            color: "var(--text-muted)",
          }}
          aria-label="正在加载缩略图"
        >
          <div className="flex flex-col items-center justify-center gap-1 px-2 text-center">
            <Loader2 className="w-4 h-4 animate-spin" />
            {sizeMode === "grid" && <span className="text-[10px] opacity-80">加载缩略图…</span>}
          </div>
        </div>
      );
    }

    const canRetry = Boolean(thumbCandidate && loadCachedImageUrl && (errorHint || isBroken));

    return (
      <div
        className={`${containerClass} border`}
        style={{
          background: "rgba(var(--surface-muted-rgb), 0.65)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-muted)",
        }}
      >
        <div className="flex flex-col items-center justify-center gap-1 px-2 text-center min-w-0 max-w-full">
          {errorHint || isBroken ? (
            <ImageOff className="w-4 h-4 shrink-0 opacity-75" />
          ) : (
            <ImageIcon className="w-4 h-4 shrink-0 opacity-70" />
          )}
          {sizeMode === "grid" && (
            <span className="text-[10px] leading-tight line-clamp-2 break-words opacity-80">
              {errorHint || (isBroken ? "缩略图无法显示" : "暂无预览")}
            </span>
          )}
          {canRetry && (
            <button
              type="button"
              onClick={() => loadImageThumb(thumbCandidate, urls?.fullSrc, true)}
              className="spring-btn inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-medium cursor-pointer"
              style={{
                background: "rgba(var(--surface-rgb), 0.85)",
                color: "var(--accent-strong)",
                border: "1px solid var(--border-subtle)",
              }}
              aria-label="重试加载缩略图"
            >
              <RefreshCw className="w-2.5 h-2.5 shrink-0" />
              {sizeMode === "grid" && <span>重试</span>}
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderMetaLine = (item: ContextRefPreviewItem): string => {
    const parts: string[] = [];
    if (typeof item.bytes === "number" && Number.isFinite(item.bytes) && item.bytes > 0) {
      parts.push(formatBytes(item.bytes));
    }
    if (item.source_label?.trim()) {
      parts.push(item.source_label.trim());
    }
    if (typeof item.created_at_ms === "number" && item.created_at_ms > 0) {
      const formatted = formatMessageBubbleTime(item.created_at_ms);
      if (formatted) parts.push(formatted);
    }
    return parts.join(" · ");
  };

  const modalNode = (
    <div
      className="fixed inset-0 z-[58] flex items-end sm:items-center justify-center px-0 sm:px-4"
      style={{
        paddingTop: "max(10px, var(--safe-top, 0px))",
        background: "rgba(9, 13, 24, 0.56)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`预览引用内容：${target.title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="anim-pop glass-panel w-full sm:max-w-[520px] max-h-[86dvh] sm:max-h-[82vh] flex flex-col rounded-t-[24px] sm:rounded-[22px] overflow-hidden shadow-2xl min-w-0 max-w-full"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          border: "1px solid var(--border-color)",
          color: "var(--text-primary)",
          paddingBottom: "max(12px, var(--safe-bottom, 0px))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab pill */}
        <div className="shrink-0 flex justify-center pt-2 pb-1 sm:hidden">
          <div
            className="w-9 h-1 rounded-full opacity-40"
            style={{ background: "var(--text-muted)" }}
          />
        </div>

        {/* Header */}
        <div
          className="shrink-0 flex items-center justify-between gap-2.5 px-4 py-3 border-b min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2.5 flex-1 min-w-0">
            <div
              className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
              style={{
                background: targetBadgeMeta.background,
                color: targetBadgeMeta.color,
              }}
            >
              {targetBadgeMeta.icon}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <div className="text-[15px] font-semibold truncate min-w-0">
                  {target.title}
                </div>
                {target.badge?.trim() && (
                  <span
                    className="px-1.5 py-[1px] rounded-full text-[10px] font-medium truncate max-w-[42%] shrink-0"
                    style={{
                      background: targetBadgeMeta.background,
                      color: targetBadgeMeta.color,
                    }}
                  >
                    {target.badge.trim()}
                  </span>
                )}
              </div>
              {effectiveSubtitle && (
                <div
                  className="text-[11px] truncate min-w-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {effectiveSubtitle}
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="spring-btn w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-opacity hover:opacity-80 cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.85)",
              color: "var(--text-secondary)",
            }}
            title="关闭 (Esc)"
            aria-label="关闭预览"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 space-y-3 min-w-0">
          {items.length === 0 ? (
            <div
              className="rounded-2xl px-4 py-5 border text-center space-y-2 min-w-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.64)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="w-10 h-10 mx-auto rounded-2xl flex items-center justify-center"
                style={{
                  background: targetBadgeMeta.background,
                  color: targetBadgeMeta.color,
                }}
              >
                {targetBadgeMeta.icon}
              </div>
              <div
                className="text-[13px] font-medium whitespace-pre-wrap break-words selectable-text"
                style={{ color: "var(--text-primary)" }}
              >
                {target.emptyHint?.trim() || "已关联此引用上下文，发送后对方可读取其对应信息"}
              </div>
              {target.subtitle?.trim() && (
                <div
                  className="text-[11.5px] break-words selectable-text"
                  style={{ color: "var(--text-muted)" }}
                >
                  {target.subtitle.trim()}
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Image gallery / single image card section */}
              {imageItems.length > 0 && (
                <section className="space-y-2 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                    <div
                      className="text-[11.5px] font-semibold flex items-center gap-1.5 min-w-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <ImageIcon className="w-3.5 h-3.5 shrink-0" style={{ color: "#06b6d4" }} />
                      <span className="truncate">
                        已选图片（{imageItems.length} 张）
                      </span>
                    </div>
                    {onOpenLightbox && lightboxImages.length > 0 && (
                      <span
                        className="text-[10.5px] truncate max-w-full"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {lightboxImages.length > 1
                          ? "点击任意缩略图放大并左右滑看"
                          : "点击缩略图查看大图"}
                      </span>
                    )}
                  </div>

                  {imageItems.length === 1 ? (
                    (() => {
                      const item = imageItems[0];
                      const metaLine = renderMetaLine(item);
                      const fullTimeTitle = item.created_at_ms
                        ? formatSyncDateTime(item.created_at_ms)
                        : undefined;
                      const canZoom = Boolean(onOpenLightbox && lightboxIndexByItemId.has(item.id));
                      const captionText = item.text?.trim() || "";
                      const copyKey = `img-caption:${item.id}`;

                      return (
                        <div
                          key={item.id}
                          className="rounded-2xl p-2.5 border space-y-2 min-w-0 max-w-full"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.72)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            {renderThumbVisual(item, "card")}
                            <div className="flex-1 min-w-0 space-y-1">
                              <div className="text-[13px] font-medium break-words [overflow-wrap:anywhere] line-clamp-2">
                                {item.name?.trim() || "引用图片"}
                              </div>
                              {metaLine && (
                                <div
                                  className="text-[11px] truncate"
                                  style={{ color: "var(--text-muted)" }}
                                  title={fullTimeTitle}
                                >
                                  {metaLine}
                                </div>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 min-w-0">
                                {canZoom && (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenItemLightbox(item.id)}
                                    className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer max-w-full"
                                    style={{
                                      background: "rgba(6, 182, 212, 0.14)",
                                      color: "#0ea5e9",
                                    }}
                                  >
                                    <Maximize2 className="w-3 h-3 shrink-0" />
                                    <span className="truncate">查看大图</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            {onRemoveItem && (
                              <button
                                type="button"
                                onClick={() => onRemoveItem(item.id)}
                                className="spring-btn w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:opacity-85"
                                style={{
                                  background: "rgba(var(--surface-muted-rgb), 0.85)",
                                  color: "var(--text-secondary)",
                                }}
                                title="从引用中移除此图片"
                                aria-label={`移除图片 ${item.name || ""}`.trim()}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>

                          {captionText && (
                            <div
                              className="rounded-xl px-2.5 py-2 border space-y-1.5 min-w-0"
                              style={{
                                background: "rgba(var(--surface-muted-rgb), 0.45)",
                                borderColor: "var(--border-subtle)",
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 min-w-0">
                                <span
                                  className="text-[10.5px] font-medium truncate"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  图片附言
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleCopyText(copyKey, captionText)}
                                  className="spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer max-w-full"
                                  style={{
                                    background:
                                      copiedKey === copyKey
                                        ? "rgba(18, 184, 134, 0.16)"
                                        : "rgba(var(--surface-rgb), 0.78)",
                                    color:
                                      copiedKey === copyKey ? "var(--ok)" : "var(--text-secondary)",
                                    border: "1px solid var(--border-subtle)",
                                  }}
                                >
                                  {copiedKey === copyKey ? (
                                    <>
                                      <Check className="w-3 h-3 shrink-0" />
                                      <span>已复制</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3 h-3 shrink-0" />
                                      <span>复制</span>
                                    </>
                                  )}
                                </button>
                              </div>
                              <div className="max-h-[160px] overflow-y-auto overscroll-contain text-[12.5px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] selectable-text">
                                {captionText}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 min-w-0 max-w-full">
                      {imageItems.map((item) => {
                        const metaLine = renderMetaLine(item);
                        const fullTimeTitle = item.created_at_ms
                          ? formatSyncDateTime(item.created_at_ms)
                          : undefined;
                        return (
                          <div
                            key={item.id}
                            className="relative rounded-2xl p-1.5 border flex flex-col gap-1.5 min-w-0 max-w-full"
                            style={{
                              background: "rgba(var(--surface-rgb), 0.72)",
                              borderColor: "var(--border-subtle)",
                            }}
                          >
                            <div className="relative min-w-0">
                              {renderThumbVisual(item, "grid")}
                              {onRemoveItem && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRemoveItem(item.id);
                                  }}
                                  className="spring-btn absolute top-1.5 right-1.5 w-6 h-6 rounded-full flex items-center justify-center shadow-sm cursor-pointer"
                                  style={{
                                    background: "rgba(9, 13, 24, 0.64)",
                                    color: "#ffffff",
                                    backdropFilter: "blur(6px)",
                                    WebkitBackdropFilter: "blur(6px)",
                                  }}
                                  title="从引用中移除此图片"
                                  aria-label={`移除图片 ${item.name || ""}`.trim()}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              )}
                            </div>

                            <div className="px-0.5 min-w-0 space-y-0.5">
                              <div
                                className="text-[11.5px] font-medium truncate"
                                title={item.name || "引用图片"}
                              >
                                {item.name?.trim() || "引用图片"}
                              </div>
                              {metaLine && (
                                <div
                                  className="text-[10px] truncate"
                                  style={{ color: "var(--text-muted)" }}
                                  title={fullTimeTitle}
                                >
                                  {metaLine}
                                </div>
                              )}
                              {item.text?.trim() && (
                                <div
                                  className="text-[10.5px] leading-snug line-clamp-2 break-words selectable-text"
                                  style={{ color: "var(--text-secondary)" }}
                                >
                                  {item.text.trim()}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* Messages, text snippets, files & voice items */}
              {nonImageItems.length > 0 && (
                <section className="space-y-2 min-w-0">
                  {imageItems.length > 0 && (
                    <div
                      className="text-[11.5px] font-semibold flex items-center gap-1.5 min-w-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                      <span className="truncate">
                        文字与附件（{nonImageItems.length} 项）
                      </span>
                    </div>
                  )}

                  <div className="space-y-2 min-w-0 max-w-full">
                    {nonImageItems.map((item) => {
                      const isTextLike = item.kind === "text" || item.kind === "message";
                      const isVoice = item.kind === "voice";
                      const hasThumb = Boolean(
                        itemUrlMap.has(item.id) &&
                          (itemUrlMap.get(item.id)?.thumbSrc || itemUrlMap.get(item.id)?.fullSrc)
                      );
                      const bodyText = item.text ?? "";
                      const hasCopyableText = bodyText.trim().length > 0;
                      const copyKey = `item-text:${item.id}`;
                      const timeText = item.created_at_ms
                        ? formatMessageBubbleTime(item.created_at_ms)
                        : "";
                      const timeFullTitle = item.created_at_ms
                        ? formatSyncDateTime(item.created_at_ms)
                        : undefined;
                      const metaLine = renderMetaLine(item);

                      if (isTextLike) {
                        const headerTitle =
                          item.sender?.trim() ||
                          item.name?.trim() ||
                          (item.kind === "message" ? "对话消息" : "文本内容");
                        return (
                          <article
                            key={item.id}
                            className="rounded-2xl p-3 border space-y-2 min-w-0 max-w-full"
                            style={{
                              background: "rgba(var(--surface-rgb), 0.74)",
                              borderColor: "var(--border-subtle)",
                            }}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                                <span
                                  className="w-5 h-5 rounded-md flex items-center justify-center shrink-0"
                                  style={{
                                    background:
                                      item.kind === "message"
                                        ? "var(--accent-soft)"
                                        : "rgba(229, 153, 24, 0.16)",
                                    color:
                                      item.kind === "message"
                                        ? "var(--accent-strong)"
                                        : "var(--warn)",
                                  }}
                                >
                                  <MessageSquare className="w-3 h-3" />
                                </span>
                                <span className="text-[12.5px] font-semibold truncate max-w-full">
                                  {headerTitle}
                                </span>
                                {item.sender?.trim() && item.name?.trim() && item.name.trim() !== item.sender.trim() && (
                                  <span
                                    className="text-[10.5px] truncate max-w-full"
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    {item.name.trim()}
                                  </span>
                                )}
                                {item.source_label?.trim() && (
                                  <span
                                    className="px-1.5 py-[1px] rounded-full text-[10px] font-medium truncate max-w-full"
                                    style={{
                                      background: "rgba(var(--surface-muted-rgb), 0.85)",
                                      color: "var(--text-secondary)",
                                    }}
                                  >
                                    {item.source_label.trim()}
                                  </span>
                                )}
                                {timeText && (
                                  <span
                                    className="text-[10.5px] tabular-nums"
                                    style={{ color: "var(--text-muted)" }}
                                    title={timeFullTitle}
                                  >
                                    {timeText}
                                  </span>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-1 min-w-0">
                                {hasCopyableText && (
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyText(copyKey, bodyText)}
                                    className="spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer max-w-full"
                                    style={{
                                      background:
                                        copiedKey === copyKey
                                          ? "rgba(18, 184, 134, 0.16)"
                                          : "rgba(var(--surface-muted-rgb), 0.82)",
                                      color:
                                        copiedKey === copyKey
                                          ? "var(--ok)"
                                          : "var(--text-secondary)",
                                      border: "1px solid var(--border-subtle)",
                                    }}
                                    title="复制全文"
                                    aria-label="复制此段文字"
                                  >
                                    {copiedKey === copyKey ? (
                                      <>
                                        <Check className="w-3 h-3 shrink-0" />
                                        <span>已复制</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="w-3 h-3 shrink-0" />
                                        <span>复制</span>
                                      </>
                                    )}
                                  </button>
                                )}
                                {onRemoveItem && (
                                  <button
                                    type="button"
                                    onClick={() => onRemoveItem(item.id)}
                                    className="spring-btn w-6 h-6 rounded-full flex items-center justify-center cursor-pointer hover:opacity-85"
                                    style={{
                                      background: "rgba(var(--surface-muted-rgb), 0.85)",
                                      color: "var(--text-secondary)",
                                    }}
                                    title="从引用中移除此项"
                                    aria-label={`移除 ${headerTitle}`}
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </div>

                            {hasThumb && (
                              <div className="flex items-center gap-2 min-w-0">
                                {renderThumbVisual(item, "card")}
                                {onOpenLightbox && lightboxIndexByItemId.has(item.id) && (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenItemLightbox(item.id)}
                                    className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer max-w-full"
                                    style={{
                                      background: "rgba(6, 182, 212, 0.14)",
                                      color: "#0ea5e9",
                                    }}
                                  >
                                    <Maximize2 className="w-3 h-3 shrink-0" />
                                    <span className="truncate">查看附图</span>
                                  </button>
                                )}
                              </div>
                            )}

                            {Array.isArray(item.attached_items) && item.attached_items.length > 0 && (
                              <div className="space-y-1.5 min-w-0">
                                {item.attached_items.some((a) => a.kind === "image") && (
                                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                                    {item.attached_items
                                      .filter((a) => a.kind === "image")
                                      .map((att) =>
                                        renderThumbVisual(
                                          {
                                            id: att.id,
                                            kind: "image",
                                            name: att.name,
                                            bytes: att.bytes,
                                            file_id: att.file_id,
                                            thumb_url: att.thumb_url,
                                            full_url: att.full_url,
                                          },
                                          "card"
                                        )
                                      )}
                                  </div>
                                )}
                                {item.attached_items.some((a) => a.kind !== "image") && (
                                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                    {item.attached_items
                                      .filter((a) => a.kind !== "image")
                                      .map((att) => (
                                        <span
                                          key={att.id}
                                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] border max-w-full min-w-0"
                                          style={{
                                            background: "rgba(var(--surface-muted-rgb), 0.68)",
                                            borderColor: "var(--border-subtle)",
                                            color: "var(--text-secondary)",
                                          }}
                                        >
                                          {att.kind === "voice" ? (
                                            <Mic className="w-3 h-3 shrink-0" />
                                          ) : (
                                            <FileText className="w-3 h-3 shrink-0" />
                                          )}
                                          <span className="truncate">{att.name}</span>
                                          {typeof att.bytes === "number" && att.bytes > 0 && (
                                            <span className="text-[10px] opacity-70 tabular-nums shrink-0">
                                              {formatBytes(att.bytes)}
                                            </span>
                                          )}
                                        </span>
                                      ))}
                                  </div>
                                )}
                              </div>
                            )}

                            <div
                              className="max-h-[240px] overflow-y-auto overscroll-contain rounded-xl px-3 py-2.5 border min-w-0"
                              style={{
                                background: "rgba(var(--surface-muted-rgb), 0.42)",
                                borderColor: "var(--border-subtle)",
                              }}
                            >
                              {hasCopyableText ? (
                                <div className="text-[13px] leading-[1.6] whitespace-pre-wrap break-words [overflow-wrap:anywhere] selectable-text">
                                  {bodyText}
                                </div>
                              ) : (
                                <div
                                  className="text-[12px] italic"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  （无文本内容）
                                </div>
                              )}
                            </div>
                          </article>
                        );
                      }

                      // File or voice item card
                      return (
                        <div
                          key={item.id}
                          className="rounded-2xl p-2.5 border space-y-2 min-w-0 max-w-full"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.72)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            {hasThumb ? (
                              renderThumbVisual(item, "card")
                            ) : (
                              <div
                                className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                                style={{
                                  background: isVoice
                                    ? "var(--accent-soft)"
                                    : "rgba(14, 165, 233, 0.14)",
                                  color: isVoice ? "var(--accent-strong)" : "#0ea5e9",
                                }}
                              >
                                {isVoice ? (
                                  <Mic className="w-4 h-4" />
                                ) : (
                                  <FileText className="w-4 h-4" />
                                )}
                              </div>
                            )}

                            <div className="flex-1 min-w-0 space-y-0.5">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[13px] font-medium break-words [overflow-wrap:anywhere] line-clamp-2 min-w-0">
                                  {item.name?.trim() || (isVoice ? "语音消息" : "未命名文件")}
                                </span>
                              </div>
                              <div
                                className="text-[11px] truncate min-w-0"
                                style={{ color: "var(--text-muted)" }}
                                title={timeFullTitle}
                              >
                                {metaLine || renderItemKindLabel(item.kind)}
                              </div>
                            </div>

                            {onRemoveItem && (
                              <button
                                type="button"
                                onClick={() => onRemoveItem(item.id)}
                                className="spring-btn w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:opacity-85"
                                style={{
                                  background: "rgba(var(--surface-muted-rgb), 0.85)",
                                  color: "var(--text-secondary)",
                                }}
                                title={`从引用中移除此${renderItemKindLabel(item.kind)}`}
                                aria-label={`移除 ${item.name || renderItemKindLabel(item.kind)}`}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>

                          {hasCopyableText && (
                            <div
                              className="rounded-xl px-2.5 py-2 border space-y-1.5 min-w-0"
                              style={{
                                background: "rgba(var(--surface-muted-rgb), 0.42)",
                                borderColor: "var(--border-subtle)",
                              }}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                                <span
                                  className="text-[10.5px] font-medium truncate"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  {isVoice ? "语音转写" : "文本摘要"}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleCopyText(copyKey, bodyText)}
                                  className="spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer max-w-full"
                                  style={{
                                    background:
                                      copiedKey === copyKey
                                        ? "rgba(18, 184, 134, 0.16)"
                                        : "rgba(var(--surface-rgb), 0.8)",
                                    color:
                                      copiedKey === copyKey
                                        ? "var(--ok)"
                                        : "var(--text-secondary)",
                                    border: "1px solid var(--border-subtle)",
                                  }}
                                >
                                  {copiedKey === copyKey ? (
                                    <>
                                      <Check className="w-3 h-3 shrink-0" />
                                      <span>已复制</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3 h-3 shrink-0" />
                                      <span>复制</span>
                                    </>
                                  )}
                                </button>
                              </div>
                              <div className="max-h-[180px] overflow-y-auto overscroll-contain text-[12.5px] leading-[1.55] whitespace-pre-wrap break-words [overflow-wrap:anywhere] selectable-text">
                                {bodyText}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>

        {/* Footer action bar */}
        <div
          className="shrink-0 px-4 pt-2.5 pb-1 border-t flex flex-wrap items-center justify-between gap-2 min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {onRemoveWholeRef ? (
            <button
              type="button"
              onClick={onRemoveWholeRef}
              className="spring-btn inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-[12.5px] font-medium cursor-pointer min-w-0 max-w-full"
              style={{
                background: "rgba(229, 72, 77, 0.12)",
                color: "var(--danger)",
                border: "1px solid rgba(229, 72, 77, 0.28)",
              }}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">移除此引用</span>
            </button>
          ) : (
            <span
              className="text-[11px] truncate min-w-0 flex-1"
              style={{ color: "var(--text-muted)" }}
            >
              {items.length > 0 ? "已就绪，将随本次消息一并引用" : "按 Esc 或点遮罩关闭"}
            </span>
          )}

          <button
            type="button"
            onClick={onClose}
            className="spring-btn inline-flex items-center justify-center px-4 py-2 rounded-xl text-[12.5px] font-semibold cursor-pointer min-w-0 max-w-full"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
