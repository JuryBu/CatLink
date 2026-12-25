import type { ITheme } from "@xterm/xterm";
import type { RemoteDeviceCard } from "../api/remoteTypes";

export type TerminalThemeMode = "light" | "warm-dark" | "midnight-blue";
export type TerminalPlatform = "tauri" | "android" | "web";

export const TERMINAL_MIN_COLS = 24;
export const TERMINAL_MAX_COLS = 360;
export const TERMINAL_DEFAULT_COLS = 80;

export const TERMINAL_MIN_ROWS = 8;
export const TERMINAL_MAX_ROWS = 140;
export const TERMINAL_DEFAULT_ROWS = 24;

export const TERMINAL_MIN_FONT_SIZE = 10;
export const TERMINAL_MAX_FONT_SIZE = 22;
export const TERMINAL_DEFAULT_FONT_SIZE_DESKTOP = 13.5;
export const TERMINAL_DEFAULT_FONT_SIZE_MOBILE = 12.5;

export const TERMINAL_DEFAULT_TRANSCRIPT_MAX_CHARS = 48_000;
export const TERMINAL_COPY_FALLBACK_MAX_CHARS = 4_000;

export interface TerminalQuickKey {
  id: string;
  label: string;
  data: string;
  title: string;
}

export const TERMINAL_QUICK_KEYS: readonly TerminalQuickKey[] = [
  { id: "ctrl-c", label: "Ctrl+C", data: "\x03", title: "中断当前命令 (SIGINT)" },
  { id: "tab", label: "Tab", data: "\t", title: "命令或路径自动补全" },
  { id: "esc", label: "Esc", data: "\x1b", title: "退出当前模式 / 取消" },
  { id: "arrow-up", label: "↑", data: "\x1b[A", title: "上一条历史命令" },
  { id: "arrow-down", label: "↓", data: "\x1b[B", title: "下一条历史命令" },
  { id: "arrow-left", label: "←", data: "\x1b[D", title: "光标左移" },
  { id: "arrow-right", label: "→", data: "\x1b[C", title: "光标右移" },
  { id: "ctrl-l", label: "Ctrl+L", data: "\x0c", title: "清屏并重绘提示符" },
  { id: "ctrl-d", label: "Ctrl+D", data: "\x04", title: "发送 EOF / 退出当前 Shell" },
  { id: "home", label: "Home", data: "\x1b[H", title: "移动光标到行首" },
  { id: "end", label: "End", data: "\x1b[F", title: "移动光标到行尾" },
];

export interface TerminalSnippet {
  id: string;
  label: string;
  command: string;
  description: string;
  platform: "all" | "windows" | "posix";
}

export const TERMINAL_SNIPPETS: readonly TerminalSnippet[] = [
  {
    id: "nvidia-smi",
    label: "nvidia-smi",
    command: "nvidia-smi",
    description: "查看显卡负载与显存占用",
    platform: "all",
  },
  {
    id: "ipconfig",
    label: "ipconfig",
    command: "ipconfig",
    description: "查看 Windows 网络接口配置",
    platform: "windows",
  },
  {
    id: "ifconfig",
    label: "ifconfig",
    command: "ifconfig || ip a",
    description: "查看 Linux / macOS 网络接口配置",
    platform: "posix",
  },
  {
    id: "git-status",
    label: "git status",
    command: "git status",
    description: "查看当前代码仓库变更状态",
    platform: "all",
  },
  {
    id: "pwd",
    label: "当前目录",
    command: "pwd",
    description: "输出当前工作目录路径",
    platform: "all",
  },
];

export function getTerminalSnippetsForDevice(
  device?: Pick<RemoteDeviceCard, "platform" | "os_shell"> | null
): TerminalSnippet[] {
  const plat = (device?.platform || "").trim().toLowerCase();
  const shell = (device?.os_shell || "").trim().toLowerCase();

  const isWindows =
    plat === "windows" ||
    plat.startsWith("win") ||
    /powershell|pwsh|\bcmd\b|cmd\.exe/.test(shell);
  const isPosix =
    !isWindows &&
    (plat === "linux" ||
      plat === "macos" ||
      plat === "darwin" ||
      /bash|zsh|fish|\bsh\b/.test(shell));

  const isCmdShell = isWindows && /\bcmd(\.exe)?\b/.test(shell) && !/powershell|pwsh/.test(shell);

  return TERMINAL_SNIPPETS.filter((item) => {
    if (item.platform === "all") return true;
    if (isWindows) return item.platform === "windows";
    if (isPosix) return item.platform === "posix";
    return true;
  }).map((item) => {
    if (isCmdShell && item.id === "pwd") {
      return { ...item, command: "cd" };
    }
    return item;
  });
}

export function sanitizeTerminalSize(
  cols: unknown,
  rows: unknown
): { cols: number; rows: number } {
  const safeCols =
    typeof cols === "number" && Number.isFinite(cols) && cols > 0
      ? Math.min(TERMINAL_MAX_COLS, Math.max(TERMINAL_MIN_COLS, Math.round(cols)))
      : TERMINAL_DEFAULT_COLS;
  const safeRows =
    typeof rows === "number" && Number.isFinite(rows) && rows > 0
      ? Math.min(TERMINAL_MAX_ROWS, Math.max(TERMINAL_MIN_ROWS, Math.round(rows)))
      : TERMINAL_DEFAULT_ROWS;
  return { cols: safeCols, rows: safeRows };
}

export function getDefaultTerminalFontSize(platform?: TerminalPlatform): number {
  return platform === "android"
    ? TERMINAL_DEFAULT_FONT_SIZE_MOBILE
    : TERMINAL_DEFAULT_FONT_SIZE_DESKTOP;
}

export function clampTerminalFontSize(size: unknown, platform?: TerminalPlatform): number {
  if (typeof size !== "number" || !Number.isFinite(size)) {
    return getDefaultTerminalFontSize(platform);
  }
  const clamped = Math.min(TERMINAL_MAX_FONT_SIZE, Math.max(TERMINAL_MIN_FONT_SIZE, size));
  return Math.round(clamped * 10) / 10;
}

export type ParsedTerminalWsFrame =
  | { type: "output"; data: string; seq?: number }
  | { type: "exit"; code: number | null; reason: string | null }
  | { type: "error"; message: string; code?: string | null }
  | { type: "pong" }
  | {
      type: "ready";
      cols?: number;
      rows?: number;
      os_shell?: string | null;
      session_id?: string | null;
    }
  | { type: "unknown"; raw: string };

export function parseTerminalWsFrame(raw: string): ParsedTerminalWsFrame {
  if (typeof raw !== "string" || raw.length === 0) {
    return { type: "unknown", raw: "" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Non-JSON plain text falls back safely to terminal output stream
    return { type: "output", data: raw };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { type: "unknown", raw };
  }

  const frame = parsed as Record<string, unknown>;
  const frameType = typeof frame.type === "string" ? frame.type.trim().toLowerCase() : "";

  switch (frameType) {
    case "output": {
      const data = typeof frame.data === "string" ? frame.data : "";
      const seq =
        typeof frame.seq === "number" && Number.isFinite(frame.seq) ? frame.seq : undefined;
      return seq !== undefined ? { type: "output", data, seq } : { type: "output", data };
    }
    case "exit": {
      const numericCode =
        typeof frame.code === "number" && Number.isFinite(frame.code)
          ? Math.trunc(frame.code)
          : typeof frame.exit_code === "number" && Number.isFinite(frame.exit_code)
            ? Math.trunc(frame.exit_code)
            : null;
      const reason =
        typeof frame.reason === "string" && frame.reason.trim().length > 0
          ? frame.reason.trim()
          : null;
      return { type: "exit", code: numericCode, reason };
    }
    case "error": {
      const message =
        (typeof frame.message === "string" && frame.message.trim()) ||
        (typeof frame.error === "string" && frame.error.trim()) ||
        (typeof frame.reason === "string" && frame.reason.trim()) ||
        "远程终端连接发生异常";
      const code =
        typeof frame.code === "string" && frame.code.trim().length > 0 ? frame.code.trim() : null;
      return { type: "error", message, code };
    }
    case "pong":
      return { type: "pong" };
    case "ready": {
      const cols =
        typeof frame.cols === "number" && Number.isFinite(frame.cols) ? frame.cols : undefined;
      const rows =
        typeof frame.rows === "number" && Number.isFinite(frame.rows) ? frame.rows : undefined;
      const osShell =
        typeof frame.os_shell === "string" && frame.os_shell.trim().length > 0
          ? frame.os_shell.trim()
          : null;
      const sessionId =
        typeof frame.session_id === "string" && frame.session_id.trim().length > 0
          ? frame.session_id.trim()
          : null;
      return {
        type: "ready",
        cols,
        rows,
        os_shell: osShell,
        session_id: sessionId,
      };
    }
    default:
      return { type: "unknown", raw };
  }
}

export function resolveTerminalTheme(themeMode: TerminalThemeMode): ITheme {
  if (themeMode === "light") {
    return {
      background: "#f5f9ff",
      foreground: "#142033",
      cursor: "#177ee0",
      cursorAccent: "#ffffff",
      selectionBackground: "rgba(47, 155, 244, 0.24)",
      selectionInactiveBackground: "rgba(47, 155, 244, 0.14)",
      scrollbarSliderBackground: "rgba(72, 91, 116, 0.22)",
      scrollbarSliderHoverBackground: "rgba(72, 91, 116, 0.38)",
      scrollbarSliderActiveBackground: "rgba(23, 126, 224, 0.50)",
      black: "#1e293b",
      red: "#cf222e",
      green: "#0f7b5c",
      yellow: "#9a6700",
      blue: "#0969da",
      magenta: "#8250df",
      cyan: "#0b7285",
      white: "#475569",
      brightBlack: "#64748b",
      brightRed: "#dc2626",
      brightGreen: "#12b886",
      brightYellow: "#b45309",
      brightBlue: "#2f9bf4",
      brightMagenta: "#9333ea",
      brightCyan: "#0891b2",
      brightWhite: "#0f172a",
    };
  }

  if (themeMode === "warm-dark") {
    return {
      background: "#1a191d",
      foreground: "#f4ece1",
      cursor: "#ebb05e",
      cursorAccent: "#1a191d",
      selectionBackground: "rgba(235, 176, 94, 0.28)",
      selectionInactiveBackground: "rgba(235, 176, 94, 0.14)",
      scrollbarSliderBackground: "rgba(207, 194, 175, 0.22)",
      scrollbarSliderHoverBackground: "rgba(207, 194, 175, 0.38)",
      scrollbarSliderActiveBackground: "rgba(235, 176, 94, 0.52)",
      black: "#2a282c",
      red: "#f07178",
      green: "#5fd6a8",
      yellow: "#f2c16b",
      blue: "#78b4f8",
      magenta: "#d3a2f7",
      cyan: "#6ad4d8",
      white: "#e5dacb",
      brightBlack: "#8c8173",
      brightRed: "#ff8b92",
      brightGreen: "#7fe8be",
      brightYellow: "#ffd68a",
      brightBlue: "#9bc9ff",
      brightMagenta: "#e3beff",
      brightCyan: "#8ee7ea",
      brightWhite: "#fff8ee",
    };
  }

  return {
    background: "#0f182a",
    foreground: "#eaf4ff",
    cursor: "#5ac8fa",
    cursorAccent: "#0a1929",
    selectionBackground: "rgba(90, 200, 250, 0.28)",
    selectionInactiveBackground: "rgba(90, 200, 250, 0.14)",
    scrollbarSliderBackground: "rgba(168, 196, 227, 0.22)",
    scrollbarSliderHoverBackground: "rgba(168, 196, 227, 0.38)",
    scrollbarSliderActiveBackground: "rgba(90, 200, 250, 0.52)",
    black: "#1c2b47",
    red: "#ff7378",
    green: "#47dca8",
    yellow: "#f6c45e",
    blue: "#5eb3ff",
    magenta: "#c79bff",
    cyan: "#5ac8fa",
    white: "#cfe2f7",
    brightBlack: "#7492b8",
    brightRed: "#ff969b",
    brightGreen: "#74edc2",
    brightYellow: "#ffd780",
    brightBlue: "#8ccbff",
    brightMagenta: "#dcbaff",
    brightCyan: "#88ddff",
    brightWhite: "#ffffff",
  };
}

// OSC, DCS/SOS/PM/APC, CSI (7-bit & 8-bit), charset selection & 2-byte ESC sequences
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[()#%*+][0-9A-Za-z]|\x1b[@-Z\\-_]/g;

// eslint-disable-next-line no-control-regex
const CONTROL_NOISE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsiEscapeCodes(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    .replace(CONTROL_NOISE_RE, "");
}

export function appendBoundedTerminalTranscript(
  prev: string,
  chunk: string,
  maxChars = TERMINAL_DEFAULT_TRANSCRIPT_MAX_CHARS
): string {
  const limit =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : TERMINAL_DEFAULT_TRANSCRIPT_MAX_CHARS;
  const safePrev = typeof prev === "string" ? prev : "";
  const cleanChunk = stripAnsiEscapeCodes(chunk);

  if (!cleanChunk) {
    return safePrev.length > limit ? safePrev.slice(safePrev.length - limit) : safePrev;
  }

  if (cleanChunk.length >= limit) {
    return cleanChunk.slice(cleanChunk.length - limit);
  }

  const combined = safePrev + cleanChunk;
  if (combined.length <= limit) {
    return combined;
  }
  return combined.slice(combined.length - limit);
}

export function formatTerminalExitSummary(
  code?: number | null,
  reason?: string | null
): string {
  const hasCode = typeof code === "number" && Number.isFinite(code);
  const exitCode = hasCode ? Math.trunc(code) : null;
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const normalizedReason = cleanReason.toLowerCase();
  const isGenericReason =
    normalizedReason === "eof" ||
    normalizedReason === "exit" ||
    normalizedReason === "normal" ||
    normalizedReason === "closed";

  if (exitCode !== null) {
    if (exitCode === 0) {
      return cleanReason && !isGenericReason
        ? `终端会话已正常结束（退出码 0 · ${cleanReason}）`
        : "终端会话已正常结束（退出码 0）";
    }
    return cleanReason && !isGenericReason
      ? `终端进程已退出（退出码 ${exitCode} · ${cleanReason}）`
      : `终端进程已退出（退出码 ${exitCode}）`;
  }

  if (cleanReason) {
    return `终端会话已断开（${cleanReason}）`;
  }

  return "终端会话已结束";
}

export function canDeviceOpenTerminal(
  device: RemoteDeviceCard | null | undefined
): boolean {
  if (!device || device.online !== true) return false;
  if (device.lockscreen_rescue === true) {
    return device.terminal_supported === true;
  }
  return device.terminal_supported !== false;
}

export function formatTerminalShellLabel(
  shell?: string | null,
  platform?: string | null
): string | null {
  const raw = (shell || "").trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower.includes("pwsh")) return "PowerShell 7";
    if (lower.includes("powershell")) return "PowerShell";
    if (/\bcmd(\.exe)?\b/.test(lower)) return "CMD";
    if (lower.includes("zsh")) return "zsh";
    if (lower.includes("bash")) return "bash";
    if (lower.includes("fish")) return "fish";
    if (lower === "sh" || lower.endsWith("/sh")) return "sh";
    const base = raw.split(/[\\/]/).pop() || raw;
    return base.slice(0, 18);
  }
  const plat = (platform || "").trim().toLowerCase();
  if (plat === "windows") return "Windows Shell";
  if (plat === "linux") return "Linux Shell";
  if (plat === "macos" || plat === "darwin") return "macOS Shell";
  return null;
}

export interface OrderedTerminalChunkInput {
  seq?: number;
  data: string;
}

/**
 * Deduplicates and concatenates ordered terminal output chunks against the last applied sequence.
 * Chunks with a positive numeric `seq <= lastSeq` are skipped so WS->HTTP poll failover or retries
 * never duplicate output. Unsequenced chunks (`seq === undefined || seq <= 0`) pass through intact.
 */
export function mergeOrderedTerminalChunks(
  chunks: readonly OrderedTerminalChunkInput[],
  lastSeq: number,
  reportedNextSeq?: number
): { text: string; nextSeq: number; acceptedCount: number } {
  let cursor = Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0;
  let text = "";
  let acceptedCount = 0;

  for (const chunk of chunks) {
    if (!chunk || typeof chunk.data !== "string") continue;
    const hasSeq = typeof chunk.seq === "number" && Number.isFinite(chunk.seq) && chunk.seq > 0;
    if (hasSeq) {
      const seqNum = Math.floor(chunk.seq!);
      if (seqNum <= cursor) {
        continue;
      }
      cursor = seqNum;
    }
    if (chunk.data.length > 0) {
      text += chunk.data;
      acceptedCount += 1;
    }
  }

  if (typeof reportedNextSeq === "number" && Number.isFinite(reportedNextSeq)) {
    cursor = Math.max(cursor, Math.floor(reportedNextSeq));
  }

  return { text, nextSeq: cursor, acceptedCount };
}

export function isTerminalSessionClosedError(
  status?: number,
  message?: string,
  errorCode?: string
): boolean {
  const code = (errorCode || "").trim().toUpperCase();
  if (code === "SESSION_NOT_FOUND" || code === "SESSION_CLOSED" || code === "SESSION_EXPIRED") {
    return true;
  }
  if (status === 409 || status === 410) {
    return true;
  }
  const msg = (message || "").trim();
  if (
    /SESSION_NOT_FOUND|SESSION_CLOSED|Unknown terminal session|terminal session.*(?:closed|not found|expired)/i.test(
      msg
    )
  ) {
    return true;
  }
  return false;
}

export function isTerminalUnsupportedError(
  status?: number,
  message?: string,
  errorCode?: string
): boolean {
  const code = (errorCode || "").trim().toUpperCase();
  if (
    code === "TERMINAL_DISABLED" ||
    code === "TERMINAL_UNSUPPORTED" ||
    code === "NOT_IMPLEMENTED" ||
    code === "RPC_PATH_NOT_ALLOWED" ||
    code === "NOT_ALLOWED"
  ) {
    return true;
  }
  if (isTerminalSessionClosedError(status, message, errorCode)) {
    return false;
  }
  if (
    code === "DEVICE_NOT_FOUND" ||
    code === "TERMINAL_NOT_FOUND" ||
    code === "TERMINAL_BUSY" ||
    code === "INVALID_REQUEST"
  ) {
    return false;
  }
  if (status === 405 || status === 501) {
    return true;
  }
  if (status === 403) {
    const msg = (message || "").trim();
    if (/RPC_PATH_NOT_ALLOWED|TERMINAL_DISABLED|NOT_ALLOWED|route.*not allowed/i.test(msg)) {
      return true;
    }
    return false;
  }
  if (status === 404) {
    const msg = (message || "").trim();
    if (/DEVICE_NOT_FOUND|unknown (?:remote )?device/i.test(msg)) {
      return false;
    }
    return true;
  }
  if (typeof status === "number" && status > 0) {
    return false;
  }
  const msg = (message || "").trim();
  return /\b(?:HTTP\s+(?:404|405|501)|NOT_IMPLEMENTED|METHOD_NOT_ALLOWED|TERMINAL_DISABLED|RPC_PATH_NOT_ALLOWED)\b/i.test(
    msg
  );
}

export function isFatalTerminalWsErrorCode(code?: string | null): boolean {
  const norm = (code || "").trim().toUpperCase();
  return (
    norm === "SESSION_NOT_FOUND" ||
    norm === "SESSION_CLOSED" ||
    norm === "SESSION_EXPIRED" ||
    norm === "GATEWAY_CLOSED" ||
    norm === "TERMINAL_DISABLED" ||
    norm === "TERMINAL_INVALID" ||
    norm === "REMOTE_PROXY_FAILED" ||
    norm === "UNAUTHORIZED"
  );
}
