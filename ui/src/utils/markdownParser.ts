/**
 * Safe, zero-dependency, linear-time Markdown parser for CatLink chat bubbles.
 * - Zero dangerouslySetInnerHTML: produces a pure structured AST for React rendering.
 * - Strict URL protocol allowlist (http/https only; rejects javascript:, data:, vbscript:, file:).
 * - Strict double-tilde ~~strike~~: never corrupts single tilde `~` in natural prose/ranges.
 */

export type TableAlign = "left" | "center" | "right" | null;

export type LocalFileMediaKind = "image" | "video" | "audio" | "file";

export type LinkMediaKind = "image" | "svg" | "video" | "audio" | "gateway_file" | "web";

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "math_inline"; content: string; display?: boolean }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "link"; label: string; href: string }
  | { type: "anchor_link"; label: string; anchor: string }
  | { type: "image"; alt: string; src: string }
  | {
      type: "local_file_ref";
      label: string;
      decodedPath: string;
      basename: string;
      mediaKind: LocalFileMediaKind;
      rawHref: string;
    }
  | { type: "br" };

export interface MarkdownListItemMeta {
  indent: number;
  checked?: boolean;
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: InlineNode[] }
  | { type: "hr" }
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "code"; lang: string; content: string }
  | { type: "math_block"; content: string }
  | { type: "blockquote"; children: InlineNode[] }
  | {
      type: "list";
      ordered: boolean;
      start: number;
      items: InlineNode[][];
      itemMeta?: MarkdownListItemMeta[];
    }
  | {
      type: "table";
      headers: InlineNode[][];
      alignments: TableAlign[];
      rows: InlineNode[][][];
    };

const MAX_INLINE_DEPTH = 4;

/**
 * Validates that a link target uses strictly http: or https: protocol
 * after stripping ASCII control characters and surrounding whitespace.
 */
export function sanitizeSafeHref(rawHref: string): string | null {
  if (!rawHref || typeof rawHref !== "string") return null;
  // Reject embedded ASCII control chars (used to smuggle javascript:\n...)
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\/[^\s<>"']+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function stripOptionalMarkdownTitle(rawTarget: string): string {
  let trimmed = rawTarget.trim();
  const titleSplit = /^(\S+)\s+["'][^"']*["']$/.exec(trimmed);
  if (titleSplit) {
    trimmed = titleSplit[1];
  }
  return trimmed;
}

/**
 * Validates same-origin CatLink gateway file/bundle API paths while strictly blocking
 * traversal (`..`, `%2e%2e`, double-encoded `%252e%252e`), backslashes, and control characters.
 */
function sanitizeSafeGatewayPath(trimmed: string): string | null {
  if (!trimmed || /\s/.test(trimmed) || trimmed.startsWith("//")) return null;
  if (!/^\/api\/v1\/(?:files|bundles)\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(trimmed)) {
    return null;
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  let decodedTwice = decoded;
  try {
    decodedTwice = decodeURIComponent(decoded);
  } catch {
    // Keep single-decoded value if second pass isn't valid percent-encoding
  }
  if (
    /[\u0000-\u001f\u007f\\]/.test(decoded) ||
    /[\u0000-\u001f\u007f\\]/.test(decodedTwice) ||
    trimmed.includes("..") ||
    decoded.includes("..") ||
    decodedTwice.includes("..")
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Validates Markdown inline image sources: allows strict http(s) URLs or
 * same-origin CatLink gateway file/bundle API paths while blocking javascript:, data:, file:, and traversal.
 */
export function sanitizeSafeImageSrc(rawSrc: string): string | null {
  if (!rawSrc || typeof rawSrc !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(rawSrc)) return null;
  const trimmed = stripOptionalMarkdownTitle(rawSrc);
  if (!trimmed || /\s/.test(trimmed)) return null;
  const httpSafe = sanitizeSafeHref(trimmed);
  if (httpSafe) return httpSafe;
  return sanitizeSafeGatewayPath(trimmed);
}

/**
 * Validates Markdown link targets `[label](href)`: allows strict http(s) URLs or
 * same-origin CatLink gateway file/bundle paths while strictly blocking javascript:, data:, vbscript:, file:, and traversal.
 */
export function sanitizeSafeMarkdownLinkHref(rawHref: string): string | null {
  if (!rawHref || typeof rawHref !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return null;
  const trimmed = stripOptionalMarkdownTitle(rawHref);
  if (!trimmed || /\s/.test(trimmed)) return null;
  const httpSafe = sanitizeSafeHref(trimmed);
  if (httpSafe) return httpSafe;
  return sanitizeSafeGatewayPath(trimmed);
}

const IMAGE_LINK_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "ico",
  "tif",
  "tiff",
]);
const VIDEO_LINK_EXTS = new Set([
  "mp4",
  "mov",
  "m4v",
  "mkv",
  "ogv",
  "avi",
  "3gp",
  "flv",
  "wmv",
]);
const AUDIO_LINK_EXTS = new Set([
  "wav",
  "mp3",
  "m4a",
  "ogg",
  "opus",
  "aac",
  "flac",
  "amr",
  "wma",
]);
const GENERATED_VOICE_RE = /^(?:voice-\d+|语音消息)(?:\.[a-z0-9]{1,6})?$/i;

function extractExtLoose(raw: string | undefined | null): string {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw.trim().split(/[?#]/)[0] ?? "";
  const lastSeg = cleaned.split(/[/\\]/).pop() ?? "";
  const dot = lastSeg.lastIndexOf(".");
  if (dot <= 0 || dot >= lastSeg.length - 1) return "";
  const ext = lastSeg.slice(dot + 1).trim().toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

/**
 * Decodes valid UTF-8 percent-encoded sequences while leaving malformed/truncated `%` tokens untouched.
 */
export function safeDecodeUriLoose(input: string): string {
  if (!input || !input.includes("%")) return input;
  try {
    return decodeURIComponent(input);
  } catch {
    return input.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

export interface ParsedLocalFileRef {
  label: string;
  decodedPath: string;
  basename: string;
  mediaKind: LocalFileMediaKind;
  rawHref: string;
}

/**
 * Parses a desktop `file://` URL into a safe, read-only display chip metadata object.
 * Never produces an executable `file:` href.
 */
export function parseLocalFileRef(
  rawHref: string,
  rawLabel?: string
): ParsedLocalFileRef | null {
  if (!rawHref || typeof rawHref !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return null;
  const trimmed = stripOptionalMarkdownTitle(rawHref);
  if (!/^file:\/\//i.test(trimmed)) return null;

  let rest = trimmed.slice(7);
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice(9);
  }
  if (!rest || rest === "/") return null;

  const decodedRaw = safeDecodeUriLoose(rest);
  // Normalize Windows drive paths: `/D:/foo/bar.png` -> `D:/foo/bar.png`
  const normalizedPath = /^\/[A-Za-z]:[\\/]/.test(decodedRaw)
    ? decodedRaw.slice(1)
    : decodedRaw;
  const decodedPath = normalizedPath.trim();
  if (!decodedPath || decodedPath === "/") return null;

  const withoutAnchor = decodedPath.split(/[?#]/)[0] ?? decodedPath;
  const cleanTrimmed = withoutAnchor.replace(/[/\\]+$/, "");
  const basename = (cleanTrimmed.split(/[/\\]/).pop() || decodedPath).trim();
  if (!basename) return null;

  const cleanedLabelInput = typeof rawLabel === "string" ? rawLabel.trim() : "";
  const decodedLabel =
    cleanedLabelInput && !/^file:\/\//i.test(cleanedLabelInput)
      ? safeDecodeUriLoose(cleanedLabelInput)
      : "";
  const ext = extractExtLoose(basename) || extractExtLoose(decodedLabel);

  let mediaKind: LocalFileMediaKind = "file";
  if (ext === "svg" || IMAGE_LINK_EXTS.has(ext)) {
    mediaKind = "image";
  } else if (VIDEO_LINK_EXTS.has(ext)) {
    mediaKind = "video";
  } else if (ext === "webm") {
    mediaKind = GENERATED_VOICE_RE.test(basename) ? "audio" : "video";
  } else if (AUDIO_LINK_EXTS.has(ext)) {
    mediaKind = "audio";
  }

  return {
    label: decodedLabel || basename,
    decodedPath,
    basename,
    mediaKind,
    rawHref: trimmed,
  };
}

/**
 * Parses a safe relative image path inside Markdown (e.g. `../05_charts/fig03.png`) into an inert
 * read-only `local_file_ref` card so relative document figures render cleanly instead of raw syntax
 * or bare text, while strictly rejecting all URI schemes (`javascript:`, `data:`, `file:`, etc.).
 */
export function parseRelativeImageRef(
  rawSrc: string,
  rawAlt?: string
): ParsedLocalFileRef | null {
  if (!rawSrc || typeof rawSrc !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(rawSrc)) return null;
  const trimmed = stripOptionalMarkdownTitle(rawSrc);
  if (!trimmed || trimmed.startsWith("//")) return null;
  // Strictly reject any URI scheme (e.g. javascript:, data:, vbscript:, file:, http:)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  const decoded = safeDecodeUriLoose(trimmed).trim();
  if (!decoded || decoded.startsWith("//")) return null;
  // Re-validate after percent-decoding to block encoded schemes (`javascript%3a`, `data%3a`, `%2f%2f`, `%0a`)
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return null;
  const withoutAnchor = decoded.split(/[?#]/)[0] ?? decoded;
  const cleanTrimmed = withoutAnchor.replace(/[/\\]+$/, "");
  const basename = (cleanTrimmed.split(/[/\\]/).pop() || decoded).trim();
  if (!basename) return null;
  const ext = extractExtLoose(basename);
  const looksLikeRelativeAsset =
    decoded.startsWith("./") ||
    decoded.startsWith("../") ||
    decoded.includes("/") ||
    ext === "svg" ||
    IMAGE_LINK_EXTS.has(ext);
  if (!looksLikeRelativeAsset) return null;
  const cleanAlt = typeof rawAlt === "string" ? rawAlt.trim() : "";
  return {
    label: cleanAlt || basename,
    decodedPath: decoded,
    basename,
    mediaKind: "image",
    rawHref: "",
  };
}

/**
 * Classifies a safe Markdown link target (either http(s) URL or `/api/v1/(files|bundles)/...`)
 * by checking URL pathname extension first, then falling back to the visible link label extension.
 */
export function classifyLinkMediaKind(href: string, label?: string): LinkMediaKind {
  const trimmedHref = (href || "").trim();
  const isGateway = /^\/api\/v1\/(?:files|bundles)\//i.test(trimmedHref);
  let hrefPath = trimmedHref;
  if (/^https?:\/\//i.test(trimmedHref)) {
    try {
      hrefPath = new URL(trimmedHref).pathname;
    } catch {
      hrefPath = trimmedHref;
    }
  }
  const hrefDecodedPath = safeDecodeUriLoose(hrefPath);
  const hrefExt = extractExtLoose(hrefDecodedPath);
  const labelClean = (label || "").trim();
  const labelIsUrl = /^https?:\/\//i.test(labelClean) || /^\/api\/v1\//i.test(labelClean);
  const labelExt = labelIsUrl ? "" : extractExtLoose(labelClean);
  const ext = hrefExt || labelExt;
  const nameHint = (hrefExt ? hrefDecodedPath.split(/[/\\]/).pop() : labelClean) || "";

  if (ext === "svg") return "svg";
  if (IMAGE_LINK_EXTS.has(ext)) return "image";
  if (VIDEO_LINK_EXTS.has(ext)) return "video";
  if (ext === "webm") {
    return GENERATED_VOICE_RE.test(nameHint) ? "audio" : "video";
  }
  if (AUDIO_LINK_EXTS.has(ext)) return "audio";
  if (isGateway) return "gateway_file";
  return "web";
}

const LATEX_TEXT_CMD_RE = /\\(?:text|mathrm|mbox|operatorname)\b/;
// Match shell env vars like `$HOME`, `$PATH`, `$API_KEY` (at least 2 leading uppercase letters)
// without falsely rejecting math subscript variables like `$A_1 + B_1$` or `$X_0 = 1$`.
const ENV_VAR_PREFIX_RE = /^[A-Z]{2,}[A-Z0-9_]*(?:$|[\u4e00-\u9fff\s,.;:!?，。；：！？])/;

function isLikelyCurrencyText(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  // Reject shell env var names like `$HOME和$USER` or `$PATH`
  if (ENV_VAR_PREFIX_RE.test(trimmed)) return true;
  // Reject monetary amounts formatted with thousands separators (`$1,000`, `$12,345.67`) or
  // explicit 2-decimal currency prices (`$19.99`), while permitting exact math integers (`$336$`,
  // `$1400$`) and compact mathematical tuples/root lists (`$4,2$`).
  if (/^\d[\d,.\s]*$/.test(trimmed)) {
    const compact = trimmed.replace(/\s+/g, "");
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(compact)) {
      return true;
    }
    if (/^\d+\.\d{2}$/.test(compact)) {
      return true;
    }
    return false;
  }
  // Reject bare CJK prose inside `$...$` unless explicitly wrapped in a LaTeX text command
  if (/[\u4e00-\u9fff]/.test(trimmed) && !LATEX_TEXT_CMD_RE.test(trimmed)) {
    return true;
  }
  // Reject currency-led English prose like `$10 (tax) and formula$` (strip LaTeX `\cmd` tokens first)
  if (/^\d/.test(trimmed)) {
    const withoutCmds = trimmed.replace(/\\[A-Za-z]+/g, "");
    if (/[A-Za-z]{3,}/.test(withoutCmds) && /\s/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function findInlineDollarMathClose(input: string, openIdx: number): number {
  const len = input.length;
  const next = input[openIdx + 1];
  if (!next || /\s/.test(next) || next === "$") return -1;
  // Reject currency/identifier prefixes like `US$10` or `foo$bar`
  if (openIdx > 0 && /[A-Za-z0-9_]/.test(input[openIdx - 1])) return -1;

  for (let j = openIdx + 1; j < len; j++) {
    const c = input[j];
    if (c === "\n") return -1;
    if (c === "\\" && j + 1 < len) {
      j += 1;
      continue;
    }
    if (c === "`") {
      // Never pair `$` across an inline code span
      return -1;
    }
    if (c === "$") {
      if (input[j + 1] === "$") {
        j += 1;
        continue;
      }
      if (j > openIdx + 1 && !/\s/.test(input[j - 1])) {
        const after = input[j + 1];
        // A `$` followed immediately by a digit (e.g. `$5.99 和 $10`) is a new currency prefix, not a closer
        if (after && /\d/.test(after)) {
          continue;
        }
        const inner = input.slice(openIdx + 1, j);
        if (!isLikelyCurrencyText(inner)) {
          return j;
        }
      }
      return -1;
    }
  }
  return -1;
}

function findInlineDoubleDollarClose(input: string, openIdx: number): number {
  const len = input.length;
  for (let j = openIdx + 2; j < len - 1; j++) {
    if (input[j] === "\n") return -1;
    if (input[j] === "\\" && j + 1 < len) {
      j += 1;
      continue;
    }
    if (input[j] === "$" && input[j + 1] === "$") {
      return j;
    }
  }
  return -1;
}

function findInlineParenMathClose(input: string, openIdx: number): number {
  const len = input.length;
  for (let j = openIdx + 2; j < len - 1; j++) {
    if (input[j] === "\n") return -1;
    if (input[j] === "\\" && input[j + 1] === ")") {
      return j;
    }
    if (input[j] === "\\" && j + 1 < len) {
      j += 1;
      continue;
    }
  }
  return -1;
}

interface InlineScanState {
  // Per-line failure caches keyed by line start index to guarantee linear O(N) worst-case scanning
  failedTickLengthsByLine: Map<number, Set<number>>;
  failedDollarLines: Set<number>;
  failedDoubleDollarLines: Set<number>;
  failedParenMathLines: Set<number>;
  noBoldCloseAtOrAfter: number;
  noStrikeCloseAtOrAfter: number;
  noItalicCloseLines: Set<number>;
}

function createInlineScanState(): InlineScanState {
  return {
    failedTickLengthsByLine: new Map(),
    failedDollarLines: new Set(),
    failedDoubleDollarLines: new Set(),
    failedParenMathLines: new Set(),
    noBoldCloseAtOrAfter: Infinity,
    noStrikeCloseAtOrAfter: Infinity,
    noItalicCloseLines: new Set(),
  };
}

function getLineKey(input: string, idx: number): number {
  const nl = input.lastIndexOf("\n", idx - 1);
  return nl + 1;
}

/**
 * Matches a CommonMark-compliant inline code span starting with 1+ backticks at `openIdx`
 * (e.g. `` `` `~` `` ``) without crossing newlines.
 */
function findInlineCodeSpan(
  input: string,
  openIdx: number,
  state?: InlineScanState
): { endIdx: number; content: string } | null {
  const len = input.length;
  if (input[openIdx] !== "`") return null;
  let ticks = 0;
  while (openIdx + ticks < len && input[openIdx + ticks] === "`") {
    ticks += 1;
  }
  const lineKey = state ? getLineKey(input, openIdx) : 0;
  if (state) {
    const failedSet = state.failedTickLengthsByLine.get(lineKey);
    if (failedSet && failedSet.has(ticks)) return null;
  }
  const contentStart = openIdx + ticks;
  for (let j = contentStart; j < len; ) {
    const c = input[j];
    if (c === "\n") break;
    if (c === "`") {
      let closeTicks = 0;
      while (j + closeTicks < len && input[j + closeTicks] === "`") {
        closeTicks += 1;
      }
      if (closeTicks === ticks) {
        let inner = input.slice(contentStart, j);
        // CommonMark 6.1: strip one leading and one trailing space if both exist and content isn't all spaces
        if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
          inner = inner.slice(1, -1);
        }
        return { endIdx: j + closeTicks, content: inner };
      }
      j += closeTicks;
      continue;
    }
    j += 1;
  }
  if (state) {
    let failedSet = state.failedTickLengthsByLine.get(lineKey);
    if (!failedSet) {
      failedSet = new Set();
      state.failedTickLengthsByLine.set(lineKey, failedSet);
    }
    failedSet.add(ticks);
  }
  return null;
}

/**
 * If `idx` starts a protected inline code or LaTeX math span, returns the index right after
 * that span so outer emphasis (`*`, `**`, `~~`) and table cell splitters never slice through it.
 */
function skipProtectedInlineSpan(input: string, idx: number, state?: InlineScanState): number {
  const ch = input[idx];
  if (ch === "`") {
    const span = findInlineCodeSpan(input, idx, state);
    if (span) {
      return span.endIdx;
    }
    // Skip the whole unmatched run of backticks so inner backticks aren't re-matched falsely
    let end = idx;
    while (end < input.length && input[end] === "`") end += 1;
    return end;
  } else if (ch === "\\" && input[idx + 1] === "(") {
    const lineKey = state ? getLineKey(input, idx) : 0;
    if (state && state.failedParenMathLines.has(lineKey)) return -1;
    const closeIdx = findInlineParenMathClose(input, idx);
    if (closeIdx > idx + 2) {
      return closeIdx + 2;
    }
    if (state) state.failedParenMathLines.add(lineKey);
  } else if (ch === "$") {
    const lineKey = state ? getLineKey(input, idx) : 0;
    if (input[idx + 1] === "$") {
      if (state && state.failedDoubleDollarLines.has(lineKey)) return -1;
      const closeIdx = findInlineDoubleDollarClose(input, idx);
      if (closeIdx > idx + 2) {
        return closeIdx + 2;
      }
      if (state) state.failedDoubleDollarLines.add(lineKey);
    } else {
      if (state && state.failedDollarLines.has(lineKey)) return -1;
      const closeIdx = findInlineDollarMathClose(input, idx);
      if (closeIdx > idx + 1) {
        return closeIdx + 1;
      }
      // If no closing `$` exists anywhere ahead on this line, cache failure for the line
      if (state) {
        const nextNl = input.indexOf("\n", idx + 1);
        const lineEnd = nextNl === -1 ? input.length : nextNl;
        if (input.indexOf("$", idx + 1) === -1 || input.indexOf("$", idx + 1) >= lineEnd) {
          state.failedDollarLines.add(lineKey);
        }
      }
    }
  }
  return -1;
}

function pushText(nodes: InlineNode[], text: string): void {
  if (!text) return;
  const prev = nodes[nodes.length - 1];
  if (prev && prev.type === "text") {
    prev.text += text;
  } else {
    nodes.push({ type: "text", text });
  }
}

function findMatchingBracketEnd(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParenEnd(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const TRAILING_URL_PUNCT = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "，",
  "。",
  "；",
  "：",
  "！",
  "？",
  "、",
  "》",
  "】",
  "」",
  "』",
  "’",
  "”",
  "）",
]);

function trimBareUrlCandidate(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (TRAILING_URL_PUNCT.has(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (s.match(/\(/g) || []).length;
      const closes = (s.match(/\)/g) || []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (s.match(/\[/g) || []).length;
      const closes = (s.match(/\]/g) || []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

function isUrlBoundaryStopChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x20 || code === 0x7f) return true;
  if (ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`") return true;
  // Stop before CJK ideographs / fullwidth punctuation commonly typed adjacent to URLs
  if (code >= 0x2e80) return true;
  return false;
}

const LOCAL_FILE_CJK_PUNCT_STOP = new Set([
  "，",
  "。",
  "；",
  "：",
  "！",
  "？",
  "、",
  "《",
  "》",
  "【",
  "】",
  "「",
  "」",
  "『",
  "』",
  "’",
  "”",
  "‘",
  "“",
  "（",
  "）",
]);

function isLocalFileUrlStopChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x20 || code === 0x7f) return true;
  if (ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`" || ch === "|") {
    return true;
  }
  if (LOCAL_FILE_CJK_PUNCT_STOP.has(ch)) return true;
  return false;
}

export interface ParseInlineOptions {
  allowStandaloneDisplayMath?: boolean;
}

export function parseInlineNodes(
  input: string,
  depth = 0,
  options?: ParseInlineOptions
): InlineNode[] {
  const nodes: InlineNode[] = [];
  const len = input.length;
  const scanState = createInlineScanState();
  const allowDisplayMath = Boolean(options?.allowStandaloneDisplayMath);
  let i = 0;

  while (i < len) {
    const ch = input[i];

    // 1. Soft line break
    if (ch === "\n") {
      nodes.push({ type: "br" });
      i += 1;
      continue;
    }

    // 1.5 Explicit safe HTML line break `<br>`, `<br/>`, `<br />` (common inside GFM table cells)
    if (ch === "<") {
      const brMatch = /^<br\s*\/?>/i.exec(input.slice(i, i + 10));
      if (brMatch) {
        nodes.push({ type: "br" });
        i += brMatch[0].length;
        continue;
      }
    }

    // 2. Inline code (`...` or CommonMark multi-backtick `` `~` ``)
    if (ch === "`") {
      const span = findInlineCodeSpan(input, i, scanState);
      if (span) {
        nodes.push({ type: "code", text: span.content });
        i = span.endIdx;
        continue;
      }
      // Emit entire unmatched run of backticks as literal text so inner ticks cannot mis-pair
      let end = i;
      while (end < len && input[end] === "`") end += 1;
      pushText(nodes, input.slice(i, end));
      i = end;
      continue;
    }

    // 2.5 Escaped dollar `\$` stays literal `$` and never triggers math parsing
    if (ch === "\\" && input[i + 1] === "$") {
      pushText(nodes, "$");
      i += 2;
      continue;
    }

    // 2.6 Inline LaTeX math `\(...\)`
    if (ch === "\\" && input[i + 1] === "(") {
      const lineKey = getLineKey(input, i);
      if (!scanState.failedParenMathLines.has(lineKey)) {
        const closeIdx = findInlineParenMathClose(input, i);
        if (closeIdx > i + 2) {
          const expr = input.slice(i + 2, closeIdx).trim();
          if (expr) {
            nodes.push({ type: "math_inline", content: expr });
            i = closeIdx + 2;
            continue;
          }
        } else {
          scanState.failedParenMathLines.add(lineKey);
        }
      }
    }

    // 2.7 Inline LaTeX math `$$...$$` (when embedded mid-line or standalone inside blockquotes) or `$...$`
    if (ch === "$") {
      const lineKey = getLineKey(input, i);
      if (input[i + 1] === "$") {
        if (!scanState.failedDoubleDollarLines.has(lineKey)) {
          const closeIdx = findInlineDoubleDollarClose(input, i);
          if (closeIdx > i + 2) {
            const expr = input.slice(i + 2, closeIdx).trim();
            if (expr) {
              // Only promote standalone-line `$$...$$` to display mode in block contexts (e.g. blockquotes)
              let isStandaloneDisplay = false;
              if (allowDisplayMath) {
                const prevLineStart = input.lastIndexOf("\n", i - 1) + 1;
                const beforeOnLine = input.slice(prevLineStart, i).trim();
                const nextNl = input.indexOf("\n", closeIdx + 2);
                const afterOnLine = input
                  .slice(closeIdx + 2, nextNl === -1 ? len : nextNl)
                  .trim();
                isStandaloneDisplay = beforeOnLine === "" && afterOnLine === "";
              }
              nodes.push(
                isStandaloneDisplay
                  ? { type: "math_inline", content: expr, display: true }
                  : { type: "math_inline", content: expr }
              );
              i = closeIdx + 2;
              continue;
            }
          } else {
            scanState.failedDoubleDollarLines.add(lineKey);
          }
        }
        pushText(nodes, "$$");
        i += 2;
        continue;
      }
      if (!scanState.failedDollarLines.has(lineKey)) {
        const closeIdx = findInlineDollarMathClose(input, i);
        if (closeIdx > i + 1) {
          const expr = input.slice(i + 1, closeIdx).trim();
          if (expr) {
            nodes.push({ type: "math_inline", content: expr });
            i = closeIdx + 1;
            continue;
          }
        } else {
          const nextNl = input.indexOf("\n", i + 1);
          const lineEnd = nextNl === -1 ? len : nextNl;
          const nextDollar = input.indexOf("$", i + 1);
          if (nextDollar === -1 || nextDollar >= lineEnd) {
            scanState.failedDollarLines.add(lineKey);
          }
        }
      }
      pushText(nodes, ch);
      i += 1;
      continue;
    }

    // 3. Bold **...** (skips inner inline code & LaTeX math spans; memoizes unmatched runs for O(N) safety)
    if (
      depth < MAX_INLINE_DEPTH &&
      ch === "*" &&
      input[i + 1] === "*" &&
      input[i + 2] !== "*"
    ) {
      const nextChar = input[i + 2];
      if (nextChar && !/\s/.test(nextChar) && i < scanState.noBoldCloseAtOrAfter) {
        let closeIdx = -1;
        for (let j = i + 2; j < len - 1; ) {
          const skipped = skipProtectedInlineSpan(input, j, scanState);
          if (skipped > j) {
            j = skipped;
            continue;
          }
          if (
            input[j] === "*" &&
            input[j + 1] === "*" &&
            j > i + 2 &&
            !/\s/.test(input[j - 1]) &&
            input[j + 2] !== "*"
          ) {
            closeIdx = j;
            break;
          }
          j += 1;
        }
        if (closeIdx > i + 2) {
          const inner = input.slice(i + 2, closeIdx);
          nodes.push({ type: "bold", children: parseInlineNodes(inner, depth + 1) });
          i = closeIdx + 2;
          continue;
        }
        scanState.noBoldCloseAtOrAfter = Math.min(scanState.noBoldCloseAtOrAfter, i);
      }
      pushText(nodes, "**");
      i += 2;
      continue;
    }

    // 4. Strikethrough ~~...~~ (STRICT double tilde: never triggers on single ~ or ~~~)
    if (
      depth < MAX_INLINE_DEPTH &&
      ch === "~" &&
      input[i + 1] === "~" &&
      input[i + 2] !== "~" &&
      (i === 0 || input[i - 1] !== "~")
    ) {
      const nextChar = input[i + 2];
      if (nextChar && !/\s/.test(nextChar) && i < scanState.noStrikeCloseAtOrAfter) {
        let closeIdx = -1;
        for (let j = i + 2; j < len - 1; ) {
          const skipped = skipProtectedInlineSpan(input, j, scanState);
          if (skipped > j) {
            j = skipped;
            continue;
          }
          if (
            input[j] === "~" &&
            input[j + 1] === "~" &&
            j > i + 2 &&
            !/\s/.test(input[j - 1]) &&
            input[j - 1] !== "~" &&
            input[j + 2] !== "~"
          ) {
            closeIdx = j;
            break;
          }
          j += 1;
        }
        if (closeIdx > i + 2) {
          const inner = input.slice(i + 2, closeIdx);
          nodes.push({ type: "strike", children: parseInlineNodes(inner, depth + 1) });
          i = closeIdx + 2;
          continue;
        }
        scanState.noStrikeCloseAtOrAfter = Math.min(scanState.noStrikeCloseAtOrAfter, i);
      }
      pushText(nodes, "~~");
      i += 2;
      continue;
    }

    // 5. Italic *...* (requires non-space boundaries and skips inner inline code & math spans)
    if (depth < MAX_INLINE_DEPTH && ch === "*" && input[i + 1] !== "*") {
      const nextChar = input[i + 1];
      const lineKey = getLineKey(input, i);
      if (
        nextChar &&
        !/\s/.test(nextChar) &&
        nextChar !== "\n" &&
        !scanState.noItalicCloseLines.has(lineKey)
      ) {
        let closeIdx = -1;
        for (let j = i + 1; j < len; ) {
          if (input[j] === "\n") break;
          const skipped = skipProtectedInlineSpan(input, j, scanState);
          if (skipped > j) {
            j = skipped;
            continue;
          }
          if (input[j] === "*") {
            if (input[j + 1] === "*") {
              j += 2;
              continue;
            }
            if (j > i + 1 && !/\s/.test(input[j - 1])) {
              closeIdx = j;
              break;
            }
          }
          j += 1;
        }
        if (closeIdx > i + 1) {
          const inner = input.slice(i + 1, closeIdx);
          nodes.push({ type: "italic", children: parseInlineNodes(inner, depth + 1) });
          i = closeIdx + 1;
          continue;
        }
        scanState.noItalicCloseLines.add(lineKey);
      }
      pushText(nodes, ch);
      i += 1;
      continue;
    }

    // 5.5 Markdown inline image ![alt](src)
    if (ch === "!" && input[i + 1] === "[") {
      const closeBracket = findMatchingBracketEnd(input, i + 1);
      if (closeBracket >= i + 2 && input[closeBracket + 1] === "(") {
        const closeParen = findMatchingParenEnd(input, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const alt = input.slice(i + 2, closeBracket).trim();
          const rawSrc = input.slice(closeBracket + 2, closeParen).trim();
          const safeSrc = sanitizeSafeImageSrc(rawSrc);
          if (safeSrc) {
            nodes.push({ type: "image", alt, src: safeSrc });
          } else {
            const localRef = parseLocalFileRef(rawSrc, alt) || parseRelativeImageRef(rawSrc, alt);
            if (localRef) {
              nodes.push({
                type: "local_file_ref",
                ...localRef,
                mediaKind: localRef.mediaKind === "file" ? "image" : localRef.mediaKind,
              });
            } else {
              pushText(nodes, alt || "[图片]");
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
      pushText(nodes, ch);
      i += 1;
      continue;
    }

    // 6. Markdown link [label](href)
    if (ch === "[") {
      const closeBracket = findMatchingBracketEnd(input, i);
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const closeParen = findMatchingParenEnd(input, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label = input.slice(i + 1, closeBracket);
          const rawHref = input.slice(closeBracket + 2, closeParen).trim();
          const safeHref = sanitizeSafeMarkdownLinkHref(rawHref);
          if (safeHref) {
            nodes.push({ type: "link", label, href: safeHref });
          } else if (
            rawHref.startsWith("#") &&
            rawHref.length > 1 &&
            !/[\s\u0000-\u001f\u007f]/.test(rawHref)
          ) {
            const decodedAnchor = safeDecodeUriLoose(rawHref.slice(1)).trim();
            if (decodedAnchor) {
              nodes.push({ type: "anchor_link", label, anchor: decodedAnchor });
            } else {
              pushText(nodes, label);
            }
          } else {
            const localRef = parseLocalFileRef(rawHref, label);
            if (localRef) {
              nodes.push({ type: "local_file_ref", ...localRef });
            } else {
              // Unsafe protocol (javascript:, data:, vbscript:, etc.) downgraded to inert text
              pushText(nodes, label);
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
      pushText(nodes, ch);
      i += 1;
      continue;
    }

    // 7. Bare http:// or https:// URL
    if (
      (ch === "h" || ch === "H") &&
      (input.slice(i, i + 8).toLowerCase() === "https://" ||
        input.slice(i, i + 7).toLowerCase() === "http://")
    ) {
      let end = i;
      while (end < len && !isUrlBoundaryStopChar(input[end])) {
        end += 1;
      }
      const rawCandidate = input.slice(i, end);
      const trimmedCandidate = trimBareUrlCandidate(rawCandidate);
      const safeHref = sanitizeSafeHref(trimmedCandidate);
      if (safeHref) {
        nodes.push({ type: "link", label: safeHref, href: safeHref });
        i += trimmedCandidate.length;
        continue;
      }
    }

    // 7.5 Bare desktop file:// URL -> safe read-only decoded local path chip (never executable href)
    if (
      (ch === "f" || ch === "F") &&
      (i === 0 || !/[A-Za-z0-9_]/.test(input[i - 1])) &&
      input.slice(i, i + 7).toLowerCase() === "file://"
    ) {
      let end = i;
      while (end < len && !isLocalFileUrlStopChar(input[end])) {
        end += 1;
      }
      const rawCandidate = input.slice(i, end);
      const trimmedCandidate = trimBareUrlCandidate(rawCandidate);
      const localRef = parseLocalFileRef(trimmedCandidate);
      if (localRef) {
        nodes.push({ type: "local_file_ref", ...localRef });
        i += trimmedCandidate.length;
        continue;
      }
    }

    // 8. Plain text char
    pushText(nodes, ch);
    i += 1;
  }

  return nodes;
}

const FENCE_OPEN_RE = /^\s*(`{3,})([^\n`]*)$/;
const MATH_DOLLAR_SINGLE_RE = /^\s*\$\$(.+?)\$\$\s*$/;
const MATH_DOLLAR_OPEN_RE = /^\s*\$\$(.*)$/;
const MATH_BRACKET_SINGLE_RE = /^\s*\\\[(.+?)\\\]\s*$/;
const MATH_BRACKET_OPEN_RE = /^\s*\\\[(.*)$/;
// Linear-time zero-backtracking horizontal rule matcher (no overlapping whitespace quantifiers)
const HR_RE = /^[ \t]*(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const UL_ITEM_RE = /^([ \t]*)[-*+]\s+(.+)$/;
const OL_ITEM_RE = /^([ \t]*)(\d+)\.\s+(.+)$/;
const TASK_LIST_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_SEP_MULTI_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const TABLE_SEP_SINGLE_RE = /^\s*\|\s*:?-{2,}:?\s*\|\s*$/;

function computeListIndentLevel(leadingWhitespace: string): number {
  let spaces = 0;
  for (let i = 0; i < leadingWhitespace.length; i++) {
    spaces += leadingWhitespace[i] === "\t" ? 4 : 1;
  }
  return Math.min(4, Math.floor(spaces / 2));
}

function isTableSeparatorLine(line: string): boolean {
  return TABLE_SEP_MULTI_RE.test(line) || TABLE_SEP_SINGLE_RE.test(line);
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  const scanState = createInlineScanState();
  let buf = "";
  for (let i = 0; i < trimmed.length; ) {
    const skipped = skipProtectedInlineSpan(trimmed, i, scanState);
    if (skipped > i) {
      buf += trimmed.slice(i, skipped);
      i = skipped;
      continue;
    }
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      buf += "|";
      i += 2;
      continue;
    }
    if (trimmed[i] === "|") {
      cells.push(buf.trim());
      buf = "";
      i += 1;
      continue;
    }
    buf += trimmed[i];
    i += 1;
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableAlignments(sepLine: string, colCount: number): TableAlign[] {
  const raw = splitTableCells(sepLine);
  const aligns: TableAlign[] = [];
  for (let i = 0; i < colCount; i++) {
    const cell = (raw[i] || "").trim();
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) aligns.push("center");
    else if (endsColon) aligns.push("right");
    else if (startsColon) aligns.push("left");
    else aligns.push(null);
  }
  return aligns;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx];
  const sepLine = lines[idx + 1];
  if (!headerLine.includes("|")) return false;
  if (!isTableSeparatorLine(sepLine)) return false;
  return splitTableCells(headerLine).length > 0;
}

function tryMatchMathBlock(
  lines: string[],
  idx: number
): { content: string; nextIdx: number } | null {
  const line = lines[idx];

  const singleDollar = MATH_DOLLAR_SINGLE_RE.exec(line);
  if (singleDollar) {
    const inner = singleDollar[1].trim();
    if (inner && !inner.includes("$$")) {
      return { content: inner, nextIdx: idx + 1 };
    }
  }

  const openDollar = MATH_DOLLAR_OPEN_RE.exec(line);
  if (openDollar) {
    const trailing = openDollar[1].trim();
    if (!trailing.includes("$$")) {
      const bodyLines: string[] = [];
      if (trailing) bodyLines.push(trailing);
      for (let j = idx + 1; j < lines.length; j++) {
        const cur = lines[j];
        // Never swallow fenced code blocks into an unclosed $$ math block
        if (FENCE_OPEN_RE.test(cur)) {
          return null;
        }
        const closeMatch = /^(.*?)\$\$\s*$/.exec(cur);
        if (closeMatch) {
          if (closeMatch[1].trim()) bodyLines.push(closeMatch[1].trimEnd());
          const content = bodyLines.join("\n").trim();
          if (content) {
            return { content, nextIdx: j + 1 };
          }
          return null;
        }
        bodyLines.push(cur);
      }
    }
  }

  const singleBracket = MATH_BRACKET_SINGLE_RE.exec(line);
  if (singleBracket) {
    const inner = singleBracket[1].trim();
    if (inner && !inner.includes("\\]")) {
      return { content: inner, nextIdx: idx + 1 };
    }
  }

  const openBracket = MATH_BRACKET_OPEN_RE.exec(line);
  if (openBracket) {
    const trailing = openBracket[1].trim();
    if (!trailing.includes("\\]")) {
      const bodyLines: string[] = [];
      if (trailing) bodyLines.push(trailing);
      for (let j = idx + 1; j < lines.length; j++) {
        const cur = lines[j];
        if (FENCE_OPEN_RE.test(cur)) {
          return null;
        }
        const closeMatch = /^(.*?)\\\]\s*$/.exec(cur);
        if (closeMatch) {
          if (closeMatch[1].trim()) bodyLines.push(closeMatch[1].trimEnd());
          const content = bodyLines.join("\n").trim();
          if (content) {
            return { content, nextIdx: j + 1 };
          }
          return null;
        }
        bodyLines.push(cur);
      }
    }
  }

  return null;
}

function isBlockBoundaryStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (tryMatchMathBlock(lines, idx) !== null) return true;
  if (HR_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (UL_ITEM_RE.test(line)) return true;
  if (OL_ITEM_RE.test(line)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

export function parseMarkdown(raw: string): MarkdownBlock[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block ```lang ... ```
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const fenceLen = fenceOpen[1].length;
      const lang = fenceOpen[2].trim().split(/\s+/)[0] || "";
      const closeRe = new RegExp(`^\\s*\`{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && closeRe.test(lines[i])) {
        i += 1;
      }
      blocks.push({
        type: "code",
        lang,
        content: codeLines.join("\n"),
      });
      continue;
    }

    // 1.5 Display math block ($$ ... $$ or \[ ... \])
    const mathBlock = tryMatchMathBlock(lines, i);
    if (mathBlock) {
      blocks.push({
        type: "math_block",
        content: mathBlock.content,
      });
      i = mathBlock.nextIdx;
      continue;
    }

    // 1.7 Horizontal rule (--- / *** / ___)
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 2. Heading (# ~ ######)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: "heading",
        level,
        children: parseInlineNodes(headingMatch[2].trim()),
      });
      i += 1;
      continue;
    }

    // 3. Blockquote (> ...)
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i]);
        if (!qm) break;
        quoteLines.push(qm[1]);
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        children: parseInlineNodes(quoteLines.join("\n"), 0, {
          allowStandaloneDisplayMath: true,
        }),
      });
      continue;
    }

    // 4. Table
    if (isTableStart(lines, i)) {
      const headerCells = splitTableCells(lines[i]);
      const colCount = headerCells.length;
      const alignments = parseTableAlignments(lines[i + 1], colCount);
      const headers = headerCells.map((c) => parseInlineNodes(c));
      i += 2;
      const rows: InlineNode[][][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (FENCE_OPEN_RE.test(rowLine) || HEADING_RE.test(rowLine)) break;
        const rawCells = splitTableCells(rowLine);
        const row: InlineNode[][] = [];
        for (let c = 0; c < colCount; c++) {
          row.push(parseInlineNodes(rawCells[c] ?? ""));
        }
        rows.push(row);
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // 5. Unordered list (- / * / +) with optional indent level & GFM task checkbox
    if (UL_ITEM_RE.test(line)) {
      const items: InlineNode[][] = [];
      const meta: MarkdownListItemMeta[] = [];
      let hasMeta = false;
      while (i < lines.length) {
        if (HR_RE.test(lines[i])) break;
        const um = UL_ITEM_RE.exec(lines[i]);
        if (!um) break;
        const indent = computeListIndentLevel(um[1]);
        let itemText = um[2].trim();
        let checked: boolean | undefined;
        const taskMatch = TASK_LIST_PREFIX_RE.exec(itemText);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === "x";
          itemText = taskMatch[2];
        }
        if (indent > 0 || checked !== undefined) hasMeta = true;
        meta.push(checked !== undefined ? { indent, checked } : { indent });
        items.push(parseInlineNodes(itemText));
        i += 1;
      }
      blocks.push(
        hasMeta
          ? { type: "list", ordered: false, start: 1, items, itemMeta: meta }
          : { type: "list", ordered: false, start: 1, items }
      );
      continue;
    }

    // 6. Ordered list (1. / 2. ...) with optional indent level
    const olFirst = OL_ITEM_RE.exec(line);
    if (olFirst) {
      const start = Math.max(1, Number(olFirst[2]) || 1);
      const items: InlineNode[][] = [];
      const meta: MarkdownListItemMeta[] = [];
      let hasMeta = false;
      while (i < lines.length) {
        const om = OL_ITEM_RE.exec(lines[i]);
        if (!om) break;
        const indent = computeListIndentLevel(om[1]);
        if (indent > 0) hasMeta = true;
        meta.push({ indent });
        items.push(parseInlineNodes(om[3].trim()));
        i += 1;
      }
      blocks.push(
        hasMeta
          ? { type: "list", ordered: true, start, items, itemMeta: meta }
          : { type: "list", ordered: true, start, items }
      );
      continue;
    }

    // 7. Paragraph (preserves single soft line breaks within paragraph)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundaryStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({
      type: "paragraph",
      children: parseInlineNodes(paraLines.join("\n")),
    });
  }

  return blocks;
}
