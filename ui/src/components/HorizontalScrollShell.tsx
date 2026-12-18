import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { registerCatLinkBackHandler } from "../api/platform";

export interface HorizontalScrollShellProps {
  children: ReactNode;
  /** Enables horizontal scrolling and the custom external slider bar when overflow is detected. */
  enabled?: boolean;
  /** Contrast preset: "dark" for code blocks, "surface" for adaptive message tables. */
  tone?: "dark" | "surface";
  /** Extra classes for outer shell container. */
  className?: string;
  /** Extra classes for the inner scrollable viewport. */
  scrollClassName?: string;
  /** Inline style for the inner scrollable viewport. */
  scrollStyle?: CSSProperties;
  /** Accessible name for the custom scrollbar control. */
  ariaLabel?: string;
}

interface ScrollMetrics {
  hasOverflow: boolean;
  ratio: number;
  progress: number;
  trackWidth: number;
}

interface PointerGestureState {
  pointerId: number;
  startX: number;
  startY: number;
  startScrollLeft: number;
  maxMovePx: number;
  wasLockedAtDown: boolean;
  justEnteredLocked: boolean;
  movedEnoughToDrag: boolean;
}

interface TapSnapshot {
  timeMs: number;
  x: number;
  y: number;
}

const OVERFLOW_THRESHOLD_PX = 2;
const DOUBLE_TAP_MAX_INTERVAL_MS = 320;
const TAP_MAX_MOVE_PX = 12;
const DOUBLE_TAP_MAX_DIST_PX = 36;
const TRACK_HORIZONTAL_PAD_PX = 8;
const NORMAL_MIN_THUMB_PX = 44;
const LOCKED_MIN_THUMB_PX = 58;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function HorizontalScrollShell({
  children,
  enabled = true,
  tone = "surface",
  className = "",
  scrollClassName = "",
  scrollStyle,
  ariaLabel = "横向滚动条",
}: HorizontalScrollShellProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const barAreaRef = useRef<HTMLDivElement | null>(null);

  const [metrics, setMetrics] = useState<ScrollMetrics>({
    hasOverflow: false,
    ratio: 1,
    progress: 0,
    trackWidth: 0,
  });
  const [dragging, setDragging] = useState<boolean>(false);
  const [locked, setLocked] = useState<boolean>(false);

  const lockedRef = useRef<boolean>(false);
  lockedRef.current = locked;
  const gestureRef = useRef<PointerGestureState | null>(null);
  const lastTapRef = useRef<TapSnapshot | null>(null);
  const rafMeasureRef = useRef<number | null>(null);

  const measureNow = useCallback(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || !enabled) {
      setMetrics((prev) =>
        prev.hasOverflow || prev.progress !== 0
          ? { hasOverflow: false, ratio: 1, progress: 0, trackWidth: prev.trackWidth }
          : prev
      );
      return;
    }

    const scrollWidth = scrollEl.scrollWidth;
    const clientWidth = scrollEl.clientWidth;
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const hasOverflow = maxScroll > OVERFLOW_THRESHOLD_PX;
    const ratio = scrollWidth > 0 ? clamp(clientWidth / scrollWidth, 0.14, 1) : 1;
    const progress = hasOverflow ? clamp(scrollEl.scrollLeft / maxScroll, 0, 1) : 0;
    const trackWidth = trackRef.current?.clientWidth || clientWidth;

    setMetrics((prev) => {
      if (
        prev.hasOverflow === hasOverflow &&
        Math.abs(prev.ratio - ratio) < 0.002 &&
        Math.abs(prev.progress - progress) < 0.002 &&
        Math.abs(prev.trackWidth - trackWidth) < 1
      ) {
        return prev;
      }
      return { hasOverflow, ratio, progress, trackWidth };
    });
  }, [enabled]);

  const scheduleMeasure = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafMeasureRef.current !== null) return;
    rafMeasureRef.current = window.requestAnimationFrame(() => {
      rafMeasureRef.current = null;
      measureNow();
    });
  }, [measureNow]);

  // Reset interactive drag/lock state whenever disabled or overflow disappears
  useEffect(() => {
    if (!enabled || !metrics.hasOverflow) {
      setLocked(false);
      setDragging(false);
      gestureRef.current = null;
      lastTapRef.current = null;
    }
  }, [enabled, metrics.hasOverflow]);

  // Observe viewport, content child, and slider track resize changes
  useEffect(() => {
    measureNow();
    scheduleMeasure();
    if (!enabled) return;

    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        scheduleMeasure();
      });
      ro.observe(scrollEl);
      if (scrollEl.firstElementChild) {
        ro.observe(scrollEl.firstElementChild);
      }
      if (trackRef.current) {
        ro.observe(trackRef.current);
      }
    }

    window.addEventListener("resize", scheduleMeasure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [enabled, metrics.hasOverflow, measureNow, scheduleMeasure, children]);

  useEffect(() => {
    return () => {
      if (rafMeasureRef.current !== null) {
        window.cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = null;
      }
    };
  }, []);

  // Unlock automatically on pointerdown outside the slider area or Esc key
  useEffect(() => {
    if (!locked) return;
    const onOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (barAreaRef.current && target && barAreaRef.current.contains(target)) {
        return;
      }
      setLocked(false);
      lastTapRef.current = null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLocked(false);
        lastTapRef.current = null;
      }
    };
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      setLocked(false);
      lastTapRef.current = null;
      return true;
    }, 26);
    return () => {
      window.removeEventListener("pointerdown", onOutsidePointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [locked]);

  const computeThumbGeometry = useCallback(
    (trackWidthPx: number, ratioValue: number, isLocked: boolean) => {
      const usableW = Math.max(0, trackWidthPx - TRACK_HORIZONTAL_PAD_PX * 2);
      const minThumb = isLocked ? LOCKED_MIN_THUMB_PX : NORMAL_MIN_THUMB_PX;
      const thumbWidth =
        usableW > 0 ? clamp(Math.round(usableW * ratioValue), Math.min(usableW, minThumb), usableW) : minThumb;
      const maxTravel = Math.max(0, usableW - thumbWidth);
      return { usableW, thumbWidth, maxTravel };
    },
    []
  );

  const handleTrackPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      if (e.pointerType === "mouse" && e.button !== 0) return;

      const scrollEl = scrollRef.current;
      const trackEl = trackRef.current;
      if (!scrollEl || !trackEl) return;

      const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      if (maxScroll <= OVERFLOW_THRESHOLD_PX) return;

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic pointer capture failures
      }

      const now = Date.now();
      const wasLocked = lockedRef.current;
      const prevTap = lastTapRef.current;
      const isDoubleTap =
        !wasLocked &&
        prevTap !== null &&
        now - prevTap.timeMs < DOUBLE_TAP_MAX_INTERVAL_MS &&
        Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < DOUBLE_TAP_MAX_DIST_PX;

      let justEnteredLocked = false;
      if (isDoubleTap) {
        lastTapRef.current = null;
        setLocked(true);
        lockedRef.current = true;
        justEnteredLocked = true;
      }

      const rect = trackEl.getBoundingClientRect();
      const ratioNow =
        scrollEl.scrollWidth > 0
          ? clamp(scrollEl.clientWidth / scrollEl.scrollWidth, 0.14, 1)
          : 1;
      const { thumbWidth, maxTravel } = computeThumbGeometry(
        rect.width,
        ratioNow,
        wasLocked || justEnteredLocked
      );
      const progressNow = clamp(scrollEl.scrollLeft / maxScroll, 0, 1);
      const currentThumbLeft = TRACK_HORIZONTAL_PAD_PX + progressNow * maxTravel;
      const localX = e.clientX - rect.left;
      const hitThumb =
        localX >= currentThumbLeft - 10 && localX <= currentThumbLeft + thumbWidth + 10;

      // In normal unlocked mode, tapping the empty track jumps smoothly to that position before dragging
      if (!wasLocked && !justEnteredLocked && !hitThumb && maxTravel > 0) {
        const targetThumbLeft = clamp(
          localX - thumbWidth / 2,
          TRACK_HORIZONTAL_PAD_PX,
          TRACK_HORIZONTAL_PAD_PX + maxTravel
        );
        const nextProgress = (targetThumbLeft - TRACK_HORIZONTAL_PAD_PX) / maxTravel;
        scrollEl.scrollLeft = nextProgress * maxScroll;
        measureNow();
      }

      gestureRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startScrollLeft: scrollEl.scrollLeft,
        maxMovePx: 0,
        wasLockedAtDown: wasLocked,
        justEnteredLocked,
        movedEnoughToDrag: false,
      };
      setDragging(true);
    },
    [computeThumbGeometry, measureNow]
  );

  const handleTrackPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== e.pointerId) return;

      const scrollEl = scrollRef.current;
      const trackEl = trackRef.current;
      if (!scrollEl || !trackEl) return;

      const dx = e.clientX - gesture.startX;
      const dy = e.clientY - gesture.startY;
      const dist = Math.hypot(dx, dy);
      gesture.maxMovePx = Math.max(gesture.maxMovePx, dist);

      const inLockedMode = gesture.wasLockedAtDown || gesture.justEnteredLocked;
      if (inLockedMode && !gesture.movedEnoughToDrag && Math.abs(dx) < 3) {
        return;
      }
      if (Math.abs(dx) >= 3 || dist >= TAP_MAX_MOVE_PX) {
        gesture.movedEnoughToDrag = true;
      }

      const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      if (maxScroll <= OVERFLOW_THRESHOLD_PX) return;

      const rect = trackEl.getBoundingClientRect();
      const ratioNow =
        scrollEl.scrollWidth > 0
          ? clamp(scrollEl.clientWidth / scrollEl.scrollWidth, 0.14, 1)
          : 1;
      const { maxTravel } = computeThumbGeometry(rect.width, ratioNow, lockedRef.current);
      if (maxTravel <= 0) return;

      const nextScrollLeft = clamp(
        gesture.startScrollLeft + (dx / maxTravel) * maxScroll,
        0,
        maxScroll
      );
      scrollEl.scrollLeft = nextScrollLeft;
      measureNow();
    },
    [computeThumbGeometry, measureNow]
  );

  const finishTrackPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      e.stopPropagation();
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== e.pointerId) return;

      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore pointer capture release error
      }

      gestureRef.current = null;
      setDragging(false);

      if (cancelled) {
        lastTapRef.current = null;
        return;
      }

      if (gesture.justEnteredLocked) {
        // Keep locked state active after double-tap (whether followed by immediate drag or tap release)
        return;
      }

      if (gesture.wasLockedAtDown) {
        if (!gesture.movedEnoughToDrag && gesture.maxMovePx < TAP_MAX_MOVE_PX) {
          setLocked(false);
          lastTapRef.current = null;
        }
        return;
      }

      if (gesture.maxMovePx < TAP_MAX_MOVE_PX) {
        lastTapRef.current = {
          timeMs: Date.now(),
          x: e.clientX,
          y: e.clientY,
        };
      } else {
        lastTapRef.current = null;
      }
    },
    []
  );

  const handleViewportTouch = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (enabled) {
        e.stopPropagation();
      }
    },
    [enabled]
  );

  const handleBarTouch = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
  }, []);

  const isDark = tone === "dark";
  const showSlider = enabled && metrics.hasOverflow;
  const effectiveTrackWidth = metrics.trackWidth > 0 ? metrics.trackWidth : 240;
  const { thumbWidth, maxTravel } = computeThumbGeometry(
    effectiveTrackWidth,
    metrics.ratio,
    locked
  );
  const thumbOffsetPx = TRACK_HORIZONTAL_PAD_PX + metrics.progress * maxTravel;

  const trackSlotBg = isDark
    ? locked
      ? "rgba(56, 189, 248, 0.24)"
      : "rgba(255, 255, 255, 0.16)"
    : locked
      ? "var(--accent-soft)"
      : "rgba(128, 148, 178, 0.24)";

  const thumbBg = locked
    ? "var(--accent)"
    : dragging
      ? "var(--accent)"
      : isDark
        ? "rgba(186, 224, 255, 0.82)"
        : "rgba(100, 116, 139, 0.68)";

  const thumbShadow = locked
    ? "0 0 0 3px var(--accent-soft), 0 0 14px var(--accent)"
    : dragging
      ? "0 0 0 2px var(--accent-soft)"
      : "0 1px 3px rgba(0, 0, 0, 0.24)";

  return (
    <div className={`min-w-0 max-w-full ${className}`}>
      <div
        ref={scrollRef}
        onScroll={scheduleMeasure}
        onTouchStart={handleViewportTouch}
        onTouchMove={handleViewportTouch}
        className={`max-w-full ${
          enabled ? "catlink-scroll-x-custom overflow-x-auto" : "overflow-x-hidden"
        } ${scrollClassName}`}
        style={scrollStyle}
      >
        {children}
      </div>

      {showSlider && (
        <div
          ref={barAreaRef}
          className="w-full select-none"
          style={{
            borderTop: isDark
              ? "1px solid rgba(255, 255, 255, 0.09)"
              : "1px solid var(--border-subtle)",
            background: isDark
              ? locked
                ? "rgba(14, 165, 233, 0.10)"
                : "rgba(255, 255, 255, 0.03)"
              : locked
                ? "var(--accent-soft)"
                : "rgba(var(--surface-rgb), 0.26)",
            touchAction: "none",
            WebkitUserSelect: "none",
            userSelect: "none",
            WebkitTouchCallout: "none",
          }}
          onContextMenu={(e) => e.preventDefault()}
          onTouchStart={handleBarTouch}
          onTouchMove={handleBarTouch}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            ref={trackRef}
            role="scrollbar"
            aria-label={ariaLabel}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(metrics.progress * 100)}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={(e) => finishTrackPointer(e, false)}
            onPointerCancel={(e) => finishTrackPointer(e, true)}
            onContextMenu={(e) => e.preventDefault()}
            onTouchStart={handleBarTouch}
            onTouchMove={handleBarTouch}
            onClick={(e) => e.stopPropagation()}
            className="relative w-full min-h-[34px] flex items-center cursor-pointer select-none touch-none"
            style={{
              touchAction: "none",
              WebkitUserSelect: "none",
              userSelect: "none",
              WebkitTouchCallout: "none",
            }}
          >
            {/* Centered visual rounded track slot */}
            <div
              className="w-full mx-2 rounded-full transition-all duration-150"
              style={{
                height: locked ? "10px" : "7px",
                background: trackSlotBg,
              }}
            />

            {/* High-contrast pill thumb */}
            <div
              className="absolute top-1/2 left-0 rounded-full pointer-events-none"
              style={{
                width: `${thumbWidth}px`,
                height: locked ? "14px" : dragging ? "12px" : "10px",
                transform: `translate3d(${thumbOffsetPx}px, -50%, 0)`,
                background: thumbBg,
                boxShadow: thumbShadow,
                border: locked
                  ? "1px solid rgba(255, 255, 255, 0.72)"
                  : "1px solid rgba(255, 255, 255, 0.22)",
                transition: dragging
                  ? "height 120ms ease, background-color 120ms ease, box-shadow 120ms ease"
                  : "height 150ms ease, width 150ms ease, background-color 150ms ease, box-shadow 150ms ease",
              }}
            />
          </div>

          {locked && (
            <div
              className="px-2.5 pb-1.5 flex items-center justify-between gap-2 text-[10.5px] font-medium select-none"
              style={{ color: isDark ? "#7dd3fc" : "var(--accent-strong)" }}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0 animate-pulse"
                  style={{ background: "var(--accent)" }}
                />
                <span>滑块已选中 · 左右拖动</span>
              </span>
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setLocked(false);
                  lastTapRef.current = null;
                }}
                className="text-[10px] opacity-80 hover:opacity-100 shrink-0 cursor-pointer px-1.5 py-0.5 rounded-full"
                style={{
                  background: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(var(--surface-rgb), 0.55)",
                }}
              >
                轻触解锁
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
