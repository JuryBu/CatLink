import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import {
  Copy,
  Expand,
  Eye,
  EyeOff,
  GripVertical,
  Minus,
  Pin,
  PinOff,
  Power,
  Shrink,
  Square,
} from "lucide-react";
import type { DesktopRemoteToolbarState } from "../api/remoteTypes";
import { formatRemotePrivacyWarning } from "../utils/remotePrefs";

const AUTO_COLLAPSE_INITIAL_MS = 3000;
const AUTO_COLLAPSE_LEAVE_MS = 900;
const AUTO_COLLAPSE_WARNING_MS = 5000;
const COLLAPSE_WINDOW_SHRINK_DELAY_MS = 140;
const HOVER_EXPAND_DEBOUNCE_MS = 220;
const COLLAPSED_DRAG_THRESHOLD_PX = 3;

type ToolbarTheme = DesktopRemoteToolbarState["theme_mode"];

function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

function normalizeTheme(raw: unknown): ToolbarTheme {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "light") return "light";
  if (s === "warm-dark" || s === "warm_dark") return "warm-dark";
  return "midnight-blue";
}

function normalizePrivacyMode(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "virtual_exclusive" || s === "capture_exempt_curtain") {
    return s;
  }
  return "none";
}

function formatPrivacyModeTooltip(
  active: boolean,
  mode: string,
  warning: string | null | undefined
): string {
  const warnText = formatRemotePrivacyWarning(warning);
  const actionHint = active ? "点击关闭隐私黑屏" : "点击开启隐私黑屏";
  if (warnText) {
    return `隐私黑屏告警：${warnText}（${actionHint}）`;
  }
  if (!active) {
    return "开启隐私黑屏（纯黑幕布 · 零闪秒切 · 不遮开始菜单/UAC）";
  }
  if (mode === "virtual_exclusive") {
    return "隐私黑屏已开启（硬件真熄屏 · 点击关闭隐私黑屏）";
  }
  return "隐私黑屏已开启（纯黑幕布 · 零闪秒切 · 不遮开始菜单/UAC · 点击关闭隐私黑屏）";
}

function normalizeToolbarState(
  raw: Partial<DesktopRemoteToolbarState> | null | undefined,
  fallback: DesktopRemoteToolbarState
): DesktopRemoteToolbarState {
  if (!raw || typeof raw !== "object") return fallback;
  const hasWarningKey = Object.prototype.hasOwnProperty.call(raw, "privacy_warning");
  const resolvedWarning = hasWarningKey
    ? typeof raw.privacy_warning === "string" && raw.privacy_warning.trim()
      ? raw.privacy_warning.trim()
      : null
    : fallback.privacy_warning ?? null;
  return {
    device_id: typeof raw.device_id === "string" ? raw.device_id : fallback.device_id,
    device_name: typeof raw.device_name === "string" ? raw.device_name : fallback.device_name,
    transport: typeof raw.transport === "string" && raw.transport.trim() ? raw.transport : fallback.transport,
    theme_mode: raw.theme_mode ? normalizeTheme(raw.theme_mode) : fallback.theme_mode,
    maximized: typeof raw.maximized === "boolean" ? raw.maximized : fallback.maximized,
    fullscreen: typeof raw.fullscreen === "boolean" ? raw.fullscreen : fallback.fullscreen,
    pinned: typeof raw.pinned === "boolean" ? raw.pinned : fallback.pinned,
    privacy_supported:
      typeof raw.privacy_supported === "boolean"
        ? raw.privacy_supported
        : fallback.privacy_supported,
    privacy_active:
      typeof raw.privacy_active === "boolean" ? raw.privacy_active : fallback.privacy_active,
    privacy_mode:
      typeof raw.privacy_mode === "string"
        ? normalizePrivacyMode(raw.privacy_mode)
        : fallback.privacy_mode,
    privacy_warning: resolvedWarning,
  };
}

function readPreviewInitialState(): {
  state: DesktopRemoteToolbarState;
  initialExpanded: boolean;
  lockExpanded: boolean;
} {
  const base: DesktopRemoteToolbarState = {
    device_id: "preview-host",
    device_name: "远程工作站",
    transport: "lan",
    theme_mode: "midnight-blue",
    maximized: false,
    fullscreen: false,
    pinned: false,
    privacy_supported: true,
    privacy_active: false,
    privacy_mode: "none",
    privacy_warning: null,
  };
  if (typeof window === "undefined") {
    return { state: base, initialExpanded: true, lockExpanded: false };
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get("theme");
    const transport = params.get("transport");
    const device = params.get("device");
    const collapsedParam = params.get("collapsed") === "1";
    const expandedParam = params.get("expanded") === "1";
    const pinnedParam = params.get("pinned") === "1";
    const privacyParam = params.get("privacy");
    const privacyModeParam = params.get("privacy_mode");
    const privacyWarningParam = params.get("privacy_warning")?.trim() || null;
    const privacyActive =
      privacyParam === "1" || privacyParam === "true" || privacyParam === "on";
    const privacyMode = privacyActive
      ? normalizePrivacyMode(privacyModeParam || "capture_exempt_curtain")
      : "none";
    return {
      state: {
        ...base,
        device_name: device?.trim() || base.device_name,
        transport: transport?.trim() || base.transport,
        theme_mode: theme ? normalizeTheme(theme) : base.theme_mode,
        pinned: pinnedParam || expandedParam,
        privacy_supported: true,
        privacy_active: privacyActive,
        privacy_mode: privacyMode,
        privacy_warning: privacyWarningParam,
      },
      initialExpanded: Boolean(privacyWarningParam) || !collapsedParam,
      lockExpanded: expandedParam || Boolean(privacyWarningParam),
    };
  } catch {
    return { state: base, initialExpanded: true, lockExpanded: false };
  }
}

async function invokeToolbarCommand<T>(
  cmd: string,
  args?: Record<string, unknown>,
  onError?: (message: string) => void
): Promise<T | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<T>(cmd, args);
  } catch (err) {
    if (onError) {
      const msg = err instanceof Error ? err.message : String(err || "操作失败");
      onError(msg);
    }
    return null;
  }
}

function formatTransportBadge(transport: string): { label: string; isLan: boolean } {
  const norm = transport.trim().toLowerCase();
  if (norm === "lan" || norm === "direct") {
    return { label: "LAN", isLan: true };
  }
  if (norm === "relay_443" || norm === "relay") {
    return { label: "443 隧道", isLan: false };
  }
  return { label: norm ? transport : "LAN", isLan: true };
}

function getCapsuleSurfaceStyle(theme: ToolbarTheme): {
  capsuleBg: string;
  capsuleBorder: string;
  capsuleShadow: string;
  pillBarBg: string;
  pillBarBorder: string;
  dividerColor: string;
  btnHoverBg: string;
} {
  if (theme === "light") {
    return {
      capsuleBg: "rgba(248, 251, 255, 0.90)",
      capsuleBorder: "1px solid rgba(47, 155, 244, 0.34)",
      capsuleShadow:
        "0 6px 20px rgba(15, 32, 60, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.92)",
      pillBarBg: "rgba(248, 251, 255, 0.88)",
      pillBarBorder: "1px solid rgba(47, 155, 244, 0.48)",
      dividerColor: "rgba(15, 23, 42, 0.12)",
      btnHoverBg: "rgba(47, 155, 244, 0.12)",
    };
  }
  if (theme === "warm-dark") {
    return {
      capsuleBg: "rgba(28, 29, 34, 0.88)",
      capsuleBorder: "1px solid rgba(235, 176, 94, 0.34)",
      capsuleShadow:
        "0 8px 22px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 238, 210, 0.14)",
      pillBarBg: "rgba(32, 31, 36, 0.86)",
      pillBarBorder: "1px solid rgba(235, 176, 94, 0.45)",
      dividerColor: "rgba(255, 245, 230, 0.14)",
      btnHoverBg: "rgba(235, 176, 94, 0.16)",
    };
  }
  return {
    capsuleBg: "rgba(16, 25, 44, 0.88)",
    capsuleBorder: "1px solid rgba(90, 200, 250, 0.36)",
    capsuleShadow:
      "0 8px 24px rgba(4, 10, 24, 0.50), inset 0 1px 0 rgba(160, 224, 255, 0.16)",
    pillBarBg: "rgba(18, 28, 50, 0.86)",
    pillBarBorder: "1px solid rgba(90, 200, 250, 0.48)",
    dividerColor: "rgba(186, 226, 255, 0.15)",
    btnHoverBg: "rgba(90, 200, 250, 0.16)",
  };
}

export function RemoteToolbarOverlay() {
  const previewInitRef = useRef(readPreviewInitialState());
  const [toolbarState, setToolbarState] = useState<DesktopRemoteToolbarState>(
    () => previewInitRef.current.state
  );
  const [expanded, setExpanded] = useState<boolean>(() => previewInitRef.current.initialExpanded);
  const [disconnecting, setDisconnecting] = useState<boolean>(false);
  const [togglingPrivacy, setTogglingPrivacy] = useState<boolean>(false);
  const [privacyError, setPrivacyError] = useState<string | null>(null);
  const [dismissedWarningText, setDismissedWarningText] = useState<string | null>(null);
  const [hoveredBtn, setHoveredBtn] = useState<string | null>(null);
  const [dragging, setDragging] = useState<boolean>(false);

  const isHoveredRef = useRef<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const pinnedRef = useRef<boolean>(toolbarState.pinned);
  const expandedRef = useRef<boolean>(expanded);
  const collapseTimerRef = useRef<number | null>(null);
  const shrinkWindowTimerRef = useRef<number | null>(null);
  const hoverExpandTimerRef = useRef<number | null>(null);
  const privacyErrorTimerRef = useRef<number | null>(null);
  const lastAutoExpandedWarningRef = useRef<string | null>(null);

  const dragBeginPromiseRef = useRef<Promise<boolean | null> | null>(null);
  const dragTickInFlightRef = useRef<boolean>(false);
  const dragTickPendingRef = useRef<boolean>(false);
  const dragRafRef = useRef<number | null>(null);
  const pendingCollapsedDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startedDrag: boolean;
  } | null>(null);

  pinnedRef.current = toolbarState.pinned;
  expandedRef.current = expanded;

  const clearHoverExpandTimer = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
  }, []);

  const clearCollapseTimers = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (shrinkWindowTimerRef.current !== null) {
      window.clearTimeout(shrinkWindowTimerRef.current);
      shrinkWindowTimerRef.current = null;
    }
  }, []);

  const expandToolbar = useCallback(() => {
    clearHoverExpandTimer();
    clearCollapseTimers();
    if (!expandedRef.current) {
      expandedRef.current = true;
      setExpanded(true);
      void invokeToolbarCommand<boolean>("desktop_remote_set_toolbar_expanded", {
        expanded: true,
      });
    }
  }, [clearCollapseTimers, clearHoverExpandTimer]);

  const scheduleAutoCollapse = useCallback(
    (delayMs: number) => {
      clearCollapseTimers();
      if (pinnedRef.current || isDraggingRef.current || previewInitRef.current.lockExpanded) {
        return;
      }
      collapseTimerRef.current = window.setTimeout(() => {
        collapseTimerRef.current = null;
        if (pinnedRef.current || isHoveredRef.current || isDraggingRef.current) {
          return;
        }
        expandedRef.current = false;
        setExpanded(false);
        shrinkWindowTimerRef.current = window.setTimeout(() => {
          shrinkWindowTimerRef.current = null;
          if (!expandedRef.current && !pinnedRef.current) {
            void invokeToolbarCommand<boolean>("desktop_remote_set_toolbar_expanded", {
              expanded: false,
            });
          }
        }, COLLAPSE_WINDOW_SHRINK_DELAY_MS);
      }, delayMs);
    },
    [clearCollapseTimers]
  );

  // Enforce transparent overlay document attributes and sync resolved CatLink theme
  useEffect(() => {
    document.documentElement.dataset.transparentOverlay = "true";
    document.documentElement.dataset.theme = toolbarState.theme_mode;
  }, [toolbarState.theme_mode]);

  // Hydrate initial toolbar state from Rust & listen to live state updates
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    if (isTauriRuntime()) {
      void invokeToolbarCommand<DesktopRemoteToolbarState>("desktop_remote_toolbar_state").then(
        (res) => {
          if (!disposed && res) {
            if (res.pinned) {
              pinnedRef.current = true;
              expandToolbar();
            }
            setToolbarState((prev) => normalizeToolbarState(res, prev));
          }
        }
      );

      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<DesktopRemoteToolbarState>("desktop-remote-toolbar-state", (ev) => {
            if (disposed || !ev.payload) return;
            if (ev.payload.pinned) {
              pinnedRef.current = true;
              expandToolbar();
            }
            setToolbarState((prev) => normalizeToolbarState(ev.payload, prev));
          })
        )
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {
          // ignore
        });
    }

    if (previewInitRef.current.initialExpanded && !previewInitRef.current.lockExpanded) {
      scheduleAutoCollapse(AUTO_COLLAPSE_INITIAL_MS);
    }

    return () => {
      disposed = true;
      unlisten?.();
      clearHoverExpandTimer();
      clearCollapseTimers();
      if (privacyErrorTimerRef.current !== null) {
        window.clearTimeout(privacyErrorTimerRef.current);
        privacyErrorTimerRef.current = null;
      }
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        void invokeToolbarCommand<boolean>("desktop_remote_end_drag");
      }
    };
  }, [clearCollapseTimers, clearHoverExpandTimer, expandToolbar, scheduleAutoCollapse]);

  const flushDragTick = useCallback(() => {
    dragRafRef.current = null;
    if (!isDraggingRef.current) return;
    if (dragTickInFlightRef.current) {
      dragTickPendingRef.current = true;
      return;
    }
    dragTickInFlightRef.current = true;
    dragTickPendingRef.current = false;
    const beginWait = dragBeginPromiseRef.current;
    const run = beginWait
      ? beginWait.then(() =>
          isDraggingRef.current
            ? invokeToolbarCommand<boolean>("desktop_remote_drag_tick")
            : null
        )
      : invokeToolbarCommand<boolean>("desktop_remote_drag_tick");
    void run.finally(() => {
      dragTickInFlightRef.current = false;
      if (dragTickPendingRef.current && isDraggingRef.current && dragRafRef.current === null) {
        dragTickPendingRef.current = false;
        dragRafRef.current = window.requestAnimationFrame(flushDragTick);
      }
    });
  }, []);

  const canDragWindow = !toolbarState.fullscreen && !toolbarState.maximized;

  const handleGripPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !canDragWindow) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture fallback
      }
      clearHoverExpandTimer();
      clearCollapseTimers();
      isDraggingRef.current = true;
      dragTickPendingRef.current = false;
      setDragging(true);
      const beginPromise = invokeToolbarCommand<boolean>("desktop_remote_begin_drag");
      dragBeginPromiseRef.current = beginPromise;
      void beginPromise.finally(() => {
        if (dragBeginPromiseRef.current === beginPromise) {
          dragBeginPromiseRef.current = null;
        }
      });
    },
    [canDragWindow, clearCollapseTimers, clearHoverExpandTimer]
  );

  const handleGripPointerMove = useCallback(
    (_e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      if (dragRafRef.current === null) {
        dragRafRef.current = window.requestAnimationFrame(flushDragTick);
      }
    },
    [flushDragTick]
  );

  const finishGripDrag = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      dragTickPendingRef.current = false;
      setDragging(false);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      const beginWait = dragBeginPromiseRef.current;
      dragBeginPromiseRef.current = null;
      if (beginWait) {
        void beginWait.finally(() => {
          void invokeToolbarCommand<boolean>("desktop_remote_end_drag");
        });
      } else {
        void invokeToolbarCommand<boolean>("desktop_remote_end_drag");
      }
      if (!isHoveredRef.current && !pinnedRef.current) {
        scheduleAutoCollapse(AUTO_COLLAPSE_LEAVE_MS);
      }
    },
    [scheduleAutoCollapse]
  );

  const handleCollapsedPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      clearHoverExpandTimer();
      clearCollapseTimers();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture fallback
      }
      pendingCollapsedDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startedDrag: false,
      };
    },
    [clearCollapseTimers, clearHoverExpandTimer]
  );

  const handleCollapsedPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const pending = pendingCollapsedDragRef.current;
      if (!pending || pending.pointerId !== e.pointerId) return;
      if (!pending.startedDrag) {
        if (!canDragWindow) return;
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist < COLLAPSED_DRAG_THRESHOLD_PX) return;
        pending.startedDrag = true;
        clearHoverExpandTimer();
        clearCollapseTimers();
        isDraggingRef.current = true;
        dragTickPendingRef.current = false;
        setDragging(true);
        const beginPromise = invokeToolbarCommand<boolean>("desktop_remote_begin_drag");
        dragBeginPromiseRef.current = beginPromise;
        void beginPromise.finally(() => {
          if (dragBeginPromiseRef.current === beginPromise) {
            dragBeginPromiseRef.current = null;
          }
        });
      }
      if (dragRafRef.current === null) {
        dragRafRef.current = window.requestAnimationFrame(flushDragTick);
      }
    },
    [canDragWindow, clearCollapseTimers, clearHoverExpandTimer, flushDragTick]
  );

  const finishCollapsedPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const pending = pendingCollapsedDragRef.current;
      if (!pending || pending.pointerId !== e.pointerId) return;
      pendingCollapsedDragRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (pending.startedDrag) {
        isDraggingRef.current = false;
        dragTickPendingRef.current = false;
        setDragging(false);
        if (dragRafRef.current !== null) {
          window.cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        const beginWait = dragBeginPromiseRef.current;
        dragBeginPromiseRef.current = null;
        if (beginWait) {
          void beginWait.finally(() => {
            void invokeToolbarCommand<boolean>("desktop_remote_end_drag");
          });
        } else {
          void invokeToolbarCommand<boolean>("desktop_remote_end_drag");
        }
        return;
      }
      if (!cancelled) {
        expandToolbar();
      }
    },
    [expandToolbar]
  );

  const rawPrivacyWarningText =
    typeof toolbarState.privacy_warning === "string" && toolbarState.privacy_warning.trim()
      ? toolbarState.privacy_warning.trim()
      : null;
  const translatedPrivacyWarning = formatRemotePrivacyWarning(rawPrivacyWarningText);
  const translatedPrivacyError = formatRemotePrivacyWarning(privacyError);

  useEffect(() => {
    if (!translatedPrivacyWarning) {
      lastAutoExpandedWarningRef.current = null;
      setDismissedWarningText(null);
      return;
    }
    if (lastAutoExpandedWarningRef.current !== translatedPrivacyWarning) {
      lastAutoExpandedWarningRef.current = translatedPrivacyWarning;
      setDismissedWarningText(null);
      expandToolbar();
      if (!pinnedRef.current) {
        scheduleAutoCollapse(AUTO_COLLAPSE_WARNING_MS);
      }
    }
  }, [expandToolbar, scheduleAutoCollapse, translatedPrivacyWarning]);

  // Prevent browser mousedown focus steal so Moonlight retains keyboard focus for --capture-system-keys always
  const preventFocusSteal = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
  }, []);

  const handleDismissPrivacyWarning = useCallback(
    (e: ReactMouseEvent<HTMLButtonElement>) => {
      if (!translatedPrivacyWarning && !privacyError) return;
      e.preventDefault();
      if (translatedPrivacyWarning) {
        setDismissedWarningText(translatedPrivacyWarning);
      }
      setPrivacyError(null);
      if (privacyErrorTimerRef.current !== null) {
        window.clearTimeout(privacyErrorTimerRef.current);
        privacyErrorTimerRef.current = null;
      }
    },
    [privacyError, translatedPrivacyWarning]
  );

  const handleTogglePrivacy = useCallback(async () => {
    if (togglingPrivacy) return;
    const nextEnabled = !toolbarState.privacy_active;
    setTogglingPrivacy(true);
    setPrivacyError(null);
    if (translatedPrivacyWarning) {
      setDismissedWarningText(translatedPrivacyWarning);
    }
    if (privacyErrorTimerRef.current !== null) {
      window.clearTimeout(privacyErrorTimerRef.current);
      privacyErrorTimerRef.current = null;
    }
    try {
      let invokeErr: string | null = null;
      const updated = await invokeToolbarCommand<DesktopRemoteToolbarState>(
        "desktop_remote_toggle_privacy",
        {
          enabled: nextEnabled,
          mode: "capture_exempt_curtain",
        },
        (msg) => {
          invokeErr = msg;
        }
      );
      if (updated) {
        setToolbarState((prev) => normalizeToolbarState(updated, prev));
      } else if (invokeErr) {
        setPrivacyError(invokeErr);
        expandToolbar();
        if (!pinnedRef.current) {
          scheduleAutoCollapse(AUTO_COLLAPSE_WARNING_MS);
        }
        privacyErrorTimerRef.current = window.setTimeout(() => {
          privacyErrorTimerRef.current = null;
          setPrivacyError(null);
          if (!isHoveredRef.current && !pinnedRef.current) {
            scheduleAutoCollapse(AUTO_COLLAPSE_LEAVE_MS);
          }
        }, AUTO_COLLAPSE_WARNING_MS);
      } else if (!isTauriRuntime()) {
        setToolbarState((prev) => ({
          ...prev,
          privacy_supported: true,
          privacy_active: nextEnabled,
          privacy_mode: nextEnabled ? "capture_exempt_curtain" : "none",
          privacy_warning: null,
        }));
      }
    } finally {
      setTogglingPrivacy(false);
    }
  }, [
    expandToolbar,
    scheduleAutoCollapse,
    togglingPrivacy,
    toolbarState.privacy_active,
    translatedPrivacyWarning,
  ]);

  const handleTogglePin = useCallback(async () => {
    const nextPinned = !toolbarState.pinned;
    setToolbarState((prev) => ({ ...prev, pinned: nextPinned }));
    if (nextPinned) {
      expandToolbar();
    }
    const updated = await invokeToolbarCommand<DesktopRemoteToolbarState>(
      "desktop_remote_set_toolbar_pinned",
      { pinned: nextPinned }
    );
    if (updated) {
      setToolbarState((prev) => normalizeToolbarState(updated, prev));
    }
    if (!nextPinned && !isHoveredRef.current) {
      scheduleAutoCollapse(AUTO_COLLAPSE_LEAVE_MS);
    }
  }, [expandToolbar, scheduleAutoCollapse, toolbarState.pinned]);

  const handleToggleMaximize = useCallback(async () => {
    const updated = await invokeToolbarCommand<DesktopRemoteToolbarState>(
      "desktop_remote_toggle_maximize"
    );
    if (updated) {
      setToolbarState((prev) => normalizeToolbarState(updated, prev));
    } else {
      setToolbarState((prev) => ({
        ...prev,
        maximized: !(prev.maximized || prev.fullscreen),
        fullscreen: false,
      }));
    }
  }, []);

  const handleToggleFullscreen = useCallback(async () => {
    const updated = await invokeToolbarCommand<DesktopRemoteToolbarState>(
      "desktop_remote_toggle_fullscreen"
    );
    if (updated) {
      setToolbarState((prev) => normalizeToolbarState(updated, prev));
    } else {
      setToolbarState((prev) => ({
        ...prev,
        fullscreen: !prev.fullscreen,
        maximized: prev.fullscreen ? prev.maximized : false,
      }));
    }
  }, []);

  const handleMinimize = useCallback(async () => {
    await invokeToolbarCommand<boolean>("desktop_remote_minimize");
  }, []);

  const handleFocusMain = useCallback(async () => {
    await invokeToolbarCommand<boolean>("desktop_remote_focus_main");
  }, []);

  const handleDisconnect = useCallback(async () => {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      await invokeToolbarCommand<boolean>("desktop_remote_toolbar_disconnect");
    } finally {
      if (!isTauriRuntime()) {
        window.setTimeout(() => setDisconnecting(false), 600);
      }
    }
  }, [disconnecting]);

  const handleRootMouseEnter = useCallback(() => {
    isHoveredRef.current = true;
    clearCollapseTimers();
    if (expandedRef.current || isDraggingRef.current || pendingCollapsedDragRef.current) {
      return;
    }
    clearHoverExpandTimer();
    hoverExpandTimerRef.current = window.setTimeout(() => {
      hoverExpandTimerRef.current = null;
      if (
        isHoveredRef.current &&
        !expandedRef.current &&
        !isDraggingRef.current &&
        !pendingCollapsedDragRef.current
      ) {
        expandToolbar();
      }
    }, HOVER_EXPAND_DEBOUNCE_MS);
  }, [clearCollapseTimers, clearHoverExpandTimer, expandToolbar]);

  const handleRootMouseLeave = useCallback(() => {
    isHoveredRef.current = false;
    clearHoverExpandTimer();
    setHoveredBtn(null);
    if (!isDraggingRef.current && !pinnedRef.current) {
      scheduleAutoCollapse(AUTO_COLLAPSE_LEAVE_MS);
    }
  }, [clearHoverExpandTimer, scheduleAutoCollapse]);

  const surface = getCapsuleSurfaceStyle(toolbarState.theme_mode);
  const badge = formatTransportBadge(toolbarState.transport);
  const displayDeviceName = toolbarState.device_name.trim() || "远程桌面";
  const activePrivacyWarning =
    translatedPrivacyWarning && dismissedWarningText !== translatedPrivacyWarning
      ? translatedPrivacyWarning
      : null;
  const effectivePrivacyWarning = activePrivacyWarning || translatedPrivacyError;
  const hasPrivacyWarning = Boolean(effectivePrivacyWarning);
  const privacyTooltip = formatPrivacyModeTooltip(
    toolbarState.privacy_active,
    toolbarState.privacy_mode,
    effectivePrivacyWarning
  );
  const collapsedPrivacyPrefix = hasPrivacyWarning
    ? `隐私黑屏告警：${effectivePrivacyWarning} · `
    : toolbarState.privacy_active
      ? `隐私黑屏已开启（${toolbarState.privacy_mode === "virtual_exclusive" ? "硬件真熄屏" : "纯黑幕布"}） · `
      : "";
  const collapsedPulseStyle = hasPrivacyWarning
    ? {
        background: "var(--warn)",
        boxShadow: "0 0 7px var(--warn)",
      }
    : toolbarState.privacy_active
      ? toolbarState.theme_mode === "light"
        ? {
            background: "#6366f1",
            boxShadow: "0 0 7px rgba(99, 102, 241, 0.85)",
          }
        : {
            background: "#a78bfa",
            boxShadow: "0 0 8px rgba(167, 139, 250, 0.90)",
          }
      : {
          background: "var(--ok)",
          boxShadow: "0 0 6px var(--ok)",
        };

  const privacyBtnStyle = () => {
    if (hasPrivacyWarning) {
      return {
        background:
          hoveredBtn === "privacy"
            ? "rgba(245, 158, 11, 0.34)"
            : "rgba(245, 158, 11, 0.22)",
        color: "var(--warn)",
        border: "1px solid rgba(245, 158, 11, 0.62)",
        boxShadow: "0 0 8px rgba(245, 158, 11, 0.36)",
      };
    }
    if (toolbarState.privacy_active) {
      if (toolbarState.theme_mode === "light") {
        return {
          background:
            hoveredBtn === "privacy"
              ? "rgba(99, 102, 241, 0.24)"
              : "rgba(99, 102, 241, 0.16)",
          color: "#4f46e5",
          border: "1px solid rgba(99, 102, 241, 0.44)",
          boxShadow: "0 0 8px rgba(99, 102, 241, 0.22)",
        };
      }
      return {
        background:
          hoveredBtn === "privacy"
            ? "rgba(139, 124, 255, 0.30)"
            : "rgba(139, 124, 255, 0.20)",
        color: "#b7abff",
        border: "1px solid rgba(155, 140, 255, 0.50)",
        boxShadow: "0 0 10px rgba(139, 124, 255, 0.30)",
      };
    }
    return {
      ...iconBtnStyle("privacy"),
      opacity: !toolbarState.privacy_supported && isTauriRuntime() ? 0.55 : 1,
    };
  };

  const iconBtnStyle = (id: string, active = false, danger = false) => ({
    background: danger
      ? hoveredBtn === id
        ? "rgba(229, 72, 77, 0.92)"
        : "rgba(229, 72, 77, 0.20)"
      : active
        ? "var(--accent-soft)"
        : hoveredBtn === id
          ? surface.btnHoverBg
          : "transparent",
    color: danger
      ? hoveredBtn === id
        ? "#ffffff"
        : "var(--danger)"
      : active
        ? "var(--accent)"
        : "var(--text-secondary)",
    border: danger
      ? "1px solid rgba(229, 72, 77, 0.34)"
      : active
        ? "1px solid rgba(90, 200, 250, 0.32)"
        : "1px solid transparent",
  });

  return (
    <div
      className="w-full h-full flex items-start justify-center select-none overflow-hidden"
      style={{ background: "transparent" }}
      onMouseEnter={handleRootMouseEnter}
      onMouseLeave={handleRootMouseLeave}
      onMouseDown={preventFocusSteal}
    >
      <style>{`
        @keyframes catlinkRemotePulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.55; transform: scale(0.86); }
        }
      `}</style>

      {!expanded ? (
        <div
          role="button"
          tabIndex={0}
          onPointerDown={handleCollapsedPointerDown}
          onPointerMove={handleCollapsedPointerMove}
          onPointerUp={(e) => finishCollapsedPointer(e, false)}
          onPointerCancel={(e) => finishCollapsedPointer(e, true)}
          onDoubleClick={handleToggleMaximize}
          onMouseDown={preventFocusSteal}
          aria-label="按住拖动远控窗口或点击展开顶栏"
          title={
            collapsedPrivacyPrefix +
            (canDragWindow
              ? "按住直接拖动窗口 · 单击/悬停展开顶栏 · 双击最大化"
              : "单击/悬停展开猫猫连线远控顶栏 · 双击还原窗口")
          }
          className="flex items-center justify-center w-full h-full border-0 p-0"
          style={{
            background: "transparent",
            outline: "none",
            cursor: canDragWindow ? (dragging ? "grabbing" : "grab") : "pointer",
            touchAction: "none",
          }}
        >
          <span
            className="flex items-center justify-center gap-2 rounded-full transition-all duration-150 pointer-events-none"
            style={{
              width: "124px",
              height: "10px",
              background: surface.pillBarBg,
              border: surface.pillBarBorder,
              backdropFilter: "blur(16px) saturate(1.55)",
              WebkitBackdropFilter: "blur(16px) saturate(1.55)",
              boxShadow: "0 3px 12px rgba(6, 14, 34, 0.36)",
            }}
          >
            <span
              className="rounded-full shrink-0"
              style={{
                width: "4px",
                height: "4px",
                ...collapsedPulseStyle,
                animation: "catlinkRemotePulse 2.4s ease-in-out infinite",
              }}
            />
            <span
              className="rounded-full"
              style={{
                width: "42px",
                height: "2.5px",
                background: "var(--accent)",
                opacity: 0.85,
              }}
            />
            <span
              className="flex items-center gap-[2px] shrink-0"
              style={{ opacity: 0.65 }}
            >
              <span className="rounded-full" style={{ width: "2.5px", height: "2.5px", background: "var(--text-secondary)" }} />
              <span className="rounded-full" style={{ width: "2.5px", height: "2.5px", background: "var(--text-secondary)" }} />
              <span className="rounded-full" style={{ width: "2.5px", height: "2.5px", background: "var(--text-secondary)" }} />
            </span>
          </span>
        </div>
      ) : (
        <div
          className="anim-pop flex items-center gap-1.5 px-2 rounded-full"
          style={{
            marginTop: "2px",
            height: "36px",
            maxWidth: "472px",
            background: surface.capsuleBg,
            border: surface.capsuleBorder,
            boxShadow: surface.capsuleShadow,
            backdropFilter: "blur(20px) saturate(1.55)",
            WebkitBackdropFilter: "blur(20px) saturate(1.55)",
          }}
        >
          {/* Wide left drag region: grip + status dot + device name + transport badge */}
          <div
            onPointerDown={handleGripPointerDown}
            onPointerMove={handleGripPointerMove}
            onPointerUp={finishGripDrag}
            onPointerCancel={finishGripDrag}
            onDoubleClick={handleToggleMaximize}
            onMouseDown={preventFocusSteal}
            title={
              canDragWindow
                ? "按住此处直接拖动远控窗口 · 双击切换最大化"
                : "退出最大化/全屏后可拖动 · 双击还原窗口"
            }
            className="flex items-center gap-1.5 min-w-0 pr-1 py-1 rounded-full transition-opacity"
            style={{
              cursor: canDragWindow ? (dragging ? "grabbing" : "grab") : "default",
              touchAction: "none",
            }}
          >
            <span
              className="flex items-center justify-center rounded-full shrink-0"
              style={{
                width: "20px",
                height: "24px",
                color: "var(--text-muted)",
                opacity: canDragWindow ? 0.92 : 0.45,
              }}
            >
              <GripVertical className="w-3.5 h-3.5 pointer-events-none" />
            </span>

            {/* Live pulse dot + target device name */}
            <div className="flex items-center gap-1.5 min-w-0 max-w-[116px] pr-0.5 pointer-events-none">
              <span
                className="rounded-full shrink-0"
                style={{
                  width: "7px",
                  height: "7px",
                  background: "var(--ok)",
                  boxShadow: "0 0 8px var(--ok)",
                  animation: "catlinkRemotePulse 2.4s ease-in-out infinite",
                }}
              />
              <span
                className="truncate text-[12px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
                title={displayDeviceName}
              >
                {displayDeviceName}
              </span>
            </div>

            {/* Transport pill badge */}
            <span
              className="shrink-0 rounded-full px-1.5 py-[2px] text-[10px] font-semibold leading-none tracking-tight pointer-events-none"
              style={
                badge.isLan
                  ? {
                      background: "rgba(18, 184, 134, 0.16)",
                      color: "var(--ok)",
                      border: "1px solid rgba(18, 184, 134, 0.30)",
                    }
                  : {
                      background: "var(--accent-soft)",
                      color: "var(--accent)",
                      border: "1px solid rgba(90, 200, 250, 0.30)",
                    }
              }
            >
              {badge.label}
            </span>
          </div>

          {/* Subtle divider */}
          <span
            className="shrink-0 mx-0.5"
            style={{
              width: "1px",
              height: "14px",
              background: surface.dividerColor,
            }}
          />

          {/* Quick action buttons */}
          <div className="flex items-center gap-[3px] shrink-0">
            <button
              type="button"
              disabled={togglingPrivacy}
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("privacy")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleTogglePrivacy()}
              onContextMenu={handleDismissPrivacyWarning}
              title={privacyTooltip}
              aria-label={privacyTooltip}
              aria-pressed={toolbarState.privacy_active}
              className="spring-btn relative flex items-center justify-center rounded-full cursor-pointer disabled:opacity-55"
              style={{ width: "26px", height: "26px", ...privacyBtnStyle() }}
            >
              {toolbarState.privacy_active ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
              {hasPrivacyWarning && (
                <span
                  aria-hidden="true"
                  className="absolute rounded-full pointer-events-none"
                  style={{
                    top: "2px",
                    right: "2px",
                    width: "5px",
                    height: "5px",
                    background: "var(--danger)",
                    boxShadow: "0 0 6px var(--danger)",
                  }}
                />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("pin")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleTogglePin()}
              title={toolbarState.pinned ? "取消顶栏常驻（自动收起）" : "图钉常驻顶栏"}
              aria-label={toolbarState.pinned ? "取消顶栏常驻" : "图钉常驻顶栏"}
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer"
              style={{ width: "26px", height: "26px", ...iconBtnStyle("pin", toolbarState.pinned) }}
            >
              {toolbarState.pinned ? (
                <PinOff className="w-3.5 h-3.5" />
              ) : (
                <Pin className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("max")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleToggleMaximize()}
              title={
                toolbarState.maximized || toolbarState.fullscreen
                  ? "还原为居中圆角窗口"
                  : "无边框最大化（保留任务栏）"
              }
              aria-label="切换窗口最大化"
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer"
              style={{
                width: "26px",
                height: "26px",
                ...iconBtnStyle("max", toolbarState.maximized),
              }}
            >
              {toolbarState.maximized || toolbarState.fullscreen ? (
                <Copy className="w-3.5 h-3.5" />
              ) : (
                <Square className="w-3 h-3" />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("fs")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleToggleFullscreen()}
              title={toolbarState.fullscreen ? "退出无边框全屏" : "进入无边框全屏"}
              aria-label="切换无边框全屏"
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer"
              style={{
                width: "26px",
                height: "26px",
                ...iconBtnStyle("fs", toolbarState.fullscreen),
              }}
            >
              {toolbarState.fullscreen ? (
                <Shrink className="w-3.5 h-3.5" />
              ) : (
                <Expand className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("min")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleMinimize()}
              title="最小化远控窗口"
              aria-label="最小化远控窗口"
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer"
              style={{ width: "26px", height: "26px", ...iconBtnStyle("min") }}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("home")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleFocusMain()}
              title="回到猫猫连线主窗口"
              aria-label="回到猫猫连线主窗口"
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer"
              style={{ width: "26px", height: "26px", ...iconBtnStyle("home") }}
            >
              <svg viewBox="0 0 36 36" className="w-4 h-4 pointer-events-none" aria-hidden="true">
                <path
                  d="M7 13L9.5 5.5L15 10.2C16.8 9.6 19.2 9.6 21 10.2L26.5 5.5L29 13C30.8 15.2 32 18 32 21C32 27.6 25.8 32 18 32C10.2 32 4 27.6 4 21C4 18 5.2 15.2 7 13Z"
                  fill="rgba(24, 34, 54, 0.88)"
                  stroke="var(--accent)"
                  strokeWidth="1.9"
                />
                <circle cx="14.2" cy="21" r="3.4" fill="none" stroke="#f8be6e" strokeWidth="2.4" />
                <circle cx="21.8" cy="21" r="3.4" fill="none" stroke="#66d6ff" strokeWidth="2.4" />
              </svg>
            </button>

            <button
              type="button"
              disabled={disconnecting}
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setHoveredBtn("disconnect")}
              onMouseLeave={() => setHoveredBtn(null)}
              onClick={() => void handleDisconnect()}
              title="断开远控并释放远端显存"
              aria-label="断开远控并释放远端显存"
              className="spring-btn flex items-center justify-center rounded-full cursor-pointer disabled:opacity-55"
              style={{
                width: "26px",
                height: "26px",
                ...iconBtnStyle("disconnect", false, true),
              }}
            >
              <Power className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
