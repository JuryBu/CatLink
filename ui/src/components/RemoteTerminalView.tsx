import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ClipboardPaste,
  Copy,
  Eraser,
  Loader2,
  Monitor,
  RefreshCw,
  Terminal as TerminalIcon,
  Wifi,
  Zap,
} from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { CatLinkGatewayClient } from "../api/client";
import {
  copyTextToClipboard,
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../api/platform";
import type { RemoteDeviceCard, RemoteTerminalTransportMode } from "../api/remoteTypes";
import {
  TERMINAL_COPY_FALLBACK_MAX_CHARS,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_QUICK_KEYS,
  appendBoundedTerminalTranscript,
  canDeviceOpenTerminal,
  clampTerminalFontSize,
  formatTerminalExitSummary,
  formatTerminalShellLabel,
  getDefaultTerminalFontSize,
  getTerminalSnippetsForDevice,
  isFatalTerminalWsErrorCode,
  mergeOrderedTerminalChunks,
  parseTerminalWsFrame,
  resolveTerminalTheme,
  sanitizeTerminalSize,
  type TerminalPlatform,
  type TerminalQuickKey,
  type TerminalSnippet,
  type TerminalThemeMode,
} from "../utils/remoteTerminal";

export interface RemoteTerminalViewProps {
  client: CatLinkGatewayClient | null;
  device: RemoteDeviceCard;
  availableDevices: RemoteDeviceCard[];
  resolvedTheme: TerminalThemeMode;
  platform?: TerminalPlatform;
  onBack: () => void;
  onSelectDevice: (deviceId: string) => void;
  onSwitchToDesktop?: (device: RemoteDeviceCard) => void;
}

type ConnectionPhase = "connecting" | "connected" | "exited" | "unsupported" | "error";

interface ActiveTerminalSession {
  sessionId: string;
  deviceId: string;
  transport: RemoteTerminalTransportMode | null;
  closed: boolean;
}

const WS_HANDSHAKE_TIMEOUT_MS = 2_500;
const WS_PING_INTERVAL_MS = 25_000;
const WS_PONG_TIMEOUT_MS = 12_000;
const POLL_WAIT_MS = 6_000;
const POLL_INITIAL_BACKOFF_MS = 800;
const POLL_MAX_BACKOFF_MS = 4_000;
const POLL_MAX_CONSECUTIVE_ERRORS = 6;
const HTTP_INPUT_COALESCE_MS = 25;
const HTTP_INPUT_IMMEDIATE_THRESHOLD = 2_048;
const RESIZE_DEBOUNCE_MS = 200;

const UNSUPPORTED_DEFAULT_HINT =
  "目标电脑底座正在准备或尚未升级至 v1.9.0 终端服务";

function readTerminalBufferTail(term: Terminal | null, maxChars: number): string {
  if (!term) return "";
  try {
    const buf = term.buffer?.active;
    if (!buf || buf.length <= 0) return "";
    const lines: string[] = [];
    let total = 0;
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (lines.length === 0 && text.length === 0) continue;
      lines.push(text);
      total += text.length + 1;
      if (total >= maxChars) break;
    }
    if (lines.length === 0) return "";
    lines.reverse();
    const joined = lines.join("\n").trimEnd();
    return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
  } catch {
    return "";
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readClipboardForTerminal(): Promise<{
  ok: boolean;
  text: string;
  denied?: boolean;
}> {
  if (typeof window !== "undefined" && typeof window.CatLinkAndroid?.readClipboardText === "function") {
    try {
      const nativeText = window.CatLinkAndroid.readClipboardText();
      if (typeof nativeText === "string") {
        return { ok: true, text: nativeText };
      }
    } catch {
      // Fall through to standard Web Clipboard API
    }
  }

  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
    try {
      const webText = await navigator.clipboard.readText();
      return { ok: true, text: typeof webText === "string" ? webText : "" };
    } catch {
      return { ok: false, text: "", denied: true };
    }
  }

  return { ok: false, text: "", denied: true };
}

export function RemoteTerminalView({
  client,
  device,
  availableDevices,
  resolvedTheme,
  platform,
  onBack,
  onSelectDevice,
  onSwitchToDesktop,
}: RemoteTerminalViewProps) {
  const effectivePlatform: TerminalPlatform = platform ?? detectPlatform();
  const isCompactClient = effectivePlatform === "android";

  const [connectionPhase, setConnectionPhase] = useState<ConnectionPhase>("connecting");
  const [transportMode, setTransportMode] = useState<RemoteTerminalTransportMode | null>(null);
  const [activeShell, setActiveShell] = useState<string | null>(device.os_shell ?? null);
  const [statusDetail, setStatusDetail] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState<number>(() =>
    getDefaultTerminalFontSize(effectivePlatform)
  );
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [toastNotice, setToastNotice] = useState<string | null>(null);
  const [showSnippets, setShowSnippets] = useState(false);
  const [showDevicePicker, setShowDevicePicker] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [viewportHeightPx, setViewportHeightPx] = useState<number | null>(null);

  const sectionRef = useRef<HTMLElement | null>(null);
  const terminalHostRef = useRef<HTMLDivElement | null>(null);
  const devicePickerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const transcriptRef = useRef<string>("");

  const sessionRef = useRef<ActiveTerminalSession | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<number>(0);
  const lastSeqRef = useRef<number>(0);
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const offlineWaitingRef = useRef<boolean>(false);

  const wsPingTimerRef = useRef<number | null>(null);
  const wsPongTimerRef = useRef<number | null>(null);
  const wsHandshakeTimerRef = useRef<number | null>(null);
  const resizeDebounceTimerRef = useRef<number | null>(null);
  const inputFlushTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const inputBufferRef = useRef<string>("");
  const inputChainRef = useRef<Promise<void>>(Promise.resolve());
  const clientRef = useRef<CatLinkGatewayClient | null>(client);
  clientRef.current = client;
  const deviceRef = useRef<RemoteDeviceCard>(device);
  deviceRef.current = device;

  const terminalTheme = useMemo(() => resolveTerminalTheme(resolvedTheme), [resolvedTheme]);
  const snippets = useMemo<TerminalSnippet[]>(
    () =>
      getTerminalSnippetsForDevice({
        platform: device.platform,
        os_shell: activeShell ?? device.os_shell,
      }),
    [device.platform, device.os_shell, activeShell]
  );

  const shellLabel = useMemo(
    () => formatTerminalShellLabel(activeShell ?? device.os_shell, device.platform),
    [activeShell, device.os_shell, device.platform]
  );

  const sortedDevices = useMemo(() => {
    const list = availableDevices.length > 0 ? availableDevices : [device];
    const seen = new Set<string>();
    const deduped: RemoteDeviceCard[] = [];
    for (const item of list) {
      if (!item?.device_id || seen.has(item.device_id)) continue;
      seen.add(item.device_id);
      deduped.push(item);
    }
    if (!seen.has(device.device_id)) {
      deduped.unshift(device);
    }
    return deduped.sort((a, b) => {
      if (a.device_id === device.device_id) return -1;
      if (b.device_id === device.device_id) return 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
  }, [availableDevices, device]);

  const canSwitchDevice = sortedDevices.length > 1;

  const showEphemeralNotice = useCallback((message: string) => {
    setToastNotice(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastNotice(null);
    }, 2_200);
  }, []);

  const clearWsTimers = useCallback(() => {
    if (wsPingTimerRef.current !== null) {
      window.clearInterval(wsPingTimerRef.current);
      wsPingTimerRef.current = null;
    }
    if (wsPongTimerRef.current !== null) {
      window.clearTimeout(wsPongTimerRef.current);
      wsPongTimerRef.current = null;
    }
    if (wsHandshakeTimerRef.current !== null) {
      window.clearTimeout(wsHandshakeTimerRef.current);
      wsHandshakeTimerRef.current = null;
    }
  }, []);

  const focusTerminalIfNeeded = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return;
    if (typeof document !== "undefined" && term.textarea && document.activeElement === term.textarea) {
      return;
    }
    term.focus();
  }, []);

  const detachWebSocket = useCallback(
    (code = 1000, reason = "cleanup") => {
      clearWsTimers();
      const ws = wsRef.current;
      if (!ws) return;
      wsRef.current = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason);
        }
      } catch {
        // Ignore close race errors
      }
    },
    [clearWsTimers]
  );

  const measureCurrentTerminalSize = useCallback((): { cols: number; rows: number } => {
    const fitAddon = fitAddonRef.current;
    const term = terminalRef.current;
    if (fitAddon) {
      try {
        const proposed = fitAddon.proposeDimensions();
        if (proposed && proposed.cols > 0 && proposed.rows > 0) {
          return sanitizeTerminalSize(proposed.cols, proposed.rows);
        }
      } catch {
        // Ignore measure errors while hidden
      }
    }
    if (term && term.cols > 0 && term.rows > 0) {
      return sanitizeTerminalSize(term.cols, term.rows);
    }
    return sanitizeTerminalSize(80, 24);
  }, []);

  const syncRemoteTerminalSize = useCallback(
    (cols: number, rows: number, force = false) => {
      const session = sessionRef.current;
      const activeClient = clientRef.current;
      if (!session || session.closed || !session.transport) return;

      const safe = sanitizeTerminalSize(cols, rows);
      const prev = lastSentSizeRef.current;
      if (!force && prev && prev.cols === safe.cols && prev.rows === safe.rows) {
        return;
      }
      lastSentSizeRef.current = safe;

      if (session.transport === "ws") {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "resize", cols: safe.cols, rows: safe.rows }));
            return;
          } catch {
            // Fall through to HTTP resize if WS send fails
          }
        }
      }

      if (activeClient) {
        void activeClient
          .resizeRemoteTerminal({
            session_id: session.sessionId,
            device_id: session.deviceId,
            cols: safe.cols,
            rows: safe.rows,
          })
          .then((ok) => {
            if (
              !ok &&
              lastSentSizeRef.current?.cols === safe.cols &&
              lastSentSizeRef.current?.rows === safe.rows
            ) {
              lastSentSizeRef.current = null;
            }
          });
      }
    },
    []
  );

  const fitAndSyncTerminal = useCallback(
    (forceSync = false) => {
      const host = terminalHostRef.current;
      const fitAddon = fitAddonRef.current;
      const term = terminalRef.current;
      if (!host || !fitAddon || !term) return;
      if (host.clientWidth < 32 || host.clientHeight < 32) return;
      try {
        fitAddon.fit();
        const safe = sanitizeTerminalSize(term.cols, term.rows);
        syncRemoteTerminalSize(safe.cols, safe.rows, forceSync);
      } catch {
        // Ignore transient layout measure errors
      }
    },
    [syncRemoteTerminalSize]
  );

  const flushHttpInputBuffer = useCallback((expectedRunId: number) => {
    if (inputFlushTimerRef.current !== null) {
      window.clearTimeout(inputFlushTimerRef.current);
      inputFlushTimerRef.current = null;
    }
    const payload = inputBufferRef.current;
    inputBufferRef.current = "";
    if (!payload) return;

    const session = sessionRef.current;
    const activeClient = clientRef.current;
    if (!session || session.closed || !activeClient || expectedRunId !== activeRunIdRef.current) {
      return;
    }

    const { sessionId, deviceId } = session;
    inputChainRef.current = inputChainRef.current
      .then(async () => {
        if (expectedRunId !== activeRunIdRef.current) return;
        const res = await activeClient.sendRemoteTerminalInput({
          session_id: sessionId,
          device_id: deviceId,
          data: payload,
        });
        if (expectedRunId !== activeRunIdRef.current) return;
        if (res.closed) {
          if (sessionRef.current?.sessionId === sessionId) {
            sessionRef.current.closed = true;
          }
          setConnectionPhase("exited");
          setStatusDetail((prev) => prev || formatTerminalExitSummary(null, res.error || null));
        } else if (!res.ok) {
          showEphemeralNotice("终端输入发送波动，请检查网络");
        }
      })
      .catch(() => {
        // Keep input promise chain healthy if a single transport request throws unexpectedly
      });
  }, [showEphemeralNotice]);

  const sendTerminalData = useCallback(
    (data: string) => {
      if (!data) return;
      const session = sessionRef.current;
      if (!session || session.closed || !session.transport) return;

      if (session.transport === "ws") {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "input", data }));
            return;
          } catch {
            // Fall through to HTTP input if socket write fails
          }
        }
      }

      const runId = activeRunIdRef.current;
      inputBufferRef.current += data;
      if (inputBufferRef.current.length >= HTTP_INPUT_IMMEDIATE_THRESHOLD) {
        flushHttpInputBuffer(runId);
        return;
      }
      if (inputFlushTimerRef.current === null) {
        inputFlushTimerRef.current = window.setTimeout(() => {
          flushHttpInputBuffer(runId);
        }, HTTP_INPUT_COALESCE_MS);
      }
    },
    [flushHttpInputBuffer]
  );

  const sendTerminalDataRef = useRef<(data: string) => void>(sendTerminalData);
  sendTerminalDataRef.current = sendTerminalData;

  const handleCopyOutput = useCallback(async () => {
    const selected = terminalRef.current?.getSelection() ?? "";
    const bufferTail = readTerminalBufferTail(terminalRef.current, TERMINAL_COPY_FALLBACK_MAX_CHARS);
    const fallbackTail =
      bufferTail || transcriptRef.current.slice(-TERMINAL_COPY_FALLBACK_MAX_CHARS);
    const textToCopy = selected.trim().length > 0 ? selected : fallbackTail;

    if (!textToCopy.trim()) {
      showEphemeralNotice("暂无可复制的终端输出");
      focusTerminalIfNeeded();
      return;
    }

    const ok = await copyTextToClipboard(textToCopy);
    if (!ok) {
      showEphemeralNotice("复制失败，请检查剪贴板权限");
      focusTerminalIfNeeded();
      return;
    }

    setCopiedFeedback(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedFeedback(false);
    }, 2_000);
    focusTerminalIfNeeded();
  }, [focusTerminalIfNeeded, showEphemeralNotice]);

  const handlePasteClipboard = useCallback(async () => {
    const result = await readClipboardForTerminal();
    if (!result.ok) {
      showEphemeralNotice("无法读取剪贴板，请直接使用系统粘贴");
      focusTerminalIfNeeded();
      return;
    }
    if (!result.text) {
      showEphemeralNotice("剪贴板为空");
      focusTerminalIfNeeded();
      return;
    }
    const term = terminalRef.current;
    if (term && typeof term.paste === "function") {
      term.paste(result.text);
    } else {
      const normalized = result.text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
      sendTerminalDataRef.current(normalized);
    }
    focusTerminalIfNeeded();
  }, [focusTerminalIfNeeded, showEphemeralNotice]);

  const handleClearScreen = useCallback(() => {
    terminalRef.current?.clear();
    sendTerminalDataRef.current("\x0c");
    focusTerminalIfNeeded();
  }, [focusTerminalIfNeeded]);

  const handleQuickKey = useCallback(
    (item: TerminalQuickKey) => {
      sendTerminalDataRef.current(item.data);
      focusTerminalIfNeeded();
    },
    [focusTerminalIfNeeded]
  );

  const handleRunSnippet = useCallback(
    (snippet: TerminalSnippet) => {
      sendTerminalDataRef.current(`${snippet.command}\r`);
      setShowSnippets(false);
      focusTerminalIfNeeded();
    },
    [focusTerminalIfNeeded]
  );

  const handleAdjustFontSize = useCallback(
    (delta: number) => {
      setFontSize((prev) => clampTerminalFontSize(prev + delta, effectivePlatform));
      focusTerminalIfNeeded();
    },
    [effectivePlatform, focusTerminalIfNeeded]
  );

  const handleReconnect = useCallback(() => {
    setShowDevicePicker(false);
    setReconnectNonce((n) => n + 1);
  }, []);

  const preserveFocusOnPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType !== "touch") {
      e.preventDefault();
    }
  }, []);

  // Close device switcher dropdown on outside pointer click (mouse & touch)
  useEffect(() => {
    if (!showDevicePicker) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (devicePickerRef.current && !devicePickerRef.current.contains(ev.target as Node)) {
        setShowDevicePicker(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [showDevicePicker]);

  const showDevicePickerRef = useRef(showDevicePicker);
  showDevicePickerRef.current = showDevicePicker;
  const showSnippetsRef = useRef(showSnippets);
  showSnippetsRef.current = showSnippets;
  const hasTerminalOverlayOpen = showDevicePicker || showSnippets;

  useEffect(() => {
    if (!hasTerminalOverlayOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || hasCatLinkBackHandlerAbove(25)) {
        return;
      }
      if (showDevicePickerRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        setShowDevicePicker(false);
        return;
      }
      if (showSnippetsRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        setShowSnippets(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unregisterBack = registerCatLinkBackHandler(() => {
      if (showDevicePickerRef.current) {
        setShowDevicePicker(false);
        return true;
      }
      if (showSnippetsRef.current) {
        setShowSnippets(false);
        return true;
      }
      return false;
    }, 25);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, [hasTerminalOverlayOpen]);

  // Initialize xterm.js terminal instance + FitAddon + ResizeObserver + visualViewport listener
  useEffect(() => {
    const hostEl = terminalHostRef.current;
    if (!hostEl) return;

    const isWinTarget =
      (deviceRef.current.platform || "").trim().toLowerCase().startsWith("win") ||
      /powershell|pwsh|cmd/i.test(deviceRef.current.os_shell || "");

    const term = new Terminal({
      allowTransparency: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "outline",
      fontFamily:
        '"Cascadia Mono", "JetBrains Mono", "Fira Code", Consolas, "Courier New", ui-monospace, monospace',
      fontSize: clampTerminalFontSize(fontSize, effectivePlatform),
      lineHeight: 1.24,
      scrollback: 3_000,
      smoothScrollDuration: 80,
      tabStopWidth: 4,
      theme: resolveTerminalTheme(resolvedTheme),
      ...(isWinTarget ? { windowsPty: { backend: "conpty" as const } } : {}),
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(hostEl);

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    const dataDisposable = term.onData((data) => {
      sendTerminalDataRef.current(data);
    });

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== "keydown") return true;
      const lowerKey = ev.key.toLowerCase();
      const isCtrlOrMeta = ev.ctrlKey || ev.metaKey;
      if (isCtrlOrMeta && ev.shiftKey && lowerKey === "c") {
        ev.preventDefault();
        const selected = term.getSelection();
        if (selected) {
          void copyTextToClipboard(selected);
        }
        return false;
      }
      if (isCtrlOrMeta && ev.shiftKey && lowerKey === "v") {
        ev.preventDefault();
        void handlePasteClipboard();
        return false;
      }
      if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && lowerKey === "c") {
        const selected = term.getSelection();
        if (selected) {
          ev.preventDefault();
          void copyTextToClipboard(selected);
          term.clearSelection();
          return false;
        }
      }
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey && lowerKey === "c") {
        const selected = term.getSelection();
        if (selected) {
          ev.preventDefault();
          void copyTextToClipboard(selected);
          term.clearSelection();
          return false;
        }
      }
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey && lowerKey === "v") {
        ev.preventDefault();
        void handlePasteClipboard();
        return false;
      }
      return true;
    });

    const rafId = window.requestAnimationFrame(() => {
      fitAndSyncTerminal(false);
    });

    const scheduleResizeFit = () => {
      if (resizeDebounceTimerRef.current !== null) {
        window.clearTimeout(resizeDebounceTimerRef.current);
      }
      resizeDebounceTimerRef.current = window.setTimeout(() => {
        resizeDebounceTimerRef.current = null;
        fitAndSyncTerminal(false);
      }, RESIZE_DEBOUNCE_MS);
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            scheduleResizeFit();
          })
        : null;
    resizeObserver?.observe(hostEl);

    const visualViewport = typeof window !== "undefined" ? window.visualViewport : null;
    const handleVisualViewportResize = () => {
      if (visualViewport) {
        const delta = window.innerHeight - visualViewport.height;
        if (delta > 80 && visualViewport.height >= 220) {
          const topOffset = Math.max(0, sectionRef.current?.getBoundingClientRect().top ?? 0);
          const available = Math.floor(visualViewport.height + visualViewport.offsetTop - topOffset);
          const parentHeight = sectionRef.current?.parentElement?.clientHeight ?? window.innerHeight;
          if (available >= 200 && available < parentHeight - 8) {
            setViewportHeightPx(available);
          } else {
            setViewportHeightPx(null);
          }
        } else {
          setViewportHeightPx(null);
        }
      }
      scheduleResizeFit();
    };

    visualViewport?.addEventListener("resize", handleVisualViewportResize);
    window.addEventListener("resize", scheduleResizeFit);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (resizeDebounceTimerRef.current !== null) {
        window.clearTimeout(resizeDebounceTimerRef.current);
        resizeDebounceTimerRef.current = null;
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      resizeObserver?.disconnect();
      visualViewport?.removeEventListener("resize", handleVisualViewportResize);
      window.removeEventListener("resize", scheduleResizeFit);
      dataDisposable.dispose();
      fitAddon.dispose();
      term.dispose();
      if (terminalRef.current === term) {
        terminalRef.current = null;
      }
      if (fitAddonRef.current === fitAddon) {
        fitAddonRef.current = null;
      }
    };
    // Terminal is mounted once per component lifecycle; theme and fontSize update imperatively below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply live theme changes without resetting the remote PTY session
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.theme = terminalTheme;
  }, [terminalTheme]);

  // Apply live font size changes and refit PTY dimensions
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    const rafId = window.requestAnimationFrame(() => {
      fitAndSyncTerminal(false);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [fontSize, fitAndSyncTerminal]);

  // Hydrate display-only shell label without tearing down an active PTY session
  useEffect(() => {
    if (device.os_shell && !activeShell) {
      setActiveShell(device.os_shell);
    }
  }, [device.os_shell, activeShell]);

  // Auto-recover if the terminal originally failed because the host was offline and it later comes online
  useEffect(() => {
    if (device.online && offlineWaitingRef.current) {
      offlineWaitingRef.current = false;
      setReconnectNonce((n) => n + 1);
    }
  }, [device.online]);

  // Manage remote terminal session lifecycle (open -> WS with 2.5s auto-fallback -> HTTP poll -> deterministic cleanup)
  useEffect(() => {
    const runId = ++activeRunIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    let disposed = false;
    const currentDevice = deviceRef.current;
    const targetDeviceId = device.device_id;

    const cleanupCurrentSession = () => {
      disposed = true;
      controller.abort();
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (inputFlushTimerRef.current !== null) {
        window.clearTimeout(inputFlushTimerRef.current);
        inputFlushTimerRef.current = null;
      }
      inputBufferRef.current = "";
      inputChainRef.current = Promise.resolve();
      detachWebSocket(1000, "session_cleanup");

      const prevSession = sessionRef.current;
      sessionRef.current = null;
      lastSentSizeRef.current = null;
      if (prevSession && !prevSession.closed && clientRef.current) {
        prevSession.closed = true;
        void clientRef.current.closeRemoteTerminal({
          session_id: prevSession.sessionId,
          device_id: prevSession.deviceId,
        });
      }
    };

    // Reset visible state & local scroll buffer for the new target device / reconnect attempt
    transcriptRef.current = "";
    lastSeqRef.current = 0;
    lastSentSizeRef.current = null;
    offlineWaitingRef.current = false;
    setTransportMode(null);
    setActiveShell(currentDevice.os_shell ?? null);
    setStatusDetail(null);
    terminalRef.current?.reset();

    const activeClient = client;
    if (!activeClient || !activeClient.hasCredentials()) {
      setConnectionPhase("error");
      setStatusDetail("尚未连接到网关服务，请检查网络或配对配置后重试");
      return cleanupCurrentSession;
    }

    if (!currentDevice.online) {
      offlineWaitingRef.current = true;
      setConnectionPhase("error");
      setStatusDetail("目标电脑当前处于离线状态，待设备上线后将自动重连");
      return cleanupCurrentSession;
    }

    if (currentDevice.terminal_supported === false) {
      setConnectionPhase("unsupported");
      setStatusDetail(UNSUPPORTED_DEFAULT_HINT);
      return cleanupCurrentSession;
    }

    setConnectionPhase("connecting");

    const writeOutputChunk = (chunk: string) => {
      if (!chunk) return;
      terminalRef.current?.write(chunk);
      transcriptRef.current = appendBoundedTerminalTranscript(transcriptRef.current, chunk);
    };

    const startHttpPollMode = (session: ActiveTerminalSession, initialAfterSeq: number) => {
      if (
        disposed ||
        runId !== activeRunIdRef.current ||
        controller.signal.aborted ||
        session.closed ||
        session.transport === "poll"
      ) {
        return;
      }
      detachWebSocket(1000, "fallback_poll");
      session.transport = "poll";
      setTransportMode("poll");
      setConnectionPhase("connected");
      setStatusDetail(null);

      window.requestAnimationFrame(() => {
        if (!disposed && runId === activeRunIdRef.current) {
          fitAndSyncTerminal(true);
          focusTerminalIfNeeded();
        }
      });

      void (async () => {
        let afterSeq = Math.max(initialAfterSeq, lastSeqRef.current);
        let consecutiveErrors = 0;
        let backoffMs = POLL_INITIAL_BACKOFF_MS;

        while (
          !disposed &&
          runId === activeRunIdRef.current &&
          !controller.signal.aborted &&
          !session.closed
        ) {
          const pollRes = await activeClient.pollRemoteTerminalOutput({
            session_id: session.sessionId,
            device_id: session.deviceId,
            after_seq: afterSeq,
            wait_ms: POLL_WAIT_MS,
            signal: controller.signal,
          });

          if (disposed || runId !== activeRunIdRef.current || controller.signal.aborted) {
            break;
          }

          if (pollRes.ok) {
            consecutiveErrors = 0;
            backoffMs = POLL_INITIAL_BACKOFF_MS;

            const merged = mergeOrderedTerminalChunks(
              pollRes.chunks,
              afterSeq,
              pollRes.next_seq
            );
            if (merged.text) {
              writeOutputChunk(merged.text);
            }

            afterSeq = merged.nextSeq;
            lastSeqRef.current = Math.max(lastSeqRef.current, afterSeq);

            if (pollRes.closed) {
              session.closed = true;
              setConnectionPhase("exited");
              setStatusDetail(formatTerminalExitSummary(pollRes.exit_code, pollRes.reason));
              break;
            }
            continue;
          }

          if (!pollRes.supported) {
            session.closed = true;
            setConnectionPhase("unsupported");
            setStatusDetail(pollRes.error || UNSUPPORTED_DEFAULT_HINT);
            break;
          }

          if (pollRes.closed) {
            session.closed = true;
            setConnectionPhase("exited");
            setStatusDetail(
              formatTerminalExitSummary(pollRes.exit_code, pollRes.reason || pollRes.error || null)
            );
            break;
          }

          consecutiveErrors += 1;
          if (consecutiveErrors >= POLL_MAX_CONSECUTIVE_ERRORS) {
            setConnectionPhase("error");
            setStatusDetail(pollRes.error || "远程终端轮询连接多次中断，请点击重试连接");
            break;
          }

          const shouldContinue = await sleepAbortable(backoffMs, controller.signal);
          if (!shouldContinue) break;
          backoffMs = Math.min(POLL_MAX_BACKOFF_MS, Math.round(backoffMs * 1.6));
        }
      })();
    };

    const startWebSocketWithFallback = (session: ActiveTerminalSession, wsUrl: string) => {
      if (disposed || runId !== activeRunIdRef.current || controller.signal.aborted) return;

      let handshakeSettled = false;
      let openedOnce = false;

      const fallbackToPoll = () => {
        if (disposed || runId !== activeRunIdRef.current || session.closed) return;
        detachWebSocket(1000, "ws_fallback_poll");
        startHttpPollMode(session, lastSeqRef.current);
      };

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        fallbackToPoll();
        return;
      }

      wsRef.current = ws;
      wsHandshakeTimerRef.current = window.setTimeout(() => {
        wsHandshakeTimerRef.current = null;
        if (!handshakeSettled) {
          handshakeSettled = true;
          fallbackToPoll();
        }
      }, WS_HANDSHAKE_TIMEOUT_MS);

      ws.onopen = () => {
        if (disposed || runId !== activeRunIdRef.current || wsRef.current !== ws || handshakeSettled) {
          try {
            ws.close(1000, "stale");
          } catch {
            // ignore
          }
          return;
        }
        handshakeSettled = true;
        openedOnce = true;
        clearWsTimers();

        session.transport = "ws";
        setTransportMode("ws");
        setConnectionPhase("connected");
        setStatusDetail(null);

        wsPingTimerRef.current = window.setInterval(() => {
          if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.send(JSON.stringify({ type: "ping" }));
            if (wsPongTimerRef.current === null) {
              wsPongTimerRef.current = window.setTimeout(() => {
                wsPongTimerRef.current = null;
                if (
                  !disposed &&
                  runId === activeRunIdRef.current &&
                  wsRef.current === ws &&
                  !session.closed
                ) {
                  fallbackToPoll();
                }
              }, WS_PONG_TIMEOUT_MS);
            }
          } catch {
            // Socket close handler will handle recovery
          }
        }, WS_PING_INTERVAL_MS);

        window.requestAnimationFrame(() => {
          if (!disposed && runId === activeRunIdRef.current) {
            fitAndSyncTerminal(true);
            focusTerminalIfNeeded();
          }
        });
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (disposed || runId !== activeRunIdRef.current || wsRef.current !== ws) return;
        if (wsPongTimerRef.current !== null) {
          window.clearTimeout(wsPongTimerRef.current);
          wsPongTimerRef.current = null;
        }
        if (typeof ev.data !== "string") return;

        const frame = parseTerminalWsFrame(ev.data);
        switch (frame.type) {
          case "output": {
            const merged = mergeOrderedTerminalChunks(
              [{ seq: frame.seq, data: frame.data }],
              lastSeqRef.current
            );
            lastSeqRef.current = merged.nextSeq;
            if (merged.text) {
              writeOutputChunk(merged.text);
            }
            break;
          }
          case "ready":
            if (frame.os_shell) {
              setActiveShell(frame.os_shell);
            }
            break;
          case "exit":
            session.closed = true;
            detachWebSocket(1000, "remote_exit");
            setConnectionPhase("exited");
            setStatusDetail(formatTerminalExitSummary(frame.code, frame.reason));
            break;
          case "error": {
            const fatal = isFatalTerminalWsErrorCode(frame.code);
            if (fatal) {
              session.closed = true;
              detachWebSocket(1000, "remote_fatal_error");
              const normCode = (frame.code || "").trim().toUpperCase();
              if (
                normCode === "SESSION_NOT_FOUND" ||
                normCode === "SESSION_CLOSED" ||
                normCode === "SESSION_EXPIRED"
              ) {
                setConnectionPhase("exited");
                setStatusDetail(formatTerminalExitSummary(null, frame.message));
              } else if (normCode === "TERMINAL_DISABLED") {
                setConnectionPhase("unsupported");
                setStatusDetail(frame.message || UNSUPPORTED_DEFAULT_HINT);
              } else {
                setConnectionPhase("error");
                setStatusDetail(frame.message);
              }
            } else {
              writeOutputChunk(`\r\n[终端提示] ${frame.message}\r\n`);
              setStatusDetail(frame.message);
            }
            break;
          }
          case "pong":
          case "unknown":
            break;
        }
      };

      ws.onerror = () => {
        if (disposed || runId !== activeRunIdRef.current || wsRef.current !== ws) return;
        if (!handshakeSettled) {
          handshakeSettled = true;
          fallbackToPoll();
        }
      };

      ws.onclose = () => {
        if (disposed || runId !== activeRunIdRef.current || wsRef.current !== ws) return;
        clearWsTimers();
        wsRef.current = null;
        if (session.closed) return;

        if (!handshakeSettled) {
          handshakeSettled = true;
          fallbackToPoll();
          return;
        }

        // Seamless mid-session fallback when WS drops (e.g. Wi-Fi to 5G switch)
        if (openedOnce) {
          startHttpPollMode(session, lastSeqRef.current);
        }
      };
    };

    void (async () => {
      const initialSize = measureCurrentTerminalSize();
      const openRes = await activeClient.openRemoteTerminal(
        {
          device_id: targetDeviceId,
          cols: initialSize.cols,
          rows: initialSize.rows,
        },
        { signal: controller.signal }
      );

      if (disposed || runId !== activeRunIdRef.current || controller.signal.aborted) {
        if (openRes.ok && openRes.session_id) {
          void activeClient.closeRemoteTerminal({
            session_id: openRes.session_id,
            device_id: openRes.device_id || targetDeviceId,
          });
        }
        return;
      }

      if (!openRes.ok) {
        if (openRes.supported === false) {
          setConnectionPhase("unsupported");
          setStatusDetail(openRes.error || UNSUPPORTED_DEFAULT_HINT);
        } else {
          setConnectionPhase("error");
          setStatusDetail(openRes.error || "无法建立远程终端会话，请稍后重试");
        }
        return;
      }

      const session: ActiveTerminalSession = {
        sessionId: openRes.session_id,
        deviceId: openRes.device_id || targetDeviceId,
        transport: null,
        closed: false,
      };
      sessionRef.current = session;
      lastSentSizeRef.current = sanitizeTerminalSize(openRes.cols, openRes.rows);

      if (openRes.os_shell) {
        setActiveShell(openRes.os_shell);
      }

      // Android native LocalHttpProxyBridge proxies HTTP/5G JSON RPC without WS Upgrade;
      // enter encrypted long-poll directly to avoid a guaranteed 401 WS probe on every open.
      const wsUrl =
        effectivePlatform !== "android" && openRes.transport === "ws"
          ? activeClient.buildRemoteTerminalWsUrl(openRes.session_id, openRes.ws_path)
          : null;

      if (wsUrl) {
        startWebSocketWithFallback(session, wsUrl);
      } else {
        startHttpPollMode(session, 0);
      }
    })();

    return cleanupCurrentSession;
  }, [
    client,
    device.device_id,
    effectivePlatform,
    reconnectNonce,
    clearWsTimers,
    detachWebSocket,
    fitAndSyncTerminal,
    focusTerminalIfNeeded,
    measureCurrentTerminalSize,
  ]);

  const statusIndicatorColor =
    connectionPhase === "connected"
      ? "var(--ok)"
      : connectionPhase === "connecting"
        ? "var(--warn)"
        : connectionPhase === "exited"
          ? "var(--text-muted)"
          : "var(--danger)";

  const transportBadgeText =
    transportMode === "ws"
      ? "WS 直连"
      : transportMode === "poll"
        ? isCompactClient
          ? "加密轮询"
          : "隧道轮询"
        : connectionPhase === "connecting"
          ? "连接中…"
          : null;

  const quickKeyById = useMemo(() => {
    const map = new Map<string, TerminalQuickKey>();
    for (const item of TERMINAL_QUICK_KEYS) {
      map.set(item.id, item);
    }
    return map;
  }, []);

  const leadingQuickKeys = useMemo(
    () =>
      ["ctrl-c", "tab", "esc", "arrow-up", "arrow-down", "arrow-left", "arrow-right"]
        .map((id) => quickKeyById.get(id))
        .filter((item): item is TerminalQuickKey => Boolean(item)),
    [quickKeyById]
  );

  const trailingQuickKeys = useMemo(
    () =>
      ["ctrl-d", "home", "end"]
        .map((id) => quickKeyById.get(id))
        .filter((item): item is TerminalQuickKey => Boolean(item)),
    [quickKeyById]
  );

  const isInteractive = connectionPhase === "connected";

  return (
    <section
      ref={sectionRef}
      className="flex flex-col flex-1 w-full max-w-full min-w-0 min-h-0 overflow-hidden relative pt-[var(--safe-top)] md:pt-0"
      style={{
        height: viewportHeightPx ? `${viewportHeightPx}px` : "100%",
        paddingBottom: viewportHeightPx ? "4px" : "var(--safe-bottom)",
      }}
    >
      {/* Top Frosted Header Pill (Theme D, 360px zero-overflow) */}
      <header className="shrink-0 w-full max-w-full min-w-0 px-2.5 sm:px-4 pt-2 pb-1.5 z-20">
        <div className="glass-header-pill rounded-[20px] px-2.5 sm:px-3.5 py-2 flex items-center justify-between gap-2 min-w-0 w-full max-w-full">
          {/* Left: Back + Device Switcher + Compact Badges */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <button
              type="button"
              onClick={onBack}
              className="glass-chrome spring-btn w-8 h-8 rounded-full flex items-center justify-center cursor-pointer shrink-0"
              title="返回"
              aria-label="返回"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>

            <div className="min-w-0 flex-1 relative" ref={devicePickerRef}>
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    connectionPhase === "connecting" ? "animate-pulse" : ""
                  }`}
                  style={{ background: statusIndicatorColor }}
                  aria-hidden="true"
                />

                {canSwitchDevice ? (
                  <button
                    type="button"
                    onClick={() => setShowDevicePicker((open) => !open)}
                    className="inline-flex items-center gap-1 min-w-0 max-w-full text-left cursor-pointer rounded-lg px-1 -mx-1 py-0.5 hover:opacity-85 transition-opacity"
                    title="切换目标电脑"
                  >
                    <span
                      className="text-[13.5px] sm:text-[14.5px] font-bold truncate"
                      title={device.name}
                    >
                      {device.display_name || device.name}
                    </span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 shrink-0 transition-transform ${
                        showDevicePicker ? "rotate-180" : ""
                      }`}
                      style={{ color: "var(--text-secondary)" }}
                    />
                  </button>
                ) : (
                  <h2
                    className="text-[13.5px] sm:text-[14.5px] font-bold truncate min-w-0"
                    title={device.name}
                  >
                    {device.display_name || device.name}
                  </h2>
                )}
              </div>

              {/* Compact Status Badges */}
              <div className="flex items-center gap-1 mt-0.5 overflow-x-auto catlink-scroll-x-custom min-w-0 max-w-full">
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 whitespace-nowrap"
                  style={{
                    background: "rgba(18, 184, 134, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  <Zap className="w-2.5 h-2.5 shrink-0" />
                  零显存
                </span>

                {transportBadgeText ? (
                  <span
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 whitespace-nowrap"
                    style={{
                      background:
                        transportMode === "ws"
                          ? "var(--accent-soft)"
                          : "rgba(229, 153, 24, 0.16)",
                      color:
                        transportMode === "ws" ? "var(--accent-strong)" : "var(--warn)",
                    }}
                  >
                    <Wifi className="w-2.5 h-2.5 shrink-0" />
                    {transportBadgeText}
                  </span>
                ) : null}

                {shellLabel ? (
                  <span
                    className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 whitespace-nowrap"
                    style={{
                      background: "rgba(var(--surface-muted-rgb), 0.72)",
                      color: "var(--text-secondary)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    {shellLabel}
                  </span>
                ) : null}
              </div>

              {/* Device Switcher Dropdown */}
              {showDevicePicker && canSwitchDevice ? (
                <div
                  className="glass-panel anim-pop absolute left-0 top-full mt-2 w-[252px] max-w-[min(252px,calc(100vw-76px))] rounded-[18px] p-1.5 z-40 space-y-1"
                  role="listbox"
                  aria-label="切换远程终端设备"
                >
                  {sortedDevices.map((item) => {
                    const isCurrent = item.device_id === device.device_id;
                    const terminalReady = canDeviceOpenTerminal(item);
                    return (
                      <button
                        key={item.device_id}
                        type="button"
                        onClick={() => {
                          setShowDevicePicker(false);
                          if (!isCurrent) {
                            onSelectDevice(item.device_id);
                          }
                        }}
                        className="spring-btn w-full rounded-[13px] px-2.5 py-2 flex items-center justify-between gap-2 text-left cursor-pointer"
                        style={{
                          background: isCurrent ? "var(--accent-soft)" : "transparent",
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{
                                background: item.online ? "var(--ok)" : "var(--text-muted)",
                              }}
                            />
                            <span className="text-[12.5px] font-semibold truncate" title={item.name}>
                              {item.display_name || item.name}
                            </span>
                          </div>
                          <div
                            className="text-[10.5px] truncate mt-0.5 pl-3"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {!item.online
                              ? "离线"
                              : terminalReady
                                ? formatTerminalShellLabel(item.os_shell, item.platform) ||
                                  "零显存终端就绪"
                                : "终端服务未启用"}
                          </div>
                        </div>
                        {isCurrent ? (
                          <Check
                            className="w-3.5 h-3.5 shrink-0"
                            style={{ color: "var(--accent-strong)" }}
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>

          {/* Right: Compact Controls (Font Size, Copy, Reconnect, optional Desktop switch) */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              tabIndex={-1}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAdjustFontSize(-1)}
              disabled={fontSize <= TERMINAL_MIN_FONT_SIZE}
              className="glass-chrome spring-btn h-7 px-1.5 sm:px-2 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              title={`缩小字号（当前 ${fontSize}px）`}
              aria-label="缩小终端字号"
            >
              A-
            </button>
            <button
              type="button"
              tabIndex={-1}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAdjustFontSize(1)}
              disabled={fontSize >= TERMINAL_MAX_FONT_SIZE}
              className="glass-chrome spring-btn h-7 px-1.5 sm:px-2 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              title={`放大字号（当前 ${fontSize}px）`}
              aria-label="放大终端字号"
            >
              A+
            </button>

            <button
              type="button"
              tabIndex={-1}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleCopyOutput()}
              className="glass-chrome spring-btn h-7 px-2 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
              style={{
                color: copiedFeedback ? "var(--ok)" : "var(--text-primary)",
              }}
              title="优先复制当前选中文本，无选中时复制最近 4000 字纯净输出"
              aria-label="复制终端输出"
            >
              {copiedFeedback ? (
                <Check className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Copy className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline whitespace-nowrap">
                {copiedFeedback ? "已复制" : "复制"}
              </span>
            </button>

            <button
              type="button"
              tabIndex={-1}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleReconnect}
              className="glass-chrome spring-btn h-7 w-7 sm:w-auto sm:px-2.5 rounded-full text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer shrink-0"
              title="重新连接远程终端"
              aria-label="重连终端"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 shrink-0 ${
                  connectionPhase === "connecting" ? "animate-spin" : ""
                }`}
              />
              <span className="hidden sm:inline whitespace-nowrap">重连</span>
            </button>

            {onSwitchToDesktop ? (
              <button
                type="button"
                onClick={() => onSwitchToDesktop(device)}
                className="hidden md:inline-flex glass-chrome spring-btn h-7 px-2.5 rounded-full text-[11px] font-medium items-center gap-1 cursor-pointer shrink-0"
                title="切换到图形远控桌面"
              >
                <Monitor className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">图形远控</span>
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {/* Main xterm.js Canvas Container */}
      <div className="flex-1 min-h-0 min-w-0 w-full max-w-full px-2.5 sm:px-4 py-1 flex flex-col relative">
        <div
          className="relative flex-1 min-h-0 min-w-0 w-full max-w-full rounded-[20px] overflow-hidden flex flex-col"
          style={{
            background: terminalTheme.background,
            border: "1px solid var(--border-color)",
            boxShadow: "var(--shadow-glass)",
          }}
        >
          {/* xterm Host Wrapper (padding lives strictly outside terminalHostRef so FitAddon measures exact inner box) */}
          <div
            onClick={() => focusTerminalIfNeeded()}
            className="flex-1 min-h-0 min-w-0 w-full max-w-full p-2 sm:p-2.5 flex flex-col overflow-hidden"
            style={{ background: terminalTheme.background }}
          >
            <div
              ref={terminalHostRef}
              className="flex-1 min-h-0 min-w-0 w-full h-full overflow-hidden"
            />
          </div>

          {/* Ephemeral Feedback Toast (Empty Clipboard / Copy Notice) */}
          {toastNotice ? (
            <div
              role="status"
              className="glass-header-pill anim-pop pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-full text-[11.5px] font-medium max-w-[calc(100%-24px)] truncate z-30"
            >
              {toastNotice}
            </div>
          ) : null}

          {/* Connecting Overlay */}
          {connectionPhase === "connecting" ? (
            <div
              className="absolute inset-0 z-20 flex flex-col items-center justify-center p-4 backdrop-blur-sm"
              style={{ background: "rgba(var(--surface-rgb), 0.56)" }}
            >
              <div className="glass-panel rounded-[22px] px-5 py-4 flex flex-col items-center gap-2.5 max-w-[300px] w-full text-center">
                <Loader2
                  className="w-6 h-6 animate-spin"
                  style={{ color: "var(--accent-strong)" }}
                />
                <div className="text-[13.5px] font-semibold">正在建立零显存远程终端…</div>
                <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  优先尝试低延迟直连，若处于移动网络将自动无感切至安全隧道轮询
                </p>
              </div>
            </div>
          ) : null}

          {/* Unsupported / Error Card Overlay */}
          {connectionPhase === "unsupported" || connectionPhase === "error" ? (
            <div
              className="absolute inset-0 z-20 flex items-center justify-center p-4 backdrop-blur-md"
              style={{ background: "rgba(var(--surface-rgb), 0.62)" }}
            >
              <div className="glass-panel anim-pop rounded-[24px] p-5 max-w-[360px] w-full space-y-3.5 text-center">
                <div
                  className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
                  style={{
                    background:
                      connectionPhase === "unsupported"
                        ? "rgba(229, 153, 24, 0.16)"
                        : "rgba(229, 72, 77, 0.16)",
                    color:
                      connectionPhase === "unsupported" ? "var(--warn)" : "var(--danger)",
                  }}
                >
                  <AlertTriangle className="w-5 h-5" />
                </div>

                <div className="space-y-1.5">
                  <h3 className="text-[15px] font-bold">
                    {connectionPhase === "unsupported"
                      ? "远程终端服务尚未就绪"
                      : "远程终端连接异常"}
                  </h3>
                  <p
                    className="text-[12.5px] leading-relaxed break-words"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {statusDetail ||
                      (connectionPhase === "unsupported"
                        ? UNSUPPORTED_DEFAULT_HINT
                        : "未能建立远程终端会话，请检查网络连接后重试")}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleReconnect}
                    className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    style={{
                      background: "var(--accent)",
                      color: "var(--accent-text)",
                    }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    重试连接
                  </button>

                  {onSwitchToDesktop ? (
                    <button
                      type="button"
                      onClick={() => onSwitchToDesktop(device)}
                      className="glass-chrome spring-btn px-4 py-2 rounded-full text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Monitor className="w-3.5 h-3.5" />
                      切回图形远控
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* Non-blocking Exited Banner (preserves terminal scrollback for review & copy) */}
          {connectionPhase === "exited" ? (
            <div className="absolute left-2.5 right-2.5 bottom-2.5 z-20">
              <div className="glass-header-pill anim-pop rounded-[16px] px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
                <div className="min-w-0 flex-1 text-[12px] font-medium break-words">
                  {statusDetail || formatTerminalExitSummary(null, null)}
                </div>
                <button
                  type="button"
                  onClick={handleReconnect}
                  className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                  style={{
                    background: "var(--accent)",
                    color: "var(--accent-text)",
                  }}
                >
                  <RefreshCw className="w-3 h-3" />
                  一键重连
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Bottom Quick-Action & Horizontal Shortcut Key Bar */}
      <footer className="shrink-0 w-full max-w-full min-w-0 px-2.5 sm:px-4 pt-1 pb-2 space-y-1.5 z-20">
        {/* Expandable Read-Only / Diagnostics Snippets Strip */}
        {showSnippets ? (
          <div className="glass-panel anim-pop rounded-[16px] px-2 py-1.5 flex items-center gap-1.5 overflow-x-auto catlink-scroll-x-custom min-w-0 w-full max-w-full">
            <span
              className="text-[10.5px] font-semibold px-1.5 shrink-0 whitespace-nowrap"
              style={{ color: "var(--text-secondary)" }}
            >
              常用指令
            </span>
            {snippets.map((snippet) => (
              <button
                key={snippet.id}
                type="button"
                tabIndex={-1}
                disabled={!isInteractive}
                onPointerDown={preserveFocusOnPointerDown}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleRunSnippet(snippet)}
                className="glass-chrome spring-btn h-7 px-2.5 rounded-full text-[11.5px] font-mono font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
                title={`${snippet.description} (${snippet.command})`}
              >
                <span>{snippet.label}</span>
              </button>
            ))}
          </div>
        ) : null}

        {/* Horizontal Swipeable Quick Key Bar (tabIndex=-1 + pointerDown/mouseDown guards preserve xterm focus) */}
        <div
          className="glass-header-pill rounded-[18px] px-2 py-1.5 flex items-center gap-1.5 overflow-x-auto catlink-scroll-x-custom min-w-0 w-full max-w-full"
          role="toolbar"
          aria-label="终端快捷按键栏"
        >
          {leadingQuickKeys.map((item) => (
            <button
              key={item.id}
              type="button"
              tabIndex={-1}
              disabled={!isInteractive}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleQuickKey(item)}
              className="glass-chrome spring-btn h-7 min-w-[30px] px-2 rounded-full text-[11.5px] font-semibold cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
              title={item.title}
            >
              {item.label}
            </button>
          ))}

          <button
            type="button"
            tabIndex={-1}
            disabled={!isInteractive}
            onPointerDown={preserveFocusOnPointerDown}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handlePasteClipboard()}
            className="glass-chrome spring-btn h-7 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
            title="从剪贴板粘贴并发送到终端"
          >
            <ClipboardPaste className="w-3 h-3 shrink-0" />
            <span>粘贴</span>
          </button>

          <button
            type="button"
            tabIndex={-1}
            disabled={!isInteractive}
            onPointerDown={preserveFocusOnPointerDown}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleClearScreen}
            className="glass-chrome spring-btn h-7 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
            title="清屏并重绘提示符 (Ctrl+L)"
          >
            <Eraser className="w-3 h-3 shrink-0" />
            <span>清屏</span>
          </button>

          {trailingQuickKeys.map((item) => (
            <button
              key={item.id}
              type="button"
              tabIndex={-1}
              disabled={!isInteractive}
              onPointerDown={preserveFocusOnPointerDown}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleQuickKey(item)}
              className="glass-chrome spring-btn h-7 min-w-[30px] px-2 rounded-full text-[11.5px] font-semibold cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
              title={item.title}
            >
              {item.label}
            </button>
          ))}

          <button
            type="button"
            tabIndex={-1}
            onPointerDown={preserveFocusOnPointerDown}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowSnippets((prev) => !prev)}
            className="spring-btn h-7 px-2.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap"
            style={{
              background: showSnippets ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.52)",
              color: showSnippets ? "var(--accent-strong)" : "var(--text-primary)",
              border: showSnippets
                ? "1px solid var(--accent)"
                : "1px solid var(--border-color)",
            }}
            title="展开或收起常用排查指令"
            aria-expanded={showSnippets}
          >
            <TerminalIcon className="w-3 h-3 shrink-0" />
            <span>{isCompactClient ? "指令" : "常用指令"}</span>
          </button>
        </div>
      </footer>
    </section>
  );
}

export default RemoteTerminalView;
