import {
  Check,
  Image as ImageIcon,
  LayoutList,
  Loader2,
  MessageSquare,
  RotateCcw,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import { formatBytes } from "../utils/themeSchedule";

export type WallpaperOverlayMode = "chat" | "list" | "settings" | "clean";

export interface WallpaperCropResult {
  dataUrl: string;
  approxBytes: number;
  width: number;
  height: number;
}

export interface WallpaperCropModalProps {
  file: File;
  title: string;
  targetAspect: number;
  previewMode?: "chat" | "list" | "settings";
  onConfirm: (result: WallpaperCropResult) => void;
  onCancel: () => void;
}

const MIN_ZOOM = 1.0;
const MAX_ZOOM = 4.0;
const MAX_EXPORT_EDGE = 1600;
const EXPORT_QUALITY = 0.84;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function WallpaperCropModal({
  file,
  title,
  targetAspect,
  previewMode = "chat",
  onConfirm,
  onCancel,
}: WallpaperCropModalProps): JSX.Element {
  const maskId = useId();
  const safeAspect = useMemo(() => {
    const raw = Number.isFinite(targetAspect) && targetAspect > 0 ? targetAspect : 9 / 19.5;
    return clamp(raw, 0.24, 2.5);
  }, [targetAspect]);

  const [objectUrl, setObjectUrl] = useState<string>("");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 320, h: 380 });
  const [overlayMode, setOverlayMode] = useState<WallpaperOverlayMode>(previewMode);
  const [cropTransform, setCropTransform] = useState<{
    zoom: number;
    offset: { x: number; y: number };
  }>({
    zoom: 1.0,
    offset: { x: 0, y: 0 },
  });
  const [dragging, setDragging] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const pinchStartRef = useRef<{
    dist: number;
    zoom: number;
    midX: number;
    midY: number;
    ox: number;
    oy: number;
  } | null>(null);

  const { zoom, offset } = cropTransform;

  // Sync default overlay mode when prop changes
  useEffect(() => {
    setOverlayMode(previewMode);
  }, [previewMode]);

  // Strict ObjectURL lifecycle management (zero memory leaks)
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setNaturalSize(null);
    setLoadError(null);
    setCropTransform({ zoom: 1.0, offset: { x: 0, y: 0 } });
    setSaving(false);

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  // Esc key & Android back dismissal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(56)) return;
      e.preventDefault();
      e.stopPropagation();
      onCancelRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCancelRef.current();
      return true;
    }, 56);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, []);

  // Observe responsive stage dimensions so frame fits 360px phones & wide desktops identically
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        setStageSize((prev) =>
          Math.abs(prev.w - rect.width) < 1 && Math.abs(prev.h - rect.height) < 1
            ? prev
            : { w: Math.round(rect.width), h: Math.round(rect.height) }
        );
      }
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Compute crisp centered crop frame inside stage with generous dark surround
  const frameRect = useMemo(() => {
    const padX = stageSize.w < 340 ? 14 : 20;
    const padY = stageSize.h < 320 ? 14 : 20;
    const availW = Math.max(80, stageSize.w - padX * 2);
    const availH = Math.max(80, stageSize.h - padY * 2);

    let frameW = availW;
    let frameH = frameW / safeAspect;
    if (frameH > availH) {
      frameH = availH;
      frameW = frameH * safeAspect;
    }
    frameW = Math.max(72, Math.round(frameW));
    frameH = Math.max(72, Math.round(frameH));
    const frameX = Math.round((stageSize.w - frameW) / 2);
    const frameY = Math.round((stageSize.h - frameH) / 2);
    return { x: frameX, y: frameY, w: frameW, h: frameH };
  }, [stageSize.w, stageSize.h, safeAspect]);

  const baseScale = useMemo(() => {
    if (!naturalSize) return 1;
    return Math.max(
      frameRect.w / Math.max(1, naturalSize.w),
      frameRect.h / Math.max(1, naturalSize.h)
    );
  }, [frameRect.w, frameRect.h, naturalSize]);

  const clampOffsetForZoom = useCallback(
    (x: number, y: number, targetZoom: number): { x: number; y: number } => {
      if (!naturalSize) return { x: 0, y: 0 };
      const bScale = Math.max(
        frameRect.w / Math.max(1, naturalSize.w),
        frameRect.h / Math.max(1, naturalSize.h)
      );
      const dispW = naturalSize.w * bScale * targetZoom;
      const dispH = naturalSize.h * bScale * targetZoom;
      const maxX = Math.max(0, (dispW - frameRect.w) / 2);
      const maxY = Math.max(0, (dispH - frameRect.h) / 2);
      return {
        x: clamp(x, -maxX, maxX),
        y: clamp(y, -maxY, maxY),
      };
    },
    [frameRect.w, frameRect.h, naturalSize]
  );

  const effectiveOffset = useMemo(
    () => clampOffsetForZoom(offset.x, offset.y, zoom),
    [clampOffsetForZoom, offset.x, offset.y, zoom]
  );

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = clamp(Number(nextZoomRaw.toFixed(3)), MIN_ZOOM, MAX_ZOOM);
      setCropTransform((prev) => {
        if (Math.abs(nextZoom - prev.zoom) < 0.0005) return prev;
        const ratio = nextZoom / prev.zoom;
        return {
          zoom: nextZoom,
          offset: clampOffsetForZoom(prev.offset.x * ratio, prev.offset.y * ratio, nextZoom),
        };
      });
    },
    [clampOffsetForZoom]
  );

  // Non-passive wheel zoom on crop stage
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.14 : -0.14;
      setCropTransform((prev) => {
        const nextZoom = clamp(Number((prev.zoom + step).toFixed(3)), MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(nextZoom - prev.zoom) < 0.0005) return prev;
        const ratio = nextZoom / prev.zoom;
        return {
          zoom: nextZoom,
          offset: clampOffsetForZoom(prev.offset.x * ratio, prev.offset.y * ratio, nextZoom),
        };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clampOffsetForZoom]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!naturalSize) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer capture failure
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      setDragging(true);
      dragStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        ox: effectiveOffset.x,
        oy: effectiveOffset.y,
      };
      pinchStartRef.current = null;
    } else if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartRef.current = {
        dist: Math.max(1, dist),
        zoom,
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        ox: effectiveOffset.x,
        oy: effectiveOffset.y,
      };
      dragStartRef.current = null;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const start = pinchStartRef.current;
      const nextZoom = clamp(
        Number((start.zoom * (dist / start.dist)).toFixed(3)),
        MIN_ZOOM,
        MAX_ZOOM
      );
      const ratio = nextZoom / start.zoom;
      const dx = midX - start.midX;
      const dy = midY - start.midY;
      setCropTransform({
        zoom: nextZoom,
        offset: clampOffsetForZoom(start.ox * ratio + dx, start.oy * ratio + dy, nextZoom),
      });
      return;
    }

    if (pointersRef.current.size === 1 && dragStartRef.current) {
      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      const nextX = dragStartRef.current.ox + dx;
      const nextY = dragStartRef.current.oy + dy;
      setCropTransform((prev) => ({
        zoom: prev.zoom,
        offset: clampOffsetForZoom(nextX, nextY, prev.zoom),
      }));
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size === 1) {
      const remaining = Array.from(pointersRef.current.values())[0];
      dragStartRef.current = {
        x: remaining.x,
        y: remaining.y,
        ox: effectiveOffset.x,
        oy: effectiveOffset.y,
      };
      pinchStartRef.current = null;
    } else if (pointersRef.current.size === 0) {
      setDragging(false);
      dragStartRef.current = null;
      pinchStartRef.current = null;
    }
  };

  const handleReset = () => {
    setCropTransform({ zoom: 1.0, offset: { x: 0, y: 0 } });
  };

  const handleConfirm = () => {
    const img = imgRef.current;
    if (!img || !naturalSize || saving) return;
    setSaving(true);
    try {
      const totalScale = baseScale * zoom;
      const dispW = naturalSize.w * totalScale;
      const dispH = naturalSize.h * totalScale;
      const cropLeftInDisp = (dispW - frameRect.w) / 2 - effectiveOffset.x;
      const cropTopInDisp = (dispH - frameRect.h) / 2 - effectiveOffset.y;

      const sw = Math.min(naturalSize.w, frameRect.w / totalScale);
      const sh = Math.min(naturalSize.h, frameRect.h / totalScale);
      const sx = clamp(cropLeftInDisp / totalScale, 0, Math.max(0, naturalSize.w - sw));
      const sy = clamp(cropTopInDisp / totalScale, 0, Math.max(0, naturalSize.h - sh));

      const rawLong = Math.max(sw, sh);
      const outScale = rawLong > MAX_EXPORT_EDGE ? MAX_EXPORT_EDGE / rawLong : 1;
      const width = Math.max(1, Math.round(sw * outScale));
      const height = Math.max(1, Math.round(sh * outScale));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      try {
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          throw new Error("浏览器不支持 Canvas 壁纸裁剪");
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);

        let dataUrl = canvas.toDataURL("image/webp", EXPORT_QUALITY);
        if (!dataUrl.startsWith("data:image/webp")) {
          dataUrl = canvas.toDataURL("image/jpeg", EXPORT_QUALITY);
        }

        const approxBytes = Math.round((dataUrl.length * 3) / 4);
        onConfirm({ dataUrl, approxBytes, width, height });
      } finally {
        // Release offscreen canvas backing store deterministically
        canvas.width = 0;
        canvas.height = 0;
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "壁纸导出失败，请重试");
      setSaving(false);
    }
  };

  const displayW = naturalSize ? naturalSize.w * baseScale * zoom : 0;
  const displayH = naturalSize ? naturalSize.h * baseScale * zoom : 0;
  const isWideTarget = safeAspect >= 1.15;
  const isAtDefault = Math.abs(zoom - 1) < 0.001 && Math.abs(effectiveOffset.x) < 0.5 && Math.abs(effectiveOffset.y) < 0.5;

  const overlayTabs: Array<{ id: WallpaperOverlayMode; label: string; icon: JSX.Element }> = [
    { id: "chat", label: "气泡预览", icon: <MessageSquare className="w-3 h-3 shrink-0" /> },
    { id: "list", label: "列表预览", icon: <LayoutList className="w-3 h-3 shrink-0" /> },
    { id: "settings", label: "卡片预览", icon: <SlidersHorizontal className="w-3 h-3 shrink-0" /> },
    { id: "clean", label: "纯图视野", icon: <ImageIcon className="w-3 h-3 shrink-0" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-black/80 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className={`anim-pop glass-panel w-full ${
          isWideTarget ? "max-w-[540px]" : "max-w-[400px]"
        } max-h-[94dvh] rounded-[24px] p-3.5 sm:p-4 flex flex-col gap-3 shadow-2xl overflow-hidden`}
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.94)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <h2 className="text-[14.5px] font-semibold truncate m-0">{title}</h2>
            <div className="text-[11px] opacity-65 truncate">
              移动和缩放调整构图
              {naturalSize ? ` · 原图 ${naturalSize.w}×${naturalSize.h}` : ""}
              {file.size > 0 ? ` (${formatBytes(file.size)})` : ""}
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="关闭壁纸裁剪"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Overlay preview switcher */}
        <div className="flex items-center justify-center gap-1 flex-wrap">
          {overlayTabs.map((tab) => {
            const active = overlayMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setOverlayMode(tab.id)}
                className="spring-btn px-2 py-1 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                style={{
                  background: active ? "var(--accent)" : "rgba(var(--surface-muted-rgb), 0.72)",
                  color: active ? "var(--accent-text)" : "var(--text-primary)",
                  opacity: active ? 1 : 0.82,
                }}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Hidden source image kept alive for exact Canvas export */}
        {objectUrl && (
          <img
            ref={imgRef}
            src={objectUrl}
            alt="壁纸原图"
            className="hidden"
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
                setLoadError(null);
              } else {
                setLoadError("图片尺寸无效，请更换其他图片");
              }
            }}
            onError={() => {
              setLoadError("图片解码失败，请确认文件为常见图片格式");
            }}
          />
        )}

        {/* Interactive dark frosted crop stage */}
        <div
          ref={stageRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          className="relative w-full overflow-hidden rounded-[20px] select-none touch-none shadow-inner shrink"
          style={{
            height: isWideTarget
              ? "min(48dvh, 330px)"
              : safeAspect < 0.45
                ? "min(58dvh, 460px)"
                : "min(52dvh, 410px)",
            minHeight: "220px",
            background: "#070b14",
            cursor: dragging ? "grabbing" : naturalSize ? "grab" : "default",
            border: "1px solid rgba(255, 255, 255, 0.14)",
          }}
        >
          {/* Draggable & Zoomable Wallpaper Layer */}
          {naturalSize && objectUrl && (
            <img
              src={objectUrl}
              alt="壁纸裁剪预览"
              draggable={false}
              className="absolute max-w-none pointer-events-none select-none"
              style={{
                width: `${displayW}px`,
                height: `${displayH}px`,
                left: "50%",
                top: "50%",
                transform: `translate3d(calc(-50% + ${effectiveOffset.x}px), calc(-50% + ${effectiveOffset.y}px), 0)`,
              }}
            />
          )}

          {/* Loading / Error State */}
          {!naturalSize && !loadError && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80 text-[12px]">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span>正在载入壁纸...</span>
            </div>
          )}
          {loadError && (
            <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-[12px] text-rose-300 bg-black/75 z-20">
              {loadError}
            </div>
          )}

          {/* Dark outside spotlight mask + bright crisp white crop frame */}
          <svg
            width={stageSize.w}
            height={stageSize.h}
            viewBox={`0 0 ${stageSize.w} ${stageSize.h}`}
            className="absolute inset-0 w-full h-full pointer-events-none z-10"
            aria-hidden="true"
          >
            <defs>
              <mask id={maskId}>
                <rect width={stageSize.w} height={stageSize.h} fill="white" />
                <rect
                  x={frameRect.x}
                  y={frameRect.y}
                  width={frameRect.w}
                  height={frameRect.h}
                  rx={14}
                  ry={14}
                  fill="black"
                />
              </mask>
            </defs>
            <rect
              width={stageSize.w}
              height={stageSize.h}
              fill="rgba(5, 8, 16, 0.68)"
              mask={`url(#${maskId})`}
            />
            {/* Bright white frame border */}
            <rect
              x={frameRect.x}
              y={frameRect.y}
              width={frameRect.w}
              height={frameRect.h}
              rx={14}
              ry={14}
              fill="none"
              stroke="rgba(255, 255, 255, 0.94)"
              strokeWidth="1.75"
            />
            {/* Rule-of-thirds guides visible when adjusting */}
            <g opacity={dragging ? 0.45 : 0.14} stroke="white" strokeWidth="0.75">
              <line
                x1={frameRect.x + frameRect.w / 3}
                y1={frameRect.y + 8}
                x2={frameRect.x + frameRect.w / 3}
                y2={frameRect.y + frameRect.h - 8}
                strokeDasharray="3 4"
              />
              <line
                x1={frameRect.x + (frameRect.w * 2) / 3}
                y1={frameRect.y + 8}
                x2={frameRect.x + (frameRect.w * 2) / 3}
                y2={frameRect.y + frameRect.h - 8}
                strokeDasharray="3 4"
              />
              <line
                x1={frameRect.x + 8}
                y1={frameRect.y + frameRect.h / 3}
                x2={frameRect.x + frameRect.w - 8}
                y2={frameRect.y + frameRect.h / 3}
                strokeDasharray="3 4"
              />
              <line
                x1={frameRect.x + 8}
                y1={frameRect.y + (frameRect.h * 2) / 3}
                x2={frameRect.x + frameRect.w - 8}
                y2={frameRect.y + (frameRect.h * 2) / 3}
                strokeDasharray="3 4"
              />
            </g>
          </svg>

          {/* Simulated UI Overlay inside frame so user can avoid covering faces/subjects */}
          {naturalSize && overlayMode !== "clean" && (
            <div
              className="absolute pointer-events-none z-10 overflow-hidden rounded-[13px] flex flex-col justify-between p-2"
              style={{
                left: `${frameRect.x}px`,
                top: `${frameRect.y}px`,
                width: `${frameRect.w}px`,
                height: `${frameRect.h}px`,
              }}
            >
              {overlayMode === "chat" && (
                <>
                  {/* Mock floating top bar */}
                  <div
                    className="rounded-full px-2.5 py-1 flex items-center justify-between text-[9.5px] font-medium"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.56)",
                      backdropFilter: "blur(6px)",
                      border: "1px solid rgba(255,255,255,0.35)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <span className="truncate">猫猫连线会话</span>
                    <span className="opacity-70 shrink-0">在线</span>
                  </div>

                  {/* Mock incoming + outgoing chat bubbles */}
                  <div className="flex flex-col gap-1.5 my-auto py-1.5">
                    <div className="flex items-start gap-1.5 max-w-[82%]">
                      <div className="w-5 h-5 rounded-full bg-white/75 shrink-0 shadow-sm" />
                      <div
                        className="rounded-[12px] rounded-tl-[4px] px-2 py-1 text-[9.5px] leading-snug shadow-sm"
                        style={{
                          background: "rgba(var(--bubble-in-rgb), 0.78)",
                          color: "var(--text-primary)",
                        }}
                      >
                        看看人物主体有没有被聊天气泡挡住～
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <div
                        className="rounded-[12px] rounded-tr-[4px] px-2 py-1 text-[9.5px] leading-snug max-w-[78%] shadow-sm"
                        style={{
                          background: "rgba(var(--bubble-out-rgb), 0.80)",
                          color: "var(--text-primary)",
                        }}
                      >
                        位置刚刚好，观感清爽！
                      </div>
                    </div>
                  </div>

                  {/* Mock floating composer pill */}
                  <div
                    className="rounded-full px-2.5 py-1 text-[9px] opacity-85"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.58)",
                      backdropFilter: "blur(6px)",
                      border: "1px solid rgba(255,255,255,0.35)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    输入消息…
                  </div>
                </>
              )}

              {overlayMode === "list" && (
                <div className="flex flex-col gap-1.5 h-full">
                  <div
                    className="rounded-full px-2 py-1 text-[9px] opacity-85 truncate"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.56)",
                      backdropFilter: "blur(6px)",
                      border: "1px solid rgba(255,255,255,0.3)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    搜索会话与联系人…
                  </div>
                  {[0, 1, 2].map((row) => (
                    <div
                      key={row}
                      className="rounded-xl px-1.5 py-1.5 flex items-center gap-1.5 min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.54)",
                        backdropFilter: "blur(6px)",
                        border: "1px solid rgba(255,255,255,0.24)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <div className="w-5 h-5 rounded-full bg-white/75 shrink-0" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="h-2 w-2/3 rounded-full bg-current opacity-40" />
                        <div className="h-1.5 w-4/5 rounded-full bg-current opacity-25" />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {overlayMode === "settings" && (
                <div className="flex flex-col gap-2 h-full justify-start pt-1">
                  <div
                    className="rounded-xl p-2 space-y-1"
                    style={{
                      background: "rgba(var(--surface-elevated-rgb), 0.62)",
                      backdropFilter: "blur(6px)",
                      border: "1px solid rgba(255,255,255,0.28)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div className="text-[9.5px] font-semibold">外观与毛玻璃预览</div>
                    <div className="text-[8.5px] opacity-75">卡片通透度与壁纸主体层次</div>
                  </div>
                  <div
                    className="rounded-xl p-2 space-y-1.5"
                    style={{
                      background: "rgba(var(--surface-elevated-rgb), 0.56)",
                      backdropFilter: "blur(6px)",
                      border: "1px solid rgba(255,255,255,0.24)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div className="h-2 w-20 rounded-full bg-current opacity-35" />
                    <div className="h-1.5 w-full rounded-full bg-current opacity-20" />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Zoom slider + reset toolbar */}
        <div className="w-full flex items-center gap-1.5 px-0.5">
          <button
            type="button"
            disabled={!naturalSize || zoom <= MIN_ZOOM}
            onClick={() => applyZoom(zoom - 0.2)}
            aria-label="缩小壁纸"
            className="spring-btn p-1.5 rounded-full opacity-75 hover:opacity-100 disabled:opacity-35 cursor-pointer shrink-0"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <input
            type="range"
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step={0.01}
            value={zoom}
            disabled={!naturalSize}
            onChange={(e) => applyZoom(parseFloat(e.target.value))}
            aria-label="壁纸缩放倍率"
            className="flex-1 min-w-0 cursor-pointer"
          />
          <button
            type="button"
            disabled={!naturalSize || zoom >= MAX_ZOOM}
            onClick={() => applyZoom(zoom + 0.2)}
            aria-label="放大壁纸"
            className="spring-btn p-1.5 rounded-full opacity-75 hover:opacity-100 disabled:opacity-35 cursor-pointer shrink-0"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <span className="text-[11px] font-mono w-10 text-right opacity-75 shrink-0">
            {zoom.toFixed(2)}x
          </span>
          <button
            type="button"
            disabled={!naturalSize || isAtDefault}
            onClick={handleReset}
            title="一键居中复位"
            aria-label="一键居中复位"
            className="spring-btn p-1.5 rounded-full opacity-75 hover:opacity-100 disabled:opacity-30 cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Action footer */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] opacity-65 truncate">
            拖拽平移 · 双指或滚轮缩放
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onCancel}
              className="spring-btn px-3.5 py-2 rounded-full text-[12.5px] font-medium cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.78)",
                color: "var(--text-primary)",
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={!naturalSize || saving}
              onClick={handleConfirm}
              className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 shadow-sm"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Check className="w-3.5 h-3.5" />
              )}
              <span>应用壁纸</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
