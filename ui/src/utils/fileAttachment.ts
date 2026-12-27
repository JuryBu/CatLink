export type FileAttachmentKind =
  | "html"
  | "svg"
  | "markdown"
  | "pdf"
  | "word"
  | "excel"
  | "ppt"
  | "audio"
  | "video"
  | "code"
  | "archive"
  | "model3d"
  | "other";

export type FileAttachmentIconId =
  | "code"
  | "markdown"
  | "pdf"
  | "word"
  | "excel"
  | "ppt"
  | "audio"
  | "video"
  | "text"
  | "archive"
  | "model3d"
  | "file";

export interface FileAttachmentDescriptor {
  key: string;
  fileId?: string;
  name: string;
  bytes: number;
  mime?: string;
  url: string;
  rawUrl?: string;
  isExternalUntrusted?: boolean;
}

export interface FileAttachmentClassification {
  kind: FileAttachmentKind;
  ext: string;
  label: string;
  shortBadge: string;
  icon: FileAttachmentIconId;
  mime: string;
  color: string;
  bg: string;
  border: string;
  canPreviewInWebModal: boolean;
}

export type AttachmentProgressPhase = "downloading" | "ready" | "saved" | "error";

export interface AttachmentProgressEvent {
  url?: string;
  name?: string;
  phase: AttachmentProgressPhase;
  percent: number;
  downloaded_bytes: number;
  total_bytes: number;
  message?: string;
}

interface ExtensionEntry {
  kind: FileAttachmentKind;
  mime: string;
  badge?: string;
}

interface KindThemeSpec {
  label: string;
  icon: FileAttachmentIconId;
  defaultBadge: string;
  color: string;
  bg: string;
  border: string;
}

const KIND_THEMES: Record<FileAttachmentKind, KindThemeSpec> = {
  html: {
    label: "3D/网页",
    icon: "code",
    defaultBadge: "</>",
    color: "#0284c7",
    bg: "rgba(14, 165, 233, 0.16)",
    border: "rgba(14, 165, 233, 0.34)",
  },
  svg: {
    label: "SVG矢量图",
    icon: "code",
    defaultBadge: "SVG",
    color: "#0d9488",
    bg: "rgba(20, 184, 166, 0.16)",
    border: "rgba(20, 184, 166, 0.34)",
  },
  markdown: {
    label: "Markdown",
    icon: "markdown",
    defaultBadge: "MD",
    color: "#7c3aed",
    bg: "rgba(124, 58, 237, 0.15)",
    border: "rgba(124, 58, 237, 0.34)",
  },
  pdf: {
    label: "PDF",
    icon: "pdf",
    defaultBadge: "PDF",
    color: "#dc2626",
    bg: "rgba(220, 38, 38, 0.14)",
    border: "rgba(220, 38, 38, 0.32)",
  },
  word: {
    label: "Word",
    icon: "word",
    defaultBadge: "W",
    color: "#2563eb",
    bg: "rgba(37, 99, 235, 0.15)",
    border: "rgba(37, 99, 235, 0.34)",
  },
  excel: {
    label: "表格",
    icon: "excel",
    defaultBadge: "X",
    color: "#059669",
    bg: "rgba(5, 150, 105, 0.15)",
    border: "rgba(5, 150, 105, 0.34)",
  },
  ppt: {
    label: "演示",
    icon: "ppt",
    defaultBadge: "P",
    color: "#ea580c",
    bg: "rgba(234, 88, 12, 0.15)",
    border: "rgba(234, 88, 12, 0.34)",
  },
  audio: {
    label: "音频/语音",
    icon: "audio",
    defaultBadge: "AUDIO",
    color: "#0284c7",
    bg: "rgba(14, 165, 233, 0.16)",
    border: "rgba(14, 165, 233, 0.34)",
  },
  video: {
    label: "视频",
    icon: "video",
    defaultBadge: "MP4",
    color: "#6366f1",
    bg: "rgba(99, 102, 241, 0.16)",
    border: "rgba(99, 102, 241, 0.35)",
  },
  code: {
    label: "文本/代码",
    icon: "text",
    defaultBadge: "TXT",
    color: "#4f46e5",
    bg: "rgba(79, 70, 229, 0.15)",
    border: "rgba(79, 70, 229, 0.32)",
  },
  archive: {
    label: "压缩包",
    icon: "archive",
    defaultBadge: "ZIP",
    color: "#d97706",
    bg: "rgba(217, 119, 6, 0.15)",
    border: "rgba(217, 119, 6, 0.34)",
  },
  model3d: {
    label: "3D模型",
    icon: "model3d",
    defaultBadge: "3D",
    color: "#0891b2",
    bg: "rgba(8, 145, 178, 0.16)",
    border: "rgba(8, 145, 178, 0.34)",
  },
  other: {
    label: "文件",
    icon: "file",
    defaultBadge: "FILE",
    color: "#64748b",
    bg: "rgba(100, 116, 139, 0.15)",
    border: "rgba(100, 116, 139, 0.30)",
  },
};

const EXTENSION_MAP: Record<string, ExtensionEntry> = {
  // Interactive HTML / 3D Web & Vector SVG
  html: { kind: "html", mime: "text/html", badge: "</>" },
  htm: { kind: "html", mime: "text/html", badge: "</>" },
  svg: { kind: "svg", mime: "image/svg+xml", badge: "SVG" },

  // Markdown
  md: { kind: "markdown", mime: "text/markdown", badge: "MD" },
  markdown: { kind: "markdown", mime: "text/markdown", badge: "MD" },

  // PDF
  pdf: { kind: "pdf", mime: "application/pdf", badge: "PDF" },

  // Word
  doc: { kind: "word", mime: "application/msword", badge: "W" },
  docx: {
    kind: "word",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    badge: "W",
  },

  // Excel / Spreadsheet
  xls: { kind: "excel", mime: "application/vnd.ms-excel", badge: "X" },
  xlsx: {
    kind: "excel",
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    badge: "X",
  },
  csv: { kind: "excel", mime: "text/csv", badge: "CSV" },

  // PowerPoint
  ppt: { kind: "ppt", mime: "application/vnd.ms-powerpoint", badge: "P" },
  pptx: {
    kind: "ppt",
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    badge: "P",
  },

  // Plain Text / Source Code
  txt: { kind: "code", mime: "text/plain", badge: "TXT" },
  json: { kind: "code", mime: "text/plain", badge: "JSON" },
  xml: { kind: "code", mime: "text/plain", badge: "XML" },
  yaml: { kind: "code", mime: "text/plain", badge: "YAML" },
  yml: { kind: "code", mime: "text/plain", badge: "YML" },
  py: { kind: "code", mime: "text/plain", badge: "PY" },
  js: { kind: "code", mime: "text/plain", badge: "JS" },
  ts: { kind: "code", mime: "text/plain", badge: "TS" },
  tsx: { kind: "code", mime: "text/plain", badge: "TSX" },
  jsx: { kind: "code", mime: "text/plain", badge: "JSX" },
  kt: { kind: "code", mime: "text/plain", badge: "KT" },
  rs: { kind: "code", mime: "text/plain", badge: "RS" },
  c: { kind: "code", mime: "text/plain", badge: "C" },
  cpp: { kind: "code", mime: "text/plain", badge: "C++" },
  h: { kind: "code", mime: "text/plain", badge: "H" },
  css: { kind: "code", mime: "text/plain", badge: "CSS" },
  shader: { kind: "code", mime: "text/plain", badge: "SHDR" },
  glsl: { kind: "code", mime: "text/plain", badge: "GLSL" },
  log: { kind: "code", mime: "text/plain", badge: "LOG" },

  // Archives
  zip: { kind: "archive", mime: "application/zip", badge: "ZIP" },
  "7z": { kind: "archive", mime: "application/x-7z-compressed", badge: "7Z" },
  rar: { kind: "archive", mime: "application/vnd.rar", badge: "RAR" },
  tar: { kind: "archive", mime: "application/x-tar", badge: "TAR" },
  gz: { kind: "archive", mime: "application/gzip", badge: "GZ" },

  // 3D Models
  glb: { kind: "model3d", mime: "model/gltf-binary", badge: "GLB" },
  gltf: { kind: "model3d", mime: "model/gltf+json", badge: "GLTF" },
  obj: { kind: "model3d", mime: "model/obj", badge: "OBJ" },
  fbx: { kind: "model3d", mime: "application/octet-stream", badge: "FBX" },
  stl: { kind: "model3d", mime: "model/stl", badge: "STL" },

  // Audio / Voice
  wav: { kind: "audio", mime: "audio/wav", badge: "WAV" },
  mp3: { kind: "audio", mime: "audio/mpeg", badge: "MP3" },
  m4a: { kind: "audio", mime: "audio/mp4", badge: "M4A" },
  ogg: { kind: "audio", mime: "audio/ogg", badge: "OGG" },
  opus: { kind: "audio", mime: "audio/opus", badge: "OPUS" },
  aac: { kind: "audio", mime: "audio/aac", badge: "AAC" },
  flac: { kind: "audio", mime: "audio/flac", badge: "FLAC" },
  amr: { kind: "audio", mime: "audio/amr", badge: "AMR" },
  wma: { kind: "audio", mime: "audio/x-ms-wma", badge: "WMA" },

  // Video (note: .webm is disambiguated dynamically between voice audio and video)
  mp4: { kind: "video", mime: "video/mp4", badge: "MP4" },
  mov: { kind: "video", mime: "video/quicktime", badge: "MOV" },
  m4v: { kind: "video", mime: "video/x-m4v", badge: "M4V" },
  mkv: { kind: "video", mime: "video/x-matroska", badge: "MKV" },
  ogv: { kind: "video", mime: "video/ogg", badge: "OGV" },
  avi: { kind: "video", mime: "video/x-msvideo", badge: "AVI" },
  "3gp": { kind: "video", mime: "video/3gpp", badge: "3GP" },
  flv: { kind: "video", mime: "video/x-flv", badge: "FLV" },
  wmv: { kind: "video", mime: "video/x-ms-wmv", badge: "WMV" },
};

const VALID_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+_-]*$/i;

function normalizeMime(rawMime?: string | null): string {
  if (typeof rawMime !== "string") return "";
  const base = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  return VALID_MIME_RE.test(base) ? base : "";
}

export function extractFileExtension(name: string | null | undefined): string {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  if (!trimmed) return "";
  const noQuery = trimmed.split(/[?#]/)[0] ?? "";
  const base = noQuery.split(/[/\\]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx >= base.length - 1) return "";
  return base.slice(dotIdx + 1).trim().toLowerCase();
}

function classifyByMime(cleanMime: string): FileAttachmentKind | null {
  if (!cleanMime || cleanMime === "application/octet-stream") return null;
  if (cleanMime === "text/html" || cleanMime === "application/xhtml+xml") return "html";
  if (cleanMime === "image/svg+xml") return "svg";
  if (cleanMime === "text/markdown" || cleanMime === "text/x-markdown") return "markdown";
  if (cleanMime === "application/pdf") return "pdf";
  if (
    cleanMime === "application/msword" ||
    cleanMime.includes("wordprocessingml")
  ) {
    return "word";
  }
  if (
    cleanMime === "application/vnd.ms-excel" ||
    cleanMime === "text/csv" ||
    cleanMime.includes("spreadsheetml")
  ) {
    return "excel";
  }
  if (
    cleanMime === "application/vnd.ms-powerpoint" ||
    cleanMime.includes("presentationml")
  ) {
    return "ppt";
  }
  if (
    cleanMime === "application/zip" ||
    cleanMime === "application/x-7z-compressed" ||
    cleanMime === "application/vnd.rar" ||
    cleanMime === "application/x-rar-compressed" ||
    cleanMime === "application/x-tar" ||
    cleanMime === "application/gzip" ||
    cleanMime === "application/x-gzip"
  ) {
    return "archive";
  }
  if (cleanMime.startsWith("audio/")) {
    return "audio";
  }
  if (cleanMime.startsWith("video/")) {
    return "video";
  }
  if (cleanMime.startsWith("model/")) {
    return "model3d";
  }
  if (
    cleanMime.startsWith("text/") ||
    cleanMime === "application/json" ||
    cleanMime === "application/xml" ||
    cleanMime === "application/javascript" ||
    cleanMime === "application/x-yaml"
  ) {
    return "code";
  }
  return null;
}

export function canPreviewInWebModal(kind: FileAttachmentKind): boolean {
  return (
    kind === "html" ||
    kind === "svg" ||
    kind === "markdown" ||
    kind === "pdf" ||
    kind === "code" ||
    kind === "audio" ||
    kind === "video"
  );
}

const GENERATED_VOICE_RECORDING_RE = /^(?:voice-\d+|语音消息)(?:\.[a-z0-9]{1,6})?$/i;

export function isGeneratedVoiceRecordingName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
  return GENERATED_VOICE_RECORDING_RE.test(base);
}

export function inferMimeTypeFromName(
  name: string | null | undefined,
  fallbackMime?: string | null
): string {
  const ext = extractFileExtension(name);
  const cleanFallback = normalizeMime(fallbackMime);
  if (ext === "webm") {
    if (cleanFallback.startsWith("audio/") || isGeneratedVoiceRecordingName(name)) {
      return cleanFallback || "audio/webm";
    }
    return "video/webm";
  }
  if (ext && EXTENSION_MAP[ext]) {
    return EXTENSION_MAP[ext].mime;
  }
  if (cleanFallback) {
    return cleanFallback;
  }
  return "application/octet-stream";
}

export function classifyFileAttachment(
  name: string | null | undefined,
  mime?: string | null
): FileAttachmentClassification {
  const ext = extractFileExtension(name);
  const extEntry = ext ? EXTENSION_MAP[ext] : undefined;
  const cleanMime = normalizeMime(mime);

  let kind: FileAttachmentKind;
  if (ext === "webm") {
    kind =
      cleanMime.startsWith("audio/") || isGeneratedVoiceRecordingName(name)
        ? "audio"
        : "video";
  } else if (extEntry) {
    kind = extEntry.kind;
  } else {
    kind = classifyByMime(cleanMime) ?? "other";
  }

  const theme = KIND_THEMES[kind];
  const resolvedMime =
    ext === "webm"
      ? kind === "audio"
        ? cleanMime || "audio/webm"
        : cleanMime || "video/webm"
      : extEntry
        ? extEntry.mime
        : cleanMime ||
          (kind === "html"
            ? "text/html"
            : kind === "svg"
              ? "image/svg+xml"
              : kind === "markdown"
                ? "text/markdown"
                : kind === "pdf"
                  ? "application/pdf"
                  : kind === "audio"
                    ? "audio/mpeg"
                    : kind === "video"
                      ? "video/mp4"
                      : kind === "code"
                        ? "text/plain"
                        : "application/octet-stream");

  const shortBadge =
    extEntry?.badge ||
    ((kind === "other" || kind === "audio" || kind === "video") &&
    ext &&
    /^[a-z0-9]{1,4}$/i.test(ext)
      ? ext.toUpperCase()
      : theme.defaultBadge);

  return {
    kind,
    ext,
    label: theme.label,
    shortBadge,
    icon: theme.icon,
    mime: resolvedMime,
    color: theme.color,
    bg: theme.bg,
    border: theme.border,
    canPreviewInWebModal: canPreviewInWebModal(kind),
  };
}

export function extractAuthTokenFromUrl(rawUrl: string | null | undefined): string {
  const input = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!input) return "";
  try {
    const parsed = new URL(input, "http://catlink.invalid");
    const token = parsed.searchParams.get("token");
    if (token !== null) return token.trim();
  } catch {
    // Fall through to regex extraction for non-standard URLs
  }
  const match = /[?&]token=([^&#]*)/i.exec(input);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1].replace(/\+/g, " ")).trim();
  } catch {
    return match[1].trim();
  }
}

export function stripAuthTokenFromUrl(rawUrl: string | null | undefined): string {
  const input = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!input) return "";
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input);
  try {
    const parsed = new URL(input, "http://catlink.invalid");
    if (!parsed.searchParams.has("token")) {
      return input;
    }
    parsed.searchParams.delete("token");
    if (isAbsolute) {
      return parsed.toString();
    }
    const qs = parsed.searchParams.toString();
    const prefix = input.startsWith("/") ? parsed.pathname : parsed.pathname.replace(/^\/+/, "");
    return `${prefix}${qs ? `?${qs}` : ""}${parsed.hash}`;
  } catch {
    const cleaned = input
      .replace(/([?&])token=[^&#]*(&?)/gi, (_m, sep: string, tail: string) => {
        if (sep === "?" && tail) return "?";
        if (tail) return sep;
        return "";
      })
      .replace(/[?&](?=#|$)/, "");
    return cleaned;
  }
}

const VALID_PROGRESS_PHASES = new Set<AttachmentProgressPhase>([
  "downloading",
  "ready",
  "saved",
  "error",
]);

export const INLINE_AUDIO_AUTO_PRELOAD_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Decides the HTML `<audio preload>` attribute for inline voice/audio bubbles.
 * - Already cached on local disk: always `"metadata"` (served in 0ms offline from LocalHttpProxyBridge).
 * - Uncached compact voice/audio (<= 4 MiB or unknown size): respects `autoDownloadMedia`.
 * - Uncached large audio (> 4 MiB, e.g. 10 MB MP3 / 35 MB FLAC): always `"none"` so opening a chat
 *   never floods 5G with parallel ranged bundle probes before the user taps play.
 */
export function resolveInlineAudioPreloadMode(params: {
  autoDownloadMedia: boolean;
  isCached: boolean;
  bytes: number;
}): "metadata" | "none" {
  if (params.isCached) return "metadata";
  if (!params.autoDownloadMedia) return "none";
  if (Number.isFinite(params.bytes) && params.bytes > INLINE_AUDIO_AUTO_PRELOAD_MAX_BYTES) {
    return "none";
  }
  return "metadata";
}

/**
 * Returns true when an `<audio>` element must be reloaded via `audio.load()` before calling
 * `audio.play()` — e.g. after a previous transient network/5G load error (`hasError`), or when
 * Chromium left the element unloaded (`readyState === 0` / `NETWORK_NO_SOURCE === 3`).
 */
export function shouldReloadInlineAudioBeforePlay(params: {
  hasError: boolean;
  readyState: number;
  networkState?: number;
}): boolean {
  if (params.hasError) return true;
  if (params.readyState <= 0) return true;
  if (params.networkState === 3) return true;
  return false;
}

export function normalizeAttachmentProgress(raw: unknown): AttachmentProgressEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const phase = typeof rec.phase === "string" ? rec.phase.trim().toLowerCase() : "";
  if (!VALID_PROGRESS_PHASES.has(phase as AttachmentProgressPhase)) {
    return null;
  }
  const rawPct = typeof rec.percent === "number" ? rec.percent : Number(rec.percent ?? 0);
  const percent = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, Math.round(rawPct))) : 0;
  const rawDown =
    typeof rec.downloaded_bytes === "number"
      ? rec.downloaded_bytes
      : Number(rec.downloaded_bytes ?? 0);
  const rawTotal =
    typeof rec.total_bytes === "number" ? rec.total_bytes : Number(rec.total_bytes ?? 0);
  return {
    url: typeof rec.url === "string" && rec.url.trim() ? rec.url.trim() : undefined,
    name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined,
    phase: phase as AttachmentProgressPhase,
    percent,
    downloaded_bytes: Number.isFinite(rawDown) && rawDown > 0 ? Math.floor(rawDown) : 0,
    total_bytes: Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : 0,
    message: typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : undefined,
  };
}
