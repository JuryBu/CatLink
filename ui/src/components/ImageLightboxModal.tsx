import {
  ChevronLeft,
  ChevronRight,
  Download,
  Forward,
  Loader2,
  RotateCcw,
  Share2,
  SmilePlus,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
  saveAttachmentToDevice,
} from "../api/platform";

export interface LightboxImageItem {
  url: string;
  rawUrl?: string;
  name: string;
  /** True only when `url` is a verified full-resolution original blob (set by ImageLightboxModal after upgrade). */
  isOriginalBlob?: boolean;
  /** Present when the lightbox already confirmed the lossless original is evicted/missing/offline. */
  originalUnavailableHint?: string;
}

export interface ImageLightboxModalProps {
  images: LightboxImageItem[];
  initialIndex: number;
  hasOverlayAbove?: boolean;
  loadOriginalImageUrl?: (rawUrl: string) => Promise<string>;
  onForwardImage?: (item: LightboxImageItem) => void;
  onShareImageExternal?: (item: LightboxImageItem) => void;
  onSaveImageToDevice?: (item: LightboxImageItem) => void | Promise<void>;
  onOriginalUnavailable?: (rawUrl: string, reason: string) => void;
  onSaveAsSticker?: (item: LightboxImageItem) => void;
  onClose: () => void;
}

export const ORIGINAL_EVICTED_SENTINEL = "__CATLINK_ORIGINAL_EVICTED__";
export const SOURCE_OFFLINE_SENTINEL_PREFIX = "__CATLINK_SOURCE_OFFLINE__:";
export const ORIGIN_UNAVAILABLE_SENTINEL_PREFIX = "__CATLINK_ORIGIN_UNAVAILABLE__:";

const MIN_SCALE = 0.5;
const MAX_SCALE = 4.0;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function triggerDirectDownload(href: string, filename: string): void {
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.target = "_blank";
  a.rel = "noreferrer";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function ImageLightboxModal({
  images,
  initialIndex,
  hasOverlayAbove = false,
  loadOriginalImageUrl,
  onForwardImage,
  onShareImageExternal,
  onSaveImageToDevice,
  onOriginalUnavailable,
  onSaveAsSticker,
  onClose,
}: ImageLightboxModalProps): JSX.Element {
  const safeCount = images.length;
  const [index, setIndex] = useState<number>(() =>
    safeCount > 0 ? clamp(initialIndex, 0, safeCount - 1) : 0
  );
  const [transform, setTransform] = useState<{
    scale: number;
    pan: { x: number; y: number };
  }>({
    scale: 1,
    pan: { x: 0, y: 0 },
  });
  const { scale, pan } = transform;
  const [gesturing, setGesturing] = useState<boolean>(false);
  const [downloading, setDownloading] = useState<boolean>(false);
  const [fallbackRawKeys, setFallbackRawKeys] = useState<Record<number, boolean>>({});
  const [originalUrlByRaw, setOriginalUrlByRaw] = useState<Record<string, string>>({});
  const [failedOriginalRaws, setFailedOriginalRaws] = useState<Record<string, boolean>>({});
  const [evictedOriginalRaws, setEvictedOriginalRaws] = useState<Record<string, boolean>>({});
  const [offlineOriginalHints, setOfflineOriginalHints] = useState<Record<string, string>>({});
  const [originUnavailableHints, setOriginUnavailableHints] = useState<Record<string, string>>({});
  const [loadingOriginalRaw, setLoadingOriginalRaw] = useState<string | null>(null);
  const [imgBrokenIdx, setImgBrokenIdx] = useState<number | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const brokenBlobUrlsRef = useRef<Set<string>>(new Set());
  const retriedOriginalRawRef = useRef<Set<string>>(new Set());
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragOriginRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const pinchOriginRef = useRef<{
    dist: number;
    scale: number;
    midX: number;
    midY: number;
    px: number;
    py: number;
  } | null>(null);
  const suppressCloseClickRef = useRef<boolean>(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOriginalUnavailableRef = useRef(onOriginalUnavailable);
  onOriginalUnavailableRef.current = onOriginalUnavailable;
  const hasOverlayAboveRef = useRef(hasOverlayAbove);
  hasOverlayAboveRef.current = hasOverlayAbove;

  // High-priority Android back handler so system back closes lightbox before leaving chat
  useEffect(() => {
    if (safeCount <= 0) return;
    return registerCatLinkBackHandler(
      () => {
        if (hasOverlayAboveRef.current) return false;
        onCloseRef.current();
        return true;
      },
      45,
      () => !hasOverlayAboveRef.current
    );
  }, [safeCount]);

  const clampPan = useCallback(
    (x: number, y: number, targetScale: number): { x: number; y: number } => {
      if (targetScale <= 1) return { x: 0, y: 0 };
      const stage = stageRef.current;
      const img = imgRef.current;
      const stageW = stage?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 360);
      const stageH = stage?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 640);
      const baseW = img?.offsetWidth || 0;
      const baseH = img?.offsetHeight || 0;
      const maxX =
        baseW > 0
          ? Math.max(0, (baseW * targetScale - stageW) / 2)
          : Math.max(0, (stageW * (targetScale - 1)) / 2);
      const maxY =
        baseH > 0
          ? Math.max(0, (baseH * targetScale - stageH) / 2)
          : Math.max(0, (stageH * (targetScale - 1)) / 2);
      return {
        x: clamp(x, -maxX, maxX),
        y: clamp(y, -maxY, maxY),
      };
    },
    []
  );

  const clearPointers = useCallback(() => {
    pointersRef.current.clear();
    dragOriginRef.current = null;
    pinchOriginRef.current = null;
    setGesturing(false);
  }, []);

  useEffect(() => {
    if (safeCount > 0) {
      setIndex(clamp(initialIndex, 0, safeCount - 1));
      setTransform({ scale: 1, pan: { x: 0, y: 0 } });
      setFallbackRawKeys({});
      setFailedOriginalRaws({});
      setEvictedOriginalRaws({});
      setOfflineOriginalHints({});
      setImgBrokenIdx(null);
      brokenBlobUrlsRef.current.clear();
      retriedOriginalRawRef.current.clear();
      clearPointers();
    }
  }, [clearPointers, initialIndex, safeCount]);

  // Keep pan clamped on viewport resize
  useEffect(() => {
    const onResize = () => {
      setTransform((prev) => ({
        scale: prev.scale,
        pan: clampPan(prev.pan.x, prev.pan.y, prev.scale),
      }));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampPan]);

  const resetTransform = useCallback(() => {
    setTransform({ scale: 1, pan: { x: 0, y: 0 } });
    clearPointers();
  }, [clearPointers]);

  const goPrev = useCallback(() => {
    if (safeCount <= 1) return;
    setImgBrokenIdx(null);
    setIndex((prev) => (prev - 1 + safeCount) % safeCount);
    resetTransform();
  }, [resetTransform, safeCount]);

  const goNext = useCallback(() => {
    if (safeCount <= 1) return;
    setImgBrokenIdx(null);
    setIndex((prev) => (prev + 1) % safeCount);
    resetTransform();
  }, [resetTransform, safeCount]);

  const adjustScale = useCallback(
    (delta: number) => {
      setTransform((prev) => {
        const nextScale = clamp(Number((prev.scale + delta).toFixed(2)), MIN_SCALE, MAX_SCALE);
        if (nextScale <= 1) {
          return { scale: nextScale, pan: { x: 0, y: 0 } };
        }
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          pan: clampPan(prev.pan.x * ratio, prev.pan.y * ratio, nextScale),
        };
      });
    },
    [clampPan]
  );

  // Keyboard navigation & zoom shortcuts (yield when an overlay modal or text input is focused)
  useEffect(() => {
    if (hasOverlayAbove) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || hasCatLinkBackHandlerAbove(45)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          Boolean(target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')))
      ) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        adjustScale(0.25);
      } else if (e.key === "-") {
        e.preventDefault();
        adjustScale(-0.25);
      } else if (e.key === "0") {
        e.preventDefault();
        resetTransform();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [adjustScale, goNext, goPrev, hasOverlayAbove, onClose, resetTransform]);

  // Smooth wheel zoom on image viewport
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      adjustScale(e.deltaY < 0 ? 0.2 : -0.2);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [adjustScale]);

  const safeIdx = safeCount > 0 ? clamp(index, 0, safeCount - 1) : 0;
  const current = safeCount > 0 ? images[safeIdx] : null;
  const currentRawUrl = current?.rawUrl || "";
  const needsOriginalUpgrade = Boolean(
    current && currentRawUrl && currentRawUrl !== current.url && loadOriginalImageUrl
  );
  const resolvedOriginalUrl = currentRawUrl ? originalUrlByRaw[currentRawUrl] || null : null;
  const isOriginalLoading = Boolean(
    needsOriginalUpgrade && !resolvedOriginalUrl && loadingOriginalRaw === currentRawUrl
  );
  const isOriginalEvicted = Boolean(currentRawUrl && evictedOriginalRaws[currentRawUrl]);
  const offlineOriginalHint = currentRawUrl ? offlineOriginalHints[currentRawUrl] || "" : "";
  const originUnavailableHint = currentRawUrl ? originUnavailableHints[currentRawUrl] || "" : "";
  const isShowingOriginal = Boolean(
    current &&
      !isOriginalEvicted &&
      !offlineOriginalHint &&
      !originUnavailableHint &&
      (resolvedOriginalUrl ||
        !currentRawUrl ||
        currentRawUrl === current.url ||
        Boolean(fallbackRawKeys[safeIdx]))
  );

  // Silently upgrade thumbnail preview -> 100% original resolution in background without blank flash
  useEffect(() => {
    if (!current || !currentRawUrl || !loadOriginalImageUrl || currentRawUrl === current.url) {
      return;
    }
    if (originalUrlByRaw[currentRawUrl] || failedOriginalRaws[currentRawUrl]) return;

    let cancelled = false;
    setLoadingOriginalRaw(currentRawUrl);

    void loadOriginalImageUrl(currentRawUrl)
      .then((origUrl) => {
        if (cancelled) return;
        if (origUrl === ORIGINAL_EVICTED_SENTINEL) {
          // Original rolled off 512MiB LRU pool while persistent thumbnail remains intact — keep crisp thumbnail cleanly!
          setEvictedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
          onOriginalUnavailableRef.current?.(currentRawUrl, "电脑原图已回收");
          return;
        }
        if (origUrl.startsWith(SOURCE_OFFLINE_SENTINEL_PREFIX)) {
          const hint = origUrl.slice(SOURCE_OFFLINE_SENTINEL_PREFIX.length) || "来源设备当前离线，上线后可自动拉取";
          setOfflineOriginalHints((prev) => ({ ...prev, [currentRawUrl]: hint }));
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
          return;
        }
        if (origUrl.startsWith(ORIGIN_UNAVAILABLE_SENTINEL_PREFIX)) {
          const hint =
            origUrl.slice(ORIGIN_UNAVAILABLE_SENTINEL_PREFIX.length).trim() ||
            "电脑原图已不可用，当前展示高清缩略图";
          setOriginUnavailableHints((prev) => ({ ...prev, [currentRawUrl]: hint }));
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
          onOriginalUnavailableRef.current?.(currentRawUrl, hint);
          return;
        }
        if (!origUrl || brokenBlobUrlsRef.current.has(origUrl)) {
          // Stale or empty blob URL — fall back cleanly to safe rawUrl instead of looping
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
          return;
        }
        // Pre-decode full-res image offscreen before swapping src to guarantee 0ms flicker-free transition
        const preloader = new Image();
        preloader.onload = () => {
          if (cancelled) return;
          setOriginalUrlByRaw((prev) =>
            prev[currentRawUrl] === origUrl ? prev : { ...prev, [currentRawUrl]: origUrl }
          );
          setOfflineOriginalHints((prev) => {
            if (!prev[currentRawUrl]) return prev;
            const copy = { ...prev };
            delete copy[currentRawUrl];
            return copy;
          });
          setEvictedOriginalRaws((prev) => {
            if (!prev[currentRawUrl]) return prev;
            const copy = { ...prev };
            delete copy[currentRawUrl];
            return copy;
          });
          setImgBrokenIdx((prev) => (prev === safeIdx ? null : prev));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
        };
        preloader.onerror = () => {
          if (cancelled) return;
          if (origUrl.startsWith("blob:")) {
            brokenBlobUrlsRef.current.add(origUrl);
          }
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
        };
        preloader.src = origUrl;
      })
      .catch(() => {
        if (!cancelled) {
          setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
          setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
          setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
        }
      });

    return () => {
      cancelled = true;
      setLoadingOriginalRaw((prev) => (prev === currentRawUrl ? null : prev));
    };
  }, [current, currentRawUrl, failedOriginalRaws, loadOriginalImageUrl, originalUrlByRaw, safeIdx]);

  const displayUrl = current
    ? resolvedOriginalUrl ||
      (fallbackRawKeys[safeIdx] && current.rawUrl ? current.rawUrl : current.url)
    : "";

  const handleRetryOfflineOriginal = useCallback(() => {
    if (!currentRawUrl) return;
    retriedOriginalRawRef.current.delete(currentRawUrl);
    setOfflineOriginalHints((prev) => {
      if (!prev[currentRawUrl]) return prev;
      const copy = { ...prev };
      delete copy[currentRawUrl];
      return copy;
    });
    setEvictedOriginalRaws((prev) => {
      if (!prev[currentRawUrl]) return prev;
      const copy = { ...prev };
      delete copy[currentRawUrl];
      return copy;
    });
    setFailedOriginalRaws((prev) => {
      if (!prev[currentRawUrl]) return prev;
      const copy = { ...prev };
      delete copy[currentRawUrl];
      return copy;
    });
  }, [currentRawUrl]);

  const handleDownload = async () => {
    if (!current || downloading) return;
    if (onSaveImageToDevice) {
      setDownloading(true);
      try {
        await onSaveImageToDevice({
          url: displayUrl || current.url,
          rawUrl: current.rawUrl,
          name: current.name,
          isOriginalBlob: Boolean(
            resolvedOriginalUrl &&
              displayUrl === resolvedOriginalUrl &&
              !brokenBlobUrlsRef.current.has(resolvedOriginalUrl)
          ),
          originalUnavailableHint: isOriginalEvicted
            ? "电脑原图已回收"
            : originUnavailableHint || offlineOriginalHint || undefined,
        });
      } finally {
        setDownloading(false);
      }
      return;
    }
    const filename = current.name || `image-${safeIdx + 1}.png`;
    const isOfflineOriginal = Boolean(offlineOriginalHint);
    const isOriginUnavailable = Boolean(originUnavailableHint);
    // When original rolled off 512 MiB LRU pool (410) or origin file is unavailable, download the crisp persistent thumbnail
    const preferThumbHref = isOriginalEvicted || isOriginUnavailable ? current.url : "";
    const originalHref = preferThumbHref || current.rawUrl || current.url;
    const candidateBlobUrl =
      resolvedOriginalUrl && !brokenBlobUrlsRef.current.has(resolvedOriginalUrl)
        ? resolvedOriginalUrl
        : (isOriginalEvicted || isOfflineOriginal || isOriginUnavailable) &&
            current.url.startsWith("blob:") &&
            !brokenBlobUrlsRef.current.has(current.url)
          ? current.url
          : null;

    // Android WebView cannot open/download synthetic blob: URLs directly.
    // When we already hold the offline-cached original/thumb blob (<= 16 MiB), bridge it as data:image/...
    // so saving to Downloads/CatLink succeeds even while the source PC is powered off.
    if (detectPlatform() === "android") {
      if (candidateBlobUrl) {
        setDownloading(true);
        try {
          const resp = await fetch(candidateBlobUrl);
          if (resp.ok) {
            const rawBlob = await resp.blob();
            if (rawBlob.size > 0 && rawBlob.size <= 16 * 1024 * 1024) {
              const lowerName = filename.toLowerCase();
              const inferredMime =
                rawBlob.type && rawBlob.type.startsWith("image/")
                  ? rawBlob.type
                  : lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")
                    ? "image/jpeg"
                    : lowerName.endsWith(".webp")
                      ? "image/webp"
                      : lowerName.endsWith(".gif")
                        ? "image/gif"
                        : lowerName.endsWith(".bmp")
                          ? "image/bmp"
                          : lowerName.endsWith(".avif")
                            ? "image/avif"
                            : "image/png";
              const typedBlob =
                rawBlob.type === inferredMime ? rawBlob : new Blob([rawBlob], { type: inferredMime });
              const dataUrl = await new Promise<string | null>((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () =>
                  resolve(typeof reader.result === "string" ? reader.result : null);
                reader.onerror = () => resolve(null);
                reader.readAsDataURL(typedBlob);
              });
              if (dataUrl && dataUrl.startsWith("data:image/")) {
                const res = await saveAttachmentToDevice({
                  url: dataUrl,
                  fileName: filename,
                  mimeHint: inferredMime,
                  revealInFolder: false,
                });
                if (res.ok) {
                  return;
                }
              }
            }
          }
        } catch {
          // Fall through to native bridge URL download
        } finally {
          setDownloading(false);
        }
      }
      if ((isOriginalEvicted || isOfflineOriginal || isOriginUnavailable) && current.rawUrl) {
        const thumbHref = current.rawUrl.includes("variant=thumb")
          ? current.rawUrl
          : `${current.rawUrl}${current.rawUrl.includes("?") ? "&" : "?"}variant=thumb`;
        triggerDirectDownload(thumbHref, filename);
      } else {
        triggerDirectDownload(originalHref, filename);
      }
      return;
    }

    setDownloading(true);
    let sourceOfflineBlocked = false;
    try {
      let blob: Blob | null = null;
      if (candidateBlobUrl) {
        try {
          const resp = await fetch(candidateBlobUrl);
          if (resp.ok) {
            const b = await resp.blob();
            if (b.size > 0) blob = b;
          }
        } catch {
          // Cached blob: URL was evicted/revoked — evict stale entry and fall back to original rawUrl
          brokenBlobUrlsRef.current.add(candidateBlobUrl);
          if (currentRawUrl) {
            setOriginalUrlByRaw((prev) => {
              if (prev[currentRawUrl] !== candidateBlobUrl) return prev;
              const copy = { ...prev };
              delete copy[currentRawUrl];
              return copy;
            });
          }
        }
      }
      if (!blob && originalHref && originalHref !== candidateBlobUrl) {
        const rawResp = await fetch(originalHref);
        if (rawResp.ok) {
          const b = await rawResp.blob();
          if (b.size > 0) {
            blob = b;
            if (currentRawUrl && isOfflineOriginal) {
              setOfflineOriginalHints((prev) => {
                if (!prev[currentRawUrl]) return prev;
                const copy = { ...prev };
                delete copy[currentRawUrl];
                return copy;
              });
              setFailedOriginalRaws((prev) => {
                if (!prev[currentRawUrl]) return prev;
                const copy = { ...prev };
                delete copy[currentRawUrl];
                return copy;
              });
            }
          }
        } else if (
          (rawResp.status === 410 ||
            rawResp.status === 503 ||
            rawResp.status === 409 ||
            rawResp.status === 404 ||
            rawResp.status === 403) &&
          current.url &&
          current.url !== originalHref
        ) {
          if (rawResp.status === 503) sourceOfflineBlocked = true;
          const thumbResp = await fetch(current.url);
          if (thumbResp.ok) {
            const b = await thumbResp.blob();
            if (b.size > 0) blob = b;
          }
        } else if (rawResp.status === 503) {
          sourceOfflineBlocked = true;
        }
      }
      if (blob) {
        const tmpUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = tmpUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(tmpUrl), 1500);
        return;
      }
    } catch {
      // Fallback below
    } finally {
      setDownloading(false);
    }

    if (sourceOfflineBlocked || isOfflineOriginal || isOriginUnavailable) {
      if (current.url && current.url !== originalHref) {
        triggerDirectDownload(current.url, filename);
      }
      return;
    }
    triggerDirectDownload(isOriginalEvicted || isOriginUnavailable ? current.url : originalHref, filename);
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      if (scale > 1 || e.pointerType === "touch") {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore pointer capture failure
        }
      }
      if (scale > 1) {
        dragOriginRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
        setGesturing(true);
      } else {
        dragOriginRef.current = null;
      }
      pinchOriginRef.current = null;
    } else if (pointersRef.current.size === 2) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture failure
      }
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      pinchOriginRef.current = { dist, scale, midX, midY, px: pan.x, py: pan.y };
      dragOriginRef.current = null;
      suppressCloseClickRef.current = true;
      setGesturing(true);
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size >= 2 && pinchOriginRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const origin = pinchOriginRef.current;
      const nextScale = clamp(
        Number((origin.scale * (dist / origin.dist)).toFixed(3)),
        MIN_SCALE,
        MAX_SCALE
      );
      const ratio = nextScale / origin.scale;
      const rawX = origin.px * ratio + (midX - origin.midX);
      const rawY = origin.py * ratio + (midY - origin.midY);
      suppressCloseClickRef.current = true;
      setTransform({
        scale: nextScale,
        pan: clampPan(rawX, rawY, nextScale),
      });
      return;
    }

    if (pointersRef.current.size === 1 && dragOriginRef.current) {
      const origin = dragOriginRef.current;
      const dx = e.clientX - origin.x;
      const dy = e.clientY - origin.y;
      if (Math.hypot(dx, dy) > 6) {
        suppressCloseClickRef.current = true;
      }
      setTransform((prev) => ({
        scale: prev.scale,
        pan: clampPan(origin.px + dx, origin.py + dy, prev.scale),
      }));
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (pointersRef.current.size === 1) {
      const rem = Array.from(pointersRef.current.values())[0];
      const latest = transformRef.current;
      pinchOriginRef.current = null;
      if (latest.scale > 1) {
        dragOriginRef.current = { x: rem.x, y: rem.y, px: latest.pan.x, py: latest.pan.y };
      } else {
        dragOriginRef.current = null;
        setGesturing(false);
      }
    } else if (pointersRef.current.size === 0) {
      dragOriginRef.current = null;
      pinchOriginRef.current = null;
      setGesturing(false);
    }
  };

  if (!current) {
    return <></>;
  }

  const lightboxNode = (
    <div
      className="fixed inset-0 z-[60] bg-black/85 backdrop-blur-md flex flex-col select-none"
      onClick={() => {
        if (suppressCloseClickRef.current) {
          suppressCloseClickRef.current = false;
          return;
        }
        onClose();
      }}
    >
      {/* Floating top control bar */}
      <div
        className="w-full max-w-full px-3 sm:px-5 pb-2 flex items-center justify-between gap-2 z-20 pointer-events-none"
        style={{ paddingTop: "calc(12px + var(--safe-top))" }}
      >
        {/* Zoom controls */}
        <div
          className="pointer-events-auto flex items-center gap-1 px-2 py-1 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => adjustScale(-0.25)}
            disabled={scale <= MIN_SCALE}
            title="缩小 (-)"
            aria-label="缩小"
            className="spring-btn p-1.5 rounded-full hover:bg-white/15 disabled:opacity-35 cursor-pointer"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={resetTransform}
            title="重置为 1:1 (0)"
            className="px-2 py-0.5 rounded-full text-[11.5px] font-mono hover:bg-white/15 cursor-pointer min-w-[48px] text-center"
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            onClick={() => adjustScale(0.25)}
            disabled={scale >= MAX_SCALE}
            title="放大 (+)"
            aria-label="放大"
            className="spring-btn p-1.5 rounded-full hover:bg-white/15 disabled:opacity-35 cursor-pointer"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={resetTransform}
            title="1:1 重置"
            aria-label="1:1 重置"
            className="spring-btn hidden sm:inline-flex p-1.5 rounded-full hover:bg-white/15 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Forward, External share, Sticker save, download & close actions */}
        <div
          className="pointer-events-auto flex items-center gap-1 sm:gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {onForwardImage && (
            <button
              type="button"
              onClick={() =>
                onForwardImage({
                  url: displayUrl || current.url,
                  rawUrl: current.rawUrl,
                  name: current.name,
                })
              }
              title="将当前图片转发给猫猫连线其他对话或文件传输助手"
              aria-label="转发图片到其他对话"
              className="spring-btn flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] hover:bg-white/22 cursor-pointer shrink-0"
            >
              <Forward className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">转发</span>
            </button>
          )}
          {onShareImageExternal && (
            <button
              type="button"
              onClick={() =>
                onShareImageExternal({
                  url: displayUrl || current.url,
                  rawUrl: current.rawUrl,
                  name: current.name,
                  isOriginalBlob: Boolean(
                    resolvedOriginalUrl &&
                      displayUrl === resolvedOriginalUrl &&
                      !brokenBlobUrlsRef.current.has(resolvedOriginalUrl)
                  ),
                  originalUnavailableHint: isOriginalEvicted
                    ? "电脑原图已回收"
                    : originUnavailableHint || offlineOriginalHint || undefined,
                })
              }
              title={
                detectPlatform() === "android"
                  ? "直接分享给 QQ / 微信等外部应用"
                  : detectPlatform() === "tauri"
                    ? "保存并打开文件夹（便于直接发给 QQ / 微信）"
                    : "分享或保存图片"
              }
              aria-label="分享图片到其他应用"
              className="spring-btn flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] hover:bg-white/22 cursor-pointer shrink-0"
            >
              <Share2 className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">
                {detectPlatform() === "android" ? "分享外部" : "分享"}
              </span>
            </button>
          )}
          {onSaveAsSticker && (
            <button
              type="button"
              onClick={() =>
                onSaveAsSticker({
                  url: displayUrl || current.url,
                  rawUrl: current.rawUrl,
                  name: current.name,
                })
              }
              title="将当前图片加入我的表情包（可自定义标记）"
              aria-label="加入表情包"
              className="spring-btn flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] hover:bg-white/22 cursor-pointer shrink-0"
            >
              <SmilePlus className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">加入表情包</span>
            </button>
          )}
          <button
            type="button"
            disabled={downloading}
            onClick={() => void handleDownload()}
            title={
              originUnavailableHint
                ? "电脑原图已不可用，点击保存高清缩略图"
                : offlineOriginalHint
                  ? "来源设备离线，尝试拉取或保存高清缩略图"
                  : "下载保存原图"
            }
            aria-label={originUnavailableHint || offlineOriginalHint ? "保存缩略图" : "下载原图"}
            className="spring-btn flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] hover:bg-white/20 cursor-pointer disabled:opacity-50 shrink-0"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">{downloading ? "保存中..." : "下载"}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            title="关闭 (Esc)"
            aria-label="关闭灯箱"
            className="spring-btn w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white flex items-center justify-center hover:bg-white/20 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main image stage with optional prev/next arrows & pinch-to-zoom */}
      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden px-4 sm:px-14 touch-none"
      >
        {safeCount > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            aria-label="上一张"
            title="上一张 (←)"
            className="spring-btn absolute left-2.5 sm:left-5 z-20 w-10 h-10 rounded-full bg-black/45 hover:bg-black/65 border border-white/20 text-white flex items-center justify-center cursor-pointer backdrop-blur-md"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}

        {imgBrokenIdx === safeIdx ? (
          <div
            onClick={(e) => e.stopPropagation()}
            className="px-5 py-4 rounded-2xl bg-white/10 border border-white/15 backdrop-blur-md text-white text-center space-y-2 max-w-[300px]"
          >
            <div className="text-[13px] font-medium">原图加载失败</div>
            <div className="text-[11px] opacity-75 break-all">{current.name || "图片资源不可用"}</div>
            <button
              type="button"
              onClick={() => {
                setImgBrokenIdx(null);
                if (currentRawUrl) {
                  retriedOriginalRawRef.current.delete(currentRawUrl);
                  setFailedOriginalRaws((prev) => {
                    const copy = { ...prev };
                    delete copy[currentRawUrl];
                    return copy;
                  });
                  setOriginalUrlByRaw((prev) => {
                    const copy = { ...prev };
                    delete copy[currentRawUrl];
                    return copy;
                  });
                  setOfflineOriginalHints((prev) => {
                    if (!prev[currentRawUrl]) return prev;
                    const copy = { ...prev };
                    delete copy[currentRawUrl];
                    return copy;
                  });
                  setEvictedOriginalRaws((prev) => {
                    if (!prev[currentRawUrl]) return prev;
                    const copy = { ...prev };
                    delete copy[currentRawUrl];
                    return copy;
                  });
                }
                if (!offlineOriginalHint) {
                  setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
                }
              }}
              className="spring-btn px-3.5 py-1 rounded-full text-[11.5px] font-medium bg-white/20 hover:bg-white/30 cursor-pointer"
            >
              重新加载
            </button>
          </div>
        ) : (
          <img
            key={`${safeIdx}:${displayUrl}`}
            ref={imgRef}
            src={displayUrl}
            alt={current.name || "原图预览"}
            draggable={false}
            onClick={(e) => {
              e.stopPropagation();
              if (suppressCloseClickRef.current) {
                suppressCloseClickRef.current = false;
              }
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (scale > 1.05) {
                resetTransform();
              } else {
                setTransform({ scale: 2, pan: clampPan(0, 0, 2) });
              }
            }}
            onError={() => {
              // Case 1: LRU-evicted cached original blob: URL failed — evict stale entry and retry once, then fall back to rawUrl
              if (resolvedOriginalUrl && displayUrl === resolvedOriginalUrl && currentRawUrl) {
                if (resolvedOriginalUrl.startsWith("blob:")) {
                  brokenBlobUrlsRef.current.add(resolvedOriginalUrl);
                }
                setOriginalUrlByRaw((prev) => {
                  if (!prev[currentRawUrl]) return prev;
                  const copy = { ...prev };
                  delete copy[currentRawUrl];
                  return copy;
                });
                if (!retriedOriginalRawRef.current.has(currentRawUrl) && loadOriginalImageUrl) {
                  retriedOriginalRawRef.current.add(currentRawUrl);
                  // Clearing originalUrlByRaw re-triggers the upgrade effect to fetch a fresh original ObjectURL
                  return;
                }
                setFailedOriginalRaws((prev) => ({ ...prev, [currentRawUrl]: true }));
                setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
                return;
              }
              // Case 2: Initial thumbnail blob: URL failed — fall back directly to safe rawUrl
              if (current.rawUrl && !fallbackRawKeys[safeIdx] && displayUrl !== current.rawUrl) {
                setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
                return;
              }
              // Case 3: Safe rawUrl itself failed to load
              setImgBrokenIdx(safeIdx);
            }}
            className="max-w-full max-h-full rounded-xl shadow-2xl object-contain touch-none"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
              transition: gesturing ? "none" : "transform 160ms var(--smooth-ease)",
              cursor: scale > 1 ? (gesturing ? "grabbing" : "grab") : "zoom-in",
            }}
          />
        )}

        {safeCount > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            aria-label="下一张"
            title="下一张 (→)"
            className="spring-btn absolute right-2.5 sm:right-5 z-20 w-10 h-10 rounded-full bg-black/45 hover:bg-black/65 border border-white/20 text-white flex items-center justify-center cursor-pointer backdrop-blur-md"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Bottom caption pill: "1 / 3" + filename */}
      <div
        className="w-full px-4 pt-2 flex justify-center z-20 pointer-events-none"
        style={{ paddingBottom: "calc(14px + var(--safe-bottom))" }}
      >
        <div
          className="pointer-events-auto max-w-[92vw] px-3.5 py-1.5 rounded-2xl bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] flex items-center justify-center gap-x-2.5 gap-y-1 flex-wrap min-w-0"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="font-mono font-semibold shrink-0 px-2 py-0.5 rounded-full bg-white/15 text-[11px]">
            {index + 1} / {safeCount}
          </span>
          {isOriginalLoading ? (
            <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-400/20 border border-sky-300/35 text-sky-200 text-[10.5px]">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>加载原图</span>
            </span>
          ) : isOriginalEvicted ? (
            <span
              title="该历史原图已按电脑原图池配额自动滚动回收，已保留常驻高清缩略图"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400/20 border border-amber-300/35 text-amber-200 text-[10.5px] font-medium"
            >
              <span>高清缩略图（原图已回收）</span>
            </span>
          ) : originUnavailableHint ? (
            <span
              title={`${originUnavailableHint}（当前展示高清缩略图）`}
              className="inline-flex items-center px-2.5 py-0.5 rounded-xl bg-amber-400/20 border border-amber-300/35 text-amber-100 text-[10.5px] font-medium leading-snug whitespace-normal break-words text-left max-w-full"
            >
              {originUnavailableHint}（当前为高清缩略图）
            </span>
          ) : offlineOriginalHint ? (
            <button
              type="button"
              onClick={handleRetryOfflineOriginal}
              title={`${offlineOriginalHint}（点击重试拉取原图）`}
              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-xl bg-amber-400/20 hover:bg-amber-400/30 border border-amber-300/35 text-amber-200 text-[10.5px] font-medium leading-snug whitespace-normal break-words max-w-full cursor-pointer text-left"
            >
              <RotateCcw className="w-2.5 h-2.5 shrink-0" />
              <span>{offlineOriginalHint}</span>
            </button>
          ) : isShowingOriginal ? (
            <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-400/20 border border-emerald-300/35 text-emerald-200 text-[10.5px] font-medium">
              <Sparkles className="w-2.5 h-2.5" />
              <span>原图</span>
            </span>
          ) : null}
          <span className="truncate opacity-90">{current.name || "未命名图片"}</span>
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(lightboxNode, document.body) : lightboxNode;
}
