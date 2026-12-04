import {
  ChevronLeft,
  ChevronRight,
  Download,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { detectPlatform } from "../api/platform";

export interface LightboxImageItem {
  url: string;
  rawUrl?: string;
  name: string;
}

export interface ImageLightboxModalProps {
  images: LightboxImageItem[];
  initialIndex: number;
  onClose: () => void;
}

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

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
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
    setIndex((prev) => (prev - 1 + safeCount) % safeCount);
    resetTransform();
  }, [resetTransform, safeCount]);

  const goNext = useCallback(() => {
    if (safeCount <= 1) return;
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

  // Keyboard navigation & zoom shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft") {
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
  }, [adjustScale, goNext, goPrev, onClose, resetTransform]);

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
  const displayUrl = current
    ? fallbackRawKeys[safeIdx] && current.rawUrl
      ? current.rawUrl
      : current.url
    : "";

  const handleDownload = async () => {
    if (!current || downloading) return;
    const filename = current.name || `image-${safeIdx + 1}.png`;
    const fallbackHref = current.rawUrl || current.url;

    // Android WebView cannot open/download synthetic blob: URLs reliably
    if (detectPlatform() === "android") {
      triggerDirectDownload(fallbackHref, filename);
      return;
    }

    setDownloading(true);
    try {
      const resp = await fetch(displayUrl || current.url);
      if (resp.ok) {
        const blob = await resp.blob();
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
      // Fallback to rawUrl / url direct download below
    } finally {
      setDownloading(false);
    }

    triggerDirectDownload(fallbackHref, filename);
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

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex flex-col select-none"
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
            className="spring-btn p-1.5 rounded-full hover:bg-white/15 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Download & close actions */}
        <div
          className="pointer-events-auto flex items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            disabled={downloading}
            onClick={() => void handleDownload()}
            title="下载保存原图"
            aria-label="下载原图"
            className="spring-btn flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] hover:bg-white/20 cursor-pointer disabled:opacity-50"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">{downloading ? "保存中..." : "下载"}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            title="关闭 (Esc)"
            aria-label="关闭灯箱"
            className="spring-btn w-9 h-9 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white flex items-center justify-center hover:bg-white/20 cursor-pointer"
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

        <img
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
            if (current.rawUrl && !fallbackRawKeys[safeIdx] && current.rawUrl !== current.url) {
              setFallbackRawKeys((prev) => ({ ...prev, [safeIdx]: true }));
            }
          }}
          className="max-w-full max-h-full rounded-xl shadow-2xl object-contain touch-none"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
            transition: gesturing ? "none" : "transform 160ms var(--smooth-ease)",
            cursor: scale > 1 ? (gesturing ? "grabbing" : "grab") : "zoom-in",
          }}
        />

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
          className="pointer-events-auto max-w-[90vw] px-3.5 py-1.5 rounded-full bg-white/12 border border-white/15 backdrop-blur-md text-white text-[12px] flex items-center gap-2.5 min-w-0"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="font-mono font-semibold shrink-0 px-2 py-0.5 rounded-full bg-white/15 text-[11px]">
            {index + 1} / {safeCount}
          </span>
          <span className="truncate opacity-90">{current.name || "未命名图片"}</span>
        </div>
      </div>
    </div>
  );
}
