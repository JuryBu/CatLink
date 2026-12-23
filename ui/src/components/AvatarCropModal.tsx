import {
  Check,
  Crop,
  Eye,
  Loader2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import { exportCroppedAvatarDataUrl } from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";

export interface AvatarCropModalProps {
  file: File;
  title?: string;
  /** Optional strict UTF-8 data URL byte cap (defaults to 28 KiB; social card passes 22 KiB) */
  maxBytes?: number;
  onConfirm: (result: { dataUrl: string; approxBytes: number }) => void;
  onCancel: () => void;
}

const STAGE_SIZE = 260;
const CROP_DIAMETER = 240;
const MIN_ZOOM = 1.0;
const MAX_ZOOM = 3.5;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function AvatarCropModal({
  file,
  title = "裁剪头像",
  maxBytes,
  onConfirm,
  onCancel,
}: AvatarCropModalProps): JSX.Element {
  const maskId = useId();
  const [objectUrl, setObjectUrl] = useState<string>("");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cropTransform, setCropTransform] = useState<{
    zoom: number;
    offset: { x: number; y: number };
  }>({
    zoom: 1.0,
    offset: { x: 0, y: 0 },
  });
  const { zoom, offset } = cropTransform;
  const [dragging, setDragging] = useState<boolean>(false);
  const [previewMode, setPreviewMode] = useState<boolean>(false);
  const [previewData, setPreviewData] = useState<{ dataUrl: string; approxBytes: number } | null>(
    null
  );
  const [saving, setSaving] = useState<boolean>(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const pinchStartRef = useRef<{ dist: number; zoom: number } | null>(null);

  // Manage ObjectURL lifecycle strictly to avoid memory leaks
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setNaturalSize(null);
    setLoadError(null);
    setCropTransform({ zoom: 1.0, offset: { x: 0, y: 0 } });
    setPreviewMode(false);
    setPreviewData(null);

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

  const baseScale = naturalSize
    ? CROP_DIAMETER / Math.max(1, Math.min(naturalSize.w, naturalSize.h))
    : 1;

  const clampOffsetForZoom = useCallback(
    (x: number, y: number, targetZoom: number): { x: number; y: number } => {
      if (!naturalSize) return { x: 0, y: 0 };
      const bScale = CROP_DIAMETER / Math.max(1, Math.min(naturalSize.w, naturalSize.h));
      const dispW = naturalSize.w * bScale * targetZoom;
      const dispH = naturalSize.h * bScale * targetZoom;
      const maxX = Math.max(0, (dispW - CROP_DIAMETER) / 2);
      const maxY = Math.max(0, (dispH - CROP_DIAMETER) / 2);
      return {
        x: clamp(x, -maxX, maxX),
        y: clamp(y, -maxY, maxY),
      };
    },
    [naturalSize]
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

  // Non-passive wheel listener for smooth zoom without page scroll
  useEffect(() => {
    const el = stageRef.current;
    if (!el || previewMode) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.12 : -0.12;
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
  }, [clampOffsetForZoom, previewMode]);

  const computeCropResult = useCallback((): { dataUrl: string; approxBytes: number } | null => {
    const img = imgRef.current;
    if (!img || !naturalSize) return null;
    const totalScale = baseScale * zoom;
    const dispW = naturalSize.w * totalScale;
    const dispH = naturalSize.h * totalScale;
    const cropLeftInDisp = (dispW - CROP_DIAMETER) / 2 - offset.x;
    const cropTopInDisp = (dispH - CROP_DIAMETER) / 2 - offset.y;
    const sw = Math.min(naturalSize.w, CROP_DIAMETER / totalScale);
    const sh = Math.min(naturalSize.h, CROP_DIAMETER / totalScale);
    const sx = clamp(cropLeftInDisp / totalScale, 0, Math.max(0, naturalSize.w - sw));
    const sy = clamp(cropTopInDisp / totalScale, 0, Math.max(0, naturalSize.h - sh));
    return exportCroppedAvatarDataUrl(img, { sx, sy, sw, sh }, 160, 0.86, maxBytes);
  }, [baseScale, maxBytes, naturalSize, offset.x, offset.y, zoom]);

  const handleTogglePreview = () => {
    if (previewMode) {
      setPreviewMode(false);
      return;
    }
    try {
      const res = computeCropResult();
      if (res) {
        setPreviewData(res);
        setPreviewMode(true);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "预览生成失败");
    }
  };

  const handleConfirm = () => {
    if (!naturalSize || saving) return;
    setSaving(true);
    try {
      const res = previewMode && previewData ? previewData : computeCropResult();
      if (!res) {
        setLoadError("头像尚未加载完成");
        setSaving(false);
        return;
      }
      onConfirm(res);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "裁剪保存失败");
      setSaving(false);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!naturalSize || previewMode) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      setDragging(true);
      dragStartRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
      pinchStartRef.current = null;
    } else if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartRef.current = { dist: Math.max(1, dist), zoom };
      dragStartRef.current = null;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const nextZoom = pinchStartRef.current.zoom * (dist / pinchStartRef.current.dist);
      applyZoom(nextZoom);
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
      dragStartRef.current = { x: remaining.x, y: remaining.y, ox: offset.x, oy: offset.y };
      pinchStartRef.current = null;
    } else if (pointersRef.current.size === 0) {
      setDragging(false);
      dragStartRef.current = null;
      pinchStartRef.current = null;
    }
  };

  const displayW = naturalSize ? naturalSize.w * baseScale * zoom : 0;
  const displayH = naturalSize ? naturalSize.h * baseScale * zoom : 0;
  const circleRadius = CROP_DIAMETER / 2;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="anim-pop glass-panel w-full max-w-[360px] rounded-[26px] p-4 sm:p-5 flex flex-col gap-3.5 text-center shadow-2xl"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.92)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <Crop className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2 className="text-[14.5px] font-semibold truncate">{title}</h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="关闭头像裁剪"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.7)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Hidden source image loader (keeps decoded HTMLImageElement alive for export even in preview mode) */}
        {objectUrl && (
          <img
            ref={imgRef}
            src={objectUrl}
            alt="头像原图"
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

        {/* Main area: Interactive 260x260 circular crop stage OR live preview cards */}
        {!previewMode ? (
          <div className="flex flex-col items-center gap-3">
            <div
              ref={stageRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              className="relative overflow-hidden rounded-[22px] select-none touch-none shadow-inner"
              style={{
                width: `${STAGE_SIZE}px`,
                height: `${STAGE_SIZE}px`,
                background: "#0c111b",
                cursor: dragging ? "grabbing" : naturalSize ? "grab" : "default",
                border: "1px solid rgba(255,255,255,0.14)",
              }}
            >
              {/* Draggable & Zoomable image layer */}
              {naturalSize && objectUrl && (
                <img
                  src={objectUrl}
                  alt="裁剪预览"
                  draggable={false}
                  className="absolute max-w-none pointer-events-none select-none"
                  style={{
                    width: `${displayW}px`,
                    height: `${displayH}px`,
                    left: "50%",
                    top: "50%",
                    transform: `translate3d(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px), 0)`,
                  }}
                />
              )}

              {/* Loading / Error overlay */}
              {!naturalSize && !loadError && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80 text-[12px]">
                  <Loader2 className="w-6 h-6 animate-spin" />
                  <span>正在载入图片...</span>
                </div>
              )}
              {loadError && (
                <div className="absolute inset-0 flex items-center justify-center p-4 text-[12px] text-rose-300 bg-black/75">
                  {loadError}
                </div>
              )}

              {/* Circular spotlight cutout mask (dark outside, crystal clear inside) */}
              <svg
                width={STAGE_SIZE}
                height={STAGE_SIZE}
                viewBox={`0 0 ${STAGE_SIZE} ${STAGE_SIZE}`}
                className="absolute inset-0 pointer-events-none"
                aria-hidden="true"
              >
                <defs>
                  <mask id={maskId}>
                    <rect width={STAGE_SIZE} height={STAGE_SIZE} fill="white" />
                    <circle
                      cx={STAGE_SIZE / 2}
                      cy={STAGE_SIZE / 2}
                      r={circleRadius}
                      fill="black"
                    />
                  </mask>
                </defs>
                <rect
                  width={STAGE_SIZE}
                  height={STAGE_SIZE}
                  fill="rgba(6, 10, 18, 0.62)"
                  mask={`url(#${maskId})`}
                />
                {/* Crisp highlight ring */}
                <circle
                  cx={STAGE_SIZE / 2}
                  cy={STAGE_SIZE / 2}
                  r={circleRadius}
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.92)"
                  strokeWidth="1.75"
                />
                {/* Subtle guide crosshairs visible while dragging */}
                <g opacity={dragging ? 0.42 : 0.14} stroke="white" strokeWidth="0.75">
                  <line
                    x1={STAGE_SIZE / 2 - circleRadius + 14}
                    y1={STAGE_SIZE / 2}
                    x2={STAGE_SIZE / 2 + circleRadius - 14}
                    y2={STAGE_SIZE / 2}
                    strokeDasharray="3 4"
                  />
                  <line
                    x1={STAGE_SIZE / 2}
                    y1={STAGE_SIZE / 2 - circleRadius + 14}
                    x2={STAGE_SIZE / 2}
                    y2={STAGE_SIZE / 2 + circleRadius - 14}
                    strokeDasharray="3 4"
                  />
                </g>
              </svg>
            </div>

            <div className="text-[11px] opacity-65">拖动调整构图，滚轮或滑块缩放（1.0x ～ 3.5x）</div>

            {/* Smooth zoom slider bar */}
            <div className="w-full flex items-center gap-2 px-1">
              <button
                type="button"
                disabled={!naturalSize || zoom <= MIN_ZOOM}
                onClick={() => applyZoom(zoom - 0.18)}
                aria-label="缩小"
                className="spring-btn p-1.5 rounded-full opacity-75 hover:opacity-100 disabled:opacity-35 cursor-pointer"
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
                aria-label="缩放倍率"
                className="flex-1 min-w-0 cursor-pointer"
              />
              <button
                type="button"
                disabled={!naturalSize || zoom >= MAX_ZOOM}
                onClick={() => applyZoom(zoom + 0.18)}
                aria-label="放大"
                className="spring-btn p-1.5 rounded-full opacity-75 hover:opacity-100 disabled:opacity-35 cursor-pointer"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <span className="text-[11px] font-mono w-10 text-right opacity-75 shrink-0">
                {zoom.toFixed(2)}x
              </span>
              <button
                type="button"
                disabled={!naturalSize || (zoom === 1 && offset.x === 0 && offset.y === 0)}
                onClick={() => {
                  setCropTransform({ zoom: 1.0, offset: { x: 0, y: 0 } });
                }}
                title="重置构图"
                aria-label="重置构图"
                className="spring-btn p-1.5 rounded-full opacity-70 hover:opacity-100 disabled:opacity-30 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ) : (
          /* Live Preview Mode: Conversation list row + Chat bubble top-aligned preview */
          <div className="anim-pop flex flex-col gap-3 text-left">
            <div className="flex items-center justify-center gap-3 py-1">
              {previewData && (
                <img
                  src={previewData.dataUrl}
                  alt="裁剪效果"
                  className="w-20 h-20 rounded-full object-cover shadow-lg ring-2 ring-white/50"
                />
              )}
              <div className="text-[11.5px] space-y-0.5">
                <div className="font-semibold">自适应压缩方图头像</div>
                <div style={{ color: "var(--text-secondary)" }}>
                  输出体积约 {previewData ? formatBytes(previewData.approxBytes) : "—"}
                </div>
              </div>
            </div>

            {/* Preview card 1: Conversation List */}
            <div
              className="rounded-2xl p-3 space-y-1.5"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.58)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="text-[10.5px] font-medium opacity-65">会话列表效果</div>
              <div className="flex items-center gap-2.5">
                {previewData && (
                  <img
                    src={previewData.dataUrl}
                    alt="列表头像预览"
                    className="w-10 h-10 rounded-full object-cover shrink-0 shadow-sm"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold truncate">猫猫连线会话</span>
                    <span className="text-[10.5px] opacity-60 shrink-0">刚刚</span>
                  </div>
                  <div className="text-[11.5px] truncate opacity-75">
                    头像裁切清晰自然，列表辨识度拉满～
                  </div>
                </div>
              </div>
            </div>

            {/* Preview card 2: Top-aligned Chat Bubble */}
            <div
              className="rounded-2xl p-3 space-y-1.5"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.58)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="text-[10.5px] font-medium opacity-65">气泡顶部对齐效果</div>
              <div className="flex items-start gap-2">
                {previewData && (
                  <img
                    src={previewData.dataUrl}
                    alt="气泡头像预览"
                    className="w-8 h-8 rounded-full object-cover shrink-0 mt-0.5 shadow-sm"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-semibold opacity-80 mb-1">助手搭档</div>
                  <div className="glass-bubble-in rounded-[16px] rounded-tl-[6px] px-3 py-1.5 text-[12px] inline-block">
                    新头像已经对齐在消息首行啦！
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Action footer */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            disabled={!naturalSize}
            onClick={handleTogglePreview}
            className="glass-chrome spring-btn px-3 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            {previewMode ? (
              <>
                <Crop className="w-3.5 h-3.5" />
                <span>返回裁剪</span>
              </>
            ) : (
              <>
                <Eye className="w-3.5 h-3.5" />
                <span>预览</span>
              </>
            )}
          </button>

          <div className="flex items-center gap-2">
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
              className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40 shadow-sm"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              <span>保存</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
