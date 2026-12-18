import {
  BarChart3,
  Check,
  Code2,
  Copy,
  Eye,
  GitBranch,
  Maximize2,
  RotateCcw,
  Shapes,
  SunMoon,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  copyTextToClipboard,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../../api/platform";
import type {
  AgentChartBlock,
  AgentDiagramBlock,
  AgentSvgBlock,
} from "../../utils/agentBlocks";
import { renderMermaidOffline } from "../../utils/mermaidOffline";
import { sanitizeSvgMarkup } from "../../utils/richMediaSanitizer";
import {
  VECTOR_ZOOM_DOUBLE_TAP,
  VECTOR_ZOOM_MAX,
  VECTOR_ZOOM_MIN,
  canPanVectorContent,
  clampVectorZoomPan,
  computeAnchoredZoomTransform,
  computePinchZoomTransform,
  type VectorStageMetrics,
  type VectorZoomTransform,
} from "../../utils/vectorZoomMath";

const CHART_COLORS = [
  "#2f9bf4",
  "#12b886",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#ef4444",
  "#84cc16",
];

function readDocumentDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const t = document.documentElement.dataset.theme;
  return Boolean(t && t !== "light");
}

/** Reactive subscription to `<html data-theme="...">` so Mermaid diagrams live-update on day/night switches */
function useDocumentDarkTheme(): boolean {
  const [isDark, setIsDark] = useState<boolean>(() => readDocumentDarkTheme());

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setIsDark(readDocumentDarkTheme());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => obs.disconnect();
  }, []);

  return isDark;
}

/**
 * Kernel-level SVG isolation: render sanitized/generated SVG strictly via `<img src="blob:image/svg+xml">`
 * instead of `dangerouslySetInnerHTML`, guaranteeing zero script execution, zero event handlers,
 * zero external loads, and zero host CSS/DOM ID pollution even under worst-case parser quirks.
 */
function useSvgBlobUrl(svgMarkup: string | null): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!svgMarkup || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setBlobUrl(null);
      return;
    }
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [svgMarkup]);

  return blobUrl;
}

function formatAxisValue(val: number, span: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (span < 2) return Number(val.toFixed(2)).toString();
  if (Number.isInteger(val)) return String(val);
  return Number(val.toFixed(1)).toString();
}

export interface VectorZoomModalProps {
  title: string;
  svgMarkup?: string | null;
  renderSvgForTone?: (tone: "light" | "dark") => string | null;
  /** Safe React-controlled content (e.g. declarative Chart SVG or full-screen table) */
  renderCustomContent?: (tone: "light" | "dark") => JSX.Element;
  /** Extra toggle button placed in header (e.g. Chart <-> Data Table switch) */
  extraHeaderAction?: JSX.Element | null;
  /** Optional floating footer info pill (e.g. active chart values) */
  footerNote?: JSX.Element | null;
  /** Disable zoom/pan gestures when showing scrollable tabular mode */
  disableZoomGestures?: boolean;
  surfaceTone: "light" | "dark";
  /** Optional layered back/Escape hook: return true to consume without closing the modal */
  onBackOrEscape?: () => boolean | void;
  onClose: () => void;
}

export function VectorZoomModal({
  title,
  svgMarkup,
  renderSvgForTone,
  renderCustomContent,
  extraHeaderAction,
  footerNote,
  disableZoomGestures = false,
  surfaceTone,
  onBackOrEscape,
  onClose,
}: VectorZoomModalProps): JSX.Element | null {
  const [transform, setTransform] = useState<VectorZoomTransform>({
    scale: 1,
    pan: { x: 0, y: 0 },
  });
  const [gesturing, setGesturing] = useState(false);
  const [showGestureHint, setShowGestureHint] = useState(true);
  const [tone, setTone] = useState<"light" | "dark">(surfaceTone);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const transformRef = useRef<VectorZoomTransform>(transform);
  transformRef.current = transform;

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragOriginRef = useRef<{
    x: number;
    y: number;
    px: number;
    py: number;
    moved: boolean;
    captured: boolean;
  } | null>(null);
  const pinchOriginRef = useRef<{
    dist: number;
    scale: number;
    midX: number;
    midY: number;
    px: number;
    py: number;
  } | null>(null);
  const multiTouchUsedRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const onBackOrEscapeRef = useRef(onBackOrEscape);
  onBackOrEscapeRef.current = onBackOrEscape;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const effectiveSvg = useMemo(() => {
    if (renderCustomContent) return null;
    if (renderSvgForTone) return renderSvgForTone(tone);
    return svgMarkup ?? null;
  }, [renderCustomContent, renderSvgForTone, svgMarkup, tone]);

  const blobUrl = useSvgBlobUrl(effectiveSvg);

  const getMetrics = useCallback((): VectorStageMetrics => {
    const stage = stageRef.current;
    const content = contentRef.current;
    return {
      stageW: stage?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 360),
      stageH: stage?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 640),
      baseW: content?.offsetWidth || 0,
      baseH: content?.offsetHeight || 0,
    };
  }, []);

  const getStageCenter = useCallback((): { cx: number; cy: number } => {
    const stage = stageRef.current;
    if (!stage) {
      return {
        cx: typeof window !== "undefined" ? window.innerWidth / 2 : 180,
        cy: typeof window !== "undefined" ? window.innerHeight / 2 : 320,
      };
    }
    const rect = stage.getBoundingClientRect();
    return { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
  }, []);

  const clearPointers = useCallback(() => {
    pointersRef.current.clear();
    dragOriginRef.current = null;
    pinchOriginRef.current = null;
    multiTouchUsedRef.current = false;
    setGesturing(false);
  }, []);

  const resetTransform = useCallback(() => {
    setTransform({ scale: 1, pan: { x: 0, y: 0 } });
    clearPointers();
  }, [clearPointers]);

  const adjustScaleAt = useCallback(
    (nextScaleFn: (cur: number) => number, anchor?: { x: number; y: number }) => {
      const center = getStageCenter();
      const metrics = getMetrics();
      const ax = anchor ? anchor.x : center.cx;
      const ay = anchor ? anchor.y : center.cy;
      setTransform((prev) =>
        computeAnchoredZoomTransform({
          currentScale: prev.scale,
          currentPan: prev.pan,
          nextScale: nextScaleFn(prev.scale),
          anchorX: ax,
          anchorY: ay,
          stageCenterX: center.cx,
          stageCenterY: center.cy,
          metrics,
        })
      );
    },
    [getMetrics, getStageCenter]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => setShowGestureHint(false), 3800);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (disableZoomGestures) {
      resetTransform();
    }
  }, [disableZoomGestures, resetTransform]);

  useEffect(() => {
    const onResize = () => {
      const metrics = getMetrics();
      setTransform((prev) => ({
        scale: prev.scale,
        pan: clampVectorZoomPan(prev.pan.x, prev.pan.y, prev.scale, metrics),
      }));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [getMetrics]);

  useEffect(() => {
    const handleDismissBack = () => {
      if (onBackOrEscapeRef.current?.()) {
        return;
      }
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || hasCatLinkBackHandlerAbove(60)) return;
        e.preventDefault();
        e.stopPropagation();
        handleDismissBack();
      } else if (!disableZoomGestures && (e.key === "+" || e.key === "=")) {
        e.preventDefault();
        adjustScaleAt((s) => s + 0.35);
      } else if (!disableZoomGestures && e.key === "-") {
        e.preventDefault();
        adjustScaleAt((s) => s - 0.35);
      } else if (!disableZoomGestures && e.key === "0") {
        e.preventDefault();
        resetTransform();
      }
    };
    window.addEventListener("keydown", onKey);
    const unreg = registerCatLinkBackHandler(() => {
      handleDismissBack();
      return true;
    }, 60);
    return () => {
      window.removeEventListener("keydown", onKey);
      unreg();
    };
  }, [adjustScaleAt, disableZoomGestures, resetTransform]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || disableZoomGestures) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setShowGestureHint(false);
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      adjustScaleAt((s) => s * factor, { x: e.clientX, y: e.clientY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [adjustScaleAt, disableZoomGestures]);

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disableZoomGestures) return;
    if ((e.target as HTMLElement | null)?.closest("button, a, input, select")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      multiTouchUsedRef.current = false;
      const latest = transformRef.current;
      dragOriginRef.current = {
        x: e.clientX,
        y: e.clientY,
        px: latest.pan.x,
        py: latest.pan.y,
        moved: false,
        captured: false,
      };
      pinchOriginRef.current = null;
    } else if (pointersRef.current.size === 2) {
      multiTouchUsedRef.current = true;
      lastTapRef.current = null;
      setShowGestureHint(false);
      for (const pid of pointersRef.current.keys()) {
        try {
          e.currentTarget.setPointerCapture(pid);
        } catch {
          // ignore capture failures
        }
      }
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const latest = transformRef.current;
      pinchOriginRef.current = {
        dist,
        scale: latest.scale,
        midX,
        midY,
        px: latest.pan.x,
        py: latest.pan.y,
      };
      dragOriginRef.current = null;
      setGesturing(true);
    }
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disableZoomGestures) return;
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size >= 2 && pinchOriginRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const origin = pinchOriginRef.current;
      const center = getStageCenter();
      const metrics = getMetrics();
      setTransform(
        computePinchZoomTransform({
          originScale: origin.scale,
          originPan: { x: origin.px, y: origin.py },
          originDist: origin.dist,
          originMidX: origin.midX,
          originMidY: origin.midY,
          currentDist: dist,
          currentMidX: midX,
          currentMidY: midY,
          stageCenterX: center.cx,
          stageCenterY: center.cy,
          metrics,
        })
      );
      return;
    }

    if (pointersRef.current.size === 1 && dragOriginRef.current) {
      const origin = dragOriginRef.current;
      const dx = e.clientX - origin.x;
      const dy = e.clientY - origin.y;
      if (!origin.moved && Math.hypot(dx, dy) > 5) {
        origin.moved = true;
        lastTapRef.current = null;
      }
      if (!origin.moved) return;

      const latest = transformRef.current;
      const metrics = getMetrics();
      if (!canPanVectorContent(latest.scale, metrics)) return;

      if (!origin.captured) {
        origin.captured = true;
        setGesturing(true);
        setShowGestureHint(false);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
      setTransform((prev) => ({
        scale: prev.scale,
        pan: clampVectorZoomPan(origin.px + dx, origin.py + dy, prev.scale, metrics),
      }));
    }
  };

  const handleStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (pointersRef.current.size === 1) {
      // Seamlessly hand off remaining finger to single-finger panning without jump
      const rem = Array.from(pointersRef.current.values())[0];
      const latest = transformRef.current;
      pinchOriginRef.current = null;
      dragOriginRef.current = {
        x: rem.x,
        y: rem.y,
        px: latest.pan.x,
        py: latest.pan.y,
        moved: true,
        captured: true,
      };
      return;
    }

    if (pointersRef.current.size === 0) {
      const wasDragMoved = Boolean(dragOriginRef.current?.moved);
      const wasMulti = multiTouchUsedRef.current;
      dragOriginRef.current = null;
      pinchOriginRef.current = null;
      multiTouchUsedRef.current = false;
      setGesturing(false);

      // Unified touch + mouse double-tap zoom toggle (works reliably under touch-action: none)
      if (!disableZoomGestures && !wasDragMoved && !wasMulti && e.type === "pointerup") {
        const now = Date.now();
        const prevTap = lastTapRef.current;
        if (
          prevTap &&
          now - prevTap.time < 300 &&
          Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < 32
        ) {
          lastTapRef.current = null;
          setShowGestureHint(false);
          if (transformRef.current.scale > 1.08) {
            setTransform({ scale: 1, pan: { x: 0, y: 0 } });
          } else {
            adjustScaleAt(() => VECTOR_ZOOM_DOUBLE_TAP, { x: e.clientX, y: e.clientY });
          }
        } else {
          lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
        }
      }
    }
  };

  if (typeof document === "undefined") return null;

  const { scale, pan } = transform;
  const stageBg = tone === "dark" ? "#0f172a" : "#f8fafc";
  const stageFg = tone === "dark" ? "#f1f5f9" : "#0f172a";

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex flex-col select-none"
      style={{
        background: "rgba(10, 16, 28, 0.94)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 sm:px-4 pb-2.5 shrink-0 border-b border-white/10 text-white"
        style={{
          background: "rgba(15, 23, 42, 0.92)",
          paddingTop: "calc(10px + var(--safe-top, env(safe-area-inset-top, 0px)))",
        }}
      >
        <span className="text-[13px] font-semibold truncate min-w-0 flex-1">{title}</span>
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {extraHeaderAction}
          {!disableZoomGestures && (
            <>
              <button
                type="button"
                onClick={() => adjustScaleAt((s) => s - 0.35)}
                disabled={scale <= VECTOR_ZOOM_MIN + 0.01}
                className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-35 text-white cursor-pointer"
                title="缩小 (-)"
                aria-label="缩小"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={resetTransform}
                className="px-1.5 py-0.5 rounded-full bg-white/10 hover:bg-white/20 text-[11px] font-mono tabular-nums min-w-[44px] text-center text-white/90 cursor-pointer"
                title="点击复位 100% (0)"
                aria-label="复位缩放比例"
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                onClick={() => adjustScaleAt((s) => s + 0.35)}
                disabled={scale >= VECTOR_ZOOM_MAX - 0.01}
                className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-35 text-white cursor-pointer"
                title="放大 (+)"
                aria-label="放大"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={resetTransform}
                className="hidden sm:inline-flex p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                title="复位 (0)"
                aria-label="复位视图"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setTone((t) => (t === "light" ? "dark" : "light"))}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="切换浅/深画布底色"
            aria-label="切换画布底色"
          >
            <SunMoon className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer"
            aria-label="关闭大图"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {disableZoomGestures ? (
        <div
          className="flex-1 min-h-0 overflow-auto p-3 sm:p-6"
          style={{
            background: stageBg,
            color: stageFg,
            paddingBottom: "calc(18px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)))",
          }}
        >
          {renderCustomContent ? renderCustomContent(tone) : null}
        </div>
      ) : (
        <div
          ref={stageRef}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
          className="relative flex-1 min-h-0 w-full overflow-hidden flex items-center justify-center p-4 touch-none"
          style={{
            background: stageBg,
            color: stageFg,
            cursor: scale > 1.01 ? (gesturing ? "grabbing" : "grab") : "zoom-in",
          }}
          data-vector-zoom-stage="true"
          data-zoom-scale={scale.toFixed(2)}
          data-zoom-pan-x={pan.x.toFixed(1)}
          data-zoom-pan-y={pan.y.toFixed(1)}
        >
          <div
            ref={contentRef}
            className="origin-center flex items-center justify-center max-w-full max-h-full"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
              transition: gesturing ? "none" : "transform 160ms cubic-bezier(0.22, 1, 0.36, 1)",
              willChange: "transform",
            }}
          >
            {renderCustomContent ? (
              renderCustomContent(tone)
            ) : blobUrl ? (
              <img
                src={blobUrl}
                alt={title}
                draggable={false}
                className="block max-w-[94vw] max-h-[78vh] w-auto h-auto object-contain select-none pointer-events-none"
              />
            ) : null}
          </div>

          {(footerNote || showGestureHint) && (
            <div
              className="pointer-events-none absolute left-3 right-3 flex flex-col items-center gap-1.5 z-20"
              style={{
                bottom: "calc(12px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)))",
              }}
            >
              {footerNote && <div className="pointer-events-auto max-w-full">{footerNote}</div>}
              {showGestureHint && (
                <div
                  className="px-3 py-1 rounded-full text-[11px] backdrop-blur-md border transition-opacity duration-300"
                  style={{
                    background:
                      tone === "dark" ? "rgba(15, 23, 42, 0.78)" : "rgba(15, 23, 42, 0.72)",
                    borderColor: "rgba(255, 255, 255, 0.16)",
                    color: "#f8fafc",
                  }}
                >
                  双指捏合缩放 · 单指拖动 · 双击放大/复位
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>,
    document.body
  );
}

// ============================================================================
// 1. Offline Mermaid Diagram Card
// ============================================================================

export function DiagramBlockCard({ block }: { block: AgentDiagramBlock }): JSX.Element {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const isDark = useDocumentDarkTheme();
  const rendered = useMemo(
    () =>
      renderMermaidOffline(block.code, {
        theme: isDark ? "dark" : "light",
        instanceId: `dg_${uid}`,
      }),
    [block.code, isDark, uid]
  );
  const blobUrl = useSvgBlobUrl(rendered.ok ? rendered.svg : null);
  // Distinguish manual toggle from initial streaming fallback so completed diagrams auto-switch to visual mode
  const [userSourcePref, setUserSourcePref] = useState<boolean | null>(null);
  const showSource = userSourcePref !== null ? userSourcePref : !rendered.ok;
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(block.code);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const title = block.title || (rendered.ok ? `Mermaid · ${rendered.kind}` : "Mermaid 图表");

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{title}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {rendered.ok && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>放大</span>
            </button>
          )}
          {rendered.ok && (
            <button
              type="button"
              onClick={() => setUserSourcePref(!showSource)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              {showSource ? <Eye className="w-3 h-3" /> : <Code2 className="w-3 h-3" />}
              <span>{showSource ? "看图" : "源码"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>

      {block.summary && (
        <div className="px-3 py-1 text-[11px] opacity-80 border-t border-[var(--border-subtle)]">
          {block.summary}
        </div>
      )}

      {rendered.ok && !showSource && blobUrl ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => setFullscreen(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setFullscreen(true);
            }
          }}
          title="点击全屏查看（支持双指缩放与单指拖动）"
          aria-label={`放大查看 ${title}`}
          className="p-3 overflow-x-auto border-t border-[var(--border-subtle)] cursor-zoom-in transition-opacity hover:opacity-95"
        >
          <img
            src={blobUrl}
            alt={title}
            draggable={false}
            className="mx-auto block max-w-full h-auto select-none"
          />
        </div>
      ) : (
        <div className="p-2.5 border-t border-[var(--border-subtle)] space-y-1">
          {!rendered.ok && (
            <div className="text-[10.5px] opacity-70">
              当前语法暂未匹配离线简化渲染，已为你保留完整 Mermaid 源码：
            </div>
          )}
          <pre
            className="m-0 p-2.5 rounded-xl text-[11px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[240px] overflow-y-auto selectable-text"
            style={{ background: "rgba(0, 0, 0, 0.06)" }}
          >
            {block.code}
          </pre>
        </div>
      )}

      {fullscreen && rendered.ok && (
        <VectorZoomModal
          title={title}
          renderSvgForTone={(tone) => {
            const res = renderMermaidOffline(block.code, {
              theme: tone,
              instanceId: `dg_fs_${uid}_${tone}`,
            });
            return res.ok ? res.svg : null;
          }}
          surfaceTone={isDark ? "dark" : "light"}
          onClose={() => setFullscreen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// 2. Kernel-Isolated SVG Vector Graphic Card (Zero innerHTML)
// ============================================================================

export function SvgBlockCard({ block }: { block: AgentSvgBlock }): JSX.Element {
  const safeSvg = useMemo(() => sanitizeSvgMarkup(block.svg), [block.svg]);
  const svgBlobUrl = useSvgBlobUrl(safeSvg);
  const [userSourcePref, setUserSourcePref] = useState<boolean | null>(null);
  const showSource = userSourcePref !== null ? userSourcePref : !safeSvg;
  const [bgLight, setBgLight] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(block.svg);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const title = block.title || "SVG 矢量图";

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Shapes className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{title}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {safeSvg && !showSource && (
            <button
              type="button"
              onClick={() => setBgLight((v) => !v)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
              title="切换浅/深底色"
            >
              <SunMoon className="w-3 h-3" />
            </button>
          )}
          {safeSvg && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>放大</span>
            </button>
          )}
          {safeSvg && (
            <button
              type="button"
              onClick={() => setUserSourcePref(!showSource)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              {showSource ? <Eye className="w-3 h-3" /> : <Code2 className="w-3 h-3" />}
              <span>{showSource ? "看图" : "源码"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </div>

      {safeSvg && !showSource && svgBlobUrl ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => setFullscreen(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setFullscreen(true);
            }
          }}
          title="点击全屏查看（支持双指缩放与单指拖动）"
          aria-label={`放大查看 ${title}`}
          className="p-3 overflow-x-auto border-t border-[var(--border-subtle)] flex justify-center cursor-zoom-in transition-opacity hover:opacity-95"
          style={{ background: bgLight ? "rgba(255,255,255,0.92)" : "rgba(15,23,42,0.90)" }}
        >
          <img
            src={svgBlobUrl}
            alt={title}
            draggable={false}
            className="block max-w-full max-h-[340px] w-auto h-auto object-contain select-none"
          />
        </div>
      ) : (
        <pre
          className="m-0 p-2.5 border-t border-[var(--border-subtle)] text-[10.5px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[220px] overflow-y-auto selectable-text"
          style={{ background: "rgba(0, 0, 0, 0.06)" }}
        >
          {block.svg.slice(0, 10_000)}
        </pre>
      )}

      {fullscreen && safeSvg && (
        <VectorZoomModal
          title={title}
          svgMarkup={safeSvg}
          surfaceTone={bgLight ? "light" : "dark"}
          onClose={() => setFullscreen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// 3. Lightweight Declarative Data Chart Card (Bar / Line / Area / Pie / Donut / Scatter)
// ============================================================================

export function ChartBlockCard({ block }: { block: AgentChartBlock }): JSX.Element {
  const isDark = useDocumentDarkTheme();
  const [showTable, setShowTable] = useState(false);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenTable, setFullscreenTable] = useState(false);

  const unitSuffix = block.unit ? ` ${block.unit}` : "";
  const isPie = block.chart_type === "pie" || block.chart_type === "donut";
  const chartTitle = block.title || "数据图表";

  const renderChartVisual = useCallback(
    (mode: "inline" | "fullscreen", tone?: "light" | "dark"): JSX.Element => {
      const w = 440;
      const h = 216;
      const svgClassName =
        mode === "fullscreen"
          ? "w-[min(90vw,860px)] max-w-full h-auto max-h-[72vh] select-none"
          : "w-full h-auto max-h-[244px]";
      const donutHoleFill =
        mode === "fullscreen"
          ? tone === "dark"
            ? "#0f172a"
            : "#f8fafc"
          : "rgba(var(--surface-elevated-rgb), 0.96)";

      if (isPie) {
        const vals = block.series[0]?.values ?? [];
        const positiveVals = vals.map((v) => Math.max(0, Number.isFinite(v) ? v : 0));
        const total = positiveVals.reduce((a, b) => a + b, 0);
        if (total <= 0) {
          return (
            <div className="py-8 text-center text-[11.5px] opacity-70">
              暂无正数数据可绘制饼图，可切换右上角「数据表」查看原始数值
            </div>
          );
        }
        const cx = 104;
        const cy = 108;
        const r = 74;
        const innerR = block.chart_type === "donut" ? 40 : 0;
        let angle = -Math.PI / 2;

        return (
          <svg viewBox={`0 0 ${w} ${h}`} className={svgClassName}>
            {positiveVals.map((v, idx) => {
              if (v <= 0) return null;
              const frac = v / total;
              const sweep = frac * Math.PI * 2;
              const color = CHART_COLORS[idx % CHART_COLORS.length];
              const startAngle = angle;
              angle += sweep;
              const isActive = activeIdx === idx;
              const rr = isActive ? r + 4 : r;

              let slice: JSX.Element;
              if (frac >= 0.999) {
                slice = <circle cx={cx} cy={cy} r={rr} fill={color} />;
              } else {
                const x1 = cx + rr * Math.cos(startAngle);
                const y1 = cy + rr * Math.sin(startAngle);
                const x2 = cx + rr * Math.cos(startAngle + sweep);
                const y2 = cy + rr * Math.sin(startAngle + sweep);
                const large = sweep > Math.PI ? 1 : 0;
                slice = (
                  <path
                    d={`M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rr} ${rr} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`}
                    fill={color}
                    stroke="rgba(255,255,255,0.65)"
                    strokeWidth="1.2"
                  />
                );
              }
              return (
                <g
                  key={idx}
                  className="cursor-pointer"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveIdx(idx);
                  }}
                >
                  {slice}
                </g>
              );
            })}
            {innerR > 0 && <circle cx={cx} cy={cy} r={innerR} fill={donutHoleFill} />}
            {vals.slice(0, 7).map((v, idx) => {
              const ly = 24 + idx * 24;
              const pct = ((positiveVals[idx] / total) * 100).toFixed(1);
              const color = CHART_COLORS[idx % CHART_COLORS.length];
              return (
                <g
                  key={`lg-${idx}`}
                  className="cursor-pointer"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveIdx(idx);
                  }}
                >
                  <rect x={204} y={ly - 6} width={10} height={10} rx={3} fill={color} />
                  <text
                    x={220}
                    y={ly + 3}
                    fill="currentColor"
                    fontSize="11"
                    opacity={activeIdx === null || activeIdx === idx ? 0.92 : 0.45}
                  >
                    {(block.labels[idx] || `#${idx + 1}`).slice(0, 12)} · {v}
                    {unitSuffix} ({pct}%)
                  </text>
                </g>
              );
            })}
            {vals.length > 7 && (
              <text x={204} y={202} fill="currentColor" fontSize="10" opacity="0.62">
                …还有 {vals.length - 7} 项，切「数据表」查看全部
              </text>
            )}
          </svg>
        );
      }

      const allVals = block.series.flatMap((s) => s.values.filter((v) => Number.isFinite(v)));
      const dataMax = allVals.length > 0 ? Math.max(...allVals) : 1;
      const dataMin = allVals.length > 0 ? Math.min(...allVals) : 0;
      const rawMax = Math.max(dataMax, 0) === 0 && Math.min(dataMin, 0) === 0 ? 1 : Math.max(dataMax, 0);
      const rawMin = Math.min(0, dataMin);
      const span = Math.max(1e-6, rawMax - rawMin);

      const tickValues = [0, 0.25, 0.5, 0.75, 1].map((t) => rawMin + span * t);
      const maxTickLen = Math.max(...tickValues.map((v) => formatAxisValue(v, span).length));
      const padL = Math.max(44, Math.min(70, maxTickLen * 6.5 + 14));
      const padR = 24;
      const padT = 18;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const count = Math.max(1, block.labels.length);
      const yOf = (val: number) => padT + plotH - ((val - rawMin) / span) * plotH;
      const zeroY = yOf(0);

      const step = count > 8 ? Math.ceil(count / 7) : 1;
      const labelXPositions: number[] = [];

      return (
        <svg viewBox={`0 0 ${w} ${h}`} className={svgClassName}>
          {tickValues.map((val, i) => {
            const yy = yOf(val);
            return (
              <g key={`grid-${i}`}>
                <line
                  x1={padL}
                  y1={yy}
                  x2={w - padR}
                  y2={yy}
                  stroke="currentColor"
                  strokeOpacity="0.14"
                  strokeDasharray="3 3"
                />
                <text
                  x={padL - 6}
                  y={yy + 3.5}
                  textAnchor="end"
                  fill="currentColor"
                  opacity="0.68"
                  fontSize="9.5"
                >
                  {formatAxisValue(val, span)}
                </text>
              </g>
            );
          })}

          {block.chart_type === "bar" &&
            block.labels.map((_, idx) => {
              const groupW = plotW / count;
              const seriesCount = Math.max(1, block.series.length);
              const slotW = Math.min(28, (groupW * 0.8) / seriesCount);
              const barWidth = Math.max(2, slotW - (slotW > 5 ? 1.5 : 0.6));
              const groupStart = padL + idx * groupW + (groupW - slotW * seriesCount) / 2;
              return block.series.map((s, si) => {
                const v = s.values[idx] ?? 0;
                const yTop = Math.min(zeroY, yOf(v));
                const bh = Math.max(2, Math.abs(yOf(v) - zeroY));
                const color = s.color || CHART_COLORS[si % CHART_COLORS.length];
                return (
                  <rect
                    key={`b-${idx}-${si}`}
                    x={groupStart + si * slotW}
                    y={yTop}
                    width={barWidth}
                    height={bh}
                    rx={Math.min(3, barWidth / 2)}
                    fill={color}
                    opacity={activeIdx === null || activeIdx === idx ? 0.92 : 0.45}
                    className="cursor-pointer"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveIdx(idx);
                    }}
                  />
                );
              });
            })}

          {(block.chart_type === "line" || block.chart_type === "area" || block.chart_type === "scatter") &&
            block.series.map((s, si) => {
              const color = s.color || CHART_COLORS[si % CHART_COLORS.length];
              const pts = s.values.map((v, idx) => {
                const x = count === 1 ? padL + plotW / 2 : padL + (idx / (count - 1)) * plotW;
                return { x, y: yOf(v), v, idx };
              });
              const linePath = pts
                .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
                .join(" ");
              const areaPath =
                pts.length > 1
                  ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${zeroY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${zeroY.toFixed(1)} Z`
                  : "";
              return (
                <g key={`s-${si}`}>
                  {block.chart_type === "area" && areaPath && (
                    <path d={areaPath} fill={color} fillOpacity="0.16" />
                  )}
                  {block.chart_type !== "scatter" && linePath && (
                    <path d={linePath} fill="none" stroke={color} strokeWidth="2.1" strokeLinejoin="round" />
                  )}
                  {pts.map((p) => (
                    <circle
                      key={`pt-${si}-${p.idx}`}
                      cx={p.x}
                      cy={p.y}
                      r={activeIdx === p.idx ? 5 : 3.5}
                      fill={color}
                      stroke="#ffffff"
                      strokeWidth="1.2"
                      className="cursor-pointer"
                      onMouseEnter={() => setActiveIdx(p.idx)}
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveIdx(p.idx);
                      }}
                    />
                  ))}
                </g>
              );
            })}

          {block.labels.map((lbl, idx) => {
            const isLast = idx === count - 1;
            if (idx % step !== 0 && !isLast) return null;
            const x =
              block.chart_type === "bar"
                ? padL + (idx + 0.5) * (plotW / count)
                : count === 1
                  ? padL + plotW / 2
                  : padL + (idx / (count - 1)) * plotW;
            const prevX = labelXPositions[labelXPositions.length - 1];
            if (prevX !== undefined && x - prevX < 34) {
              return null;
            }
            labelXPositions.push(x);
            return (
              <text
                key={`xl-${idx}`}
                x={x}
                y={h - 10}
                textAnchor={isLast && block.chart_type !== "bar" && count > 1 ? "end" : "middle"}
                fill="currentColor"
                opacity="0.76"
                fontSize="9.5"
              >
                {lbl.slice(0, 8)}
              </text>
            );
          })}
        </svg>
      );
    },
    [activeIdx, block, isPie, unitSuffix]
  );

  const renderDataTable = useCallback(
    (fullscreenMode: boolean): JSX.Element => (
      <div
        className={
          fullscreenMode
            ? "max-w-4xl mx-auto rounded-2xl overflow-x-auto border border-current/15"
            : "overflow-x-auto border-t border-[var(--border-subtle)]"
        }
      >
        <table className={`w-full border-collapse ${fullscreenMode ? "text-[13px]" : "text-[11px]"}`}>
          <thead>
            <tr
              style={{
                background: fullscreenMode ? "rgba(148, 163, 184, 0.16)" : "rgba(var(--surface-muted-rgb), 0.45)",
              }}
            >
              <th className="px-3 py-2 text-left font-semibold">项</th>
              {block.series.map((s, i) => (
                <th key={i} className="px-3 py-2 text-right font-semibold whitespace-nowrap">
                  {s.name}
                  {unitSuffix}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.labels.map((lbl, rIdx) => (
              <tr
                key={rIdx}
                className={fullscreenMode ? "border-t border-current/10" : "border-t border-[var(--border-subtle)]"}
              >
                <td className="px-3 py-1.5">{lbl}</td>
                {block.series.map((s, cIdx) => (
                  <td key={cIdx} className="px-3 py-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                    {s.values[rIdx] ?? "-"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ),
    [block.labels, block.series, unitSuffix]
  );

  const openChartFullscreen = (startInTable: boolean) => {
    setFullscreenTable(startInTable);
    setFullscreen(true);
  };

  const chartSvg = useMemo(() => renderChartVisual("inline"), [renderChartVisual]);

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <BarChart3 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{chartTitle}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => openChartFullscreen(showTable)}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            title="全屏放大查看（支持双指缩放与单指拖动）"
          >
            <Maximize2 className="w-3 h-3" />
            <span>放大</span>
          </button>
          <button
            type="button"
            onClick={() => setShowTable((v) => !v)}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
          >
            {showTable ? <BarChart3 className="w-3 h-3" /> : <Table2 className="w-3 h-3" />}
            <span>{showTable ? "图表" : "数据表"}</span>
          </button>
        </div>
      </div>

      {block.summary && (
        <div className="px-3 py-1 text-[11px] opacity-80 border-t border-[var(--border-subtle)]">
          {block.summary}
        </div>
      )}

      {!showTable ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => openChartFullscreen(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openChartFullscreen(false);
            }
          }}
          title="点击全屏查看（点柱状条/圆点可高亮数值，全屏支持双指缩放与拖动）"
          aria-label={`放大查看 ${chartTitle}`}
          className="p-2.5 border-t border-[var(--border-subtle)] space-y-1.5 cursor-zoom-in"
        >
          {!isPie && block.series.length > 1 && (
            <div className="flex items-center gap-2.5 flex-wrap px-1 text-[10.5px]">
              {block.series.map((s, si) => (
                <span key={si} className="inline-flex items-center gap-1">
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ background: s.color || CHART_COLORS[si % CHART_COLORS.length] }}
                  />
                  <span className="opacity-85">{s.name}</span>
                </span>
              ))}
            </div>
          )}
          {chartSvg}
          {activeIdx !== null && block.labels[activeIdx] !== undefined && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="px-2.5 py-1 rounded-xl text-[10.5px] flex items-center gap-2 flex-wrap cursor-default"
              style={{ background: "var(--accent-soft)", color: "var(--text-primary)" }}
            >
              <span className="font-semibold">{block.labels[activeIdx]}</span>
              {block.series.map((s, si) => (
                <span key={si} className="tabular-nums opacity-90">
                  {s.name}: {s.values[activeIdx] ?? "-"}
                  {unitSuffix}
                </span>
              ))}
            </div>
          )}
        </div>
      ) : (
        renderDataTable(false)
      )}

      {fullscreen && (
        <VectorZoomModal
          title={chartTitle}
          surfaceTone={isDark ? "dark" : "light"}
          disableZoomGestures={fullscreenTable}
          extraHeaderAction={
            <button
              type="button"
              onClick={() => setFullscreenTable((v) => !v)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/12 hover:bg-white/22 text-white text-[11px] cursor-pointer"
              title={fullscreenTable ? "切回图表缩放视图" : "切到全屏数据表视图"}
            >
              {fullscreenTable ? <BarChart3 className="w-3.5 h-3.5" /> : <Table2 className="w-3.5 h-3.5" />}
              <span>{fullscreenTable ? "图表" : "数据表"}</span>
            </button>
          }
          renderCustomContent={(tone) =>
            fullscreenTable ? (
              renderDataTable(true)
            ) : (
              <div className="flex flex-col items-center gap-3 p-2">
                {!isPie && block.series.length > 1 && (
                  <div className="flex items-center justify-center gap-3 flex-wrap text-[12px]">
                    {block.series.map((s, si) => (
                      <span key={si} className="inline-flex items-center gap-1.5">
                        <span
                          className="w-3 h-3 rounded-sm shrink-0"
                          style={{ background: s.color || CHART_COLORS[si % CHART_COLORS.length] }}
                        />
                        <span className="opacity-90">{s.name}</span>
                      </span>
                    ))}
                  </div>
                )}
                {renderChartVisual("fullscreen", tone)}
              </div>
            )
          }
          footerNote={
            !fullscreenTable && activeIdx !== null && block.labels[activeIdx] !== undefined ? (
              <div
                className="px-3.5 py-1.5 rounded-full text-[11.5px] flex items-center gap-2.5 flex-wrap backdrop-blur-md border"
                style={{
                  background: "rgba(15, 23, 42, 0.86)",
                  borderColor: "rgba(255, 255, 255, 0.2)",
                  color: "#f8fafc",
                }}
              >
                <span className="font-semibold text-sky-300">{block.labels[activeIdx]}</span>
                {block.series.map((s, si) => (
                  <span key={si} className="tabular-nums opacity-95">
                    {s.name}: {s.values[activeIdx] ?? "-"}
                    {unitSuffix}
                  </span>
                ))}
              </div>
            ) : null
          }
          onBackOrEscape={() => {
            if (fullscreenTable) {
              setFullscreenTable(false);
              return true;
            }
            return false;
          }}
          onClose={() => {
            setFullscreen(false);
            setFullscreenTable(false);
          }}
        />
      )}
    </div>
  );
}
