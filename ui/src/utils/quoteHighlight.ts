import type { CleanMessageView } from "../api/types.ts";

export interface QuoteHighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ActiveQuoteHighlight {
  msgId: string;
  nonce: number;
  rects: QuoteHighlightRect[];
}

export interface TextSpanMatch {
  startNodeIndex: number;
  startOffset: number;
  endNodeIndex: number;
  endOffset: number;
}

export interface RawClientRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface MeasuredQuoteHighlight {
  rects: QuoteHighlightRect[];
  targetScrollTop: number;
}

interface CompactCharRef {
  nodeIndex: number;
  offset: number;
  codeUnitLen: number;
}

const ZERO_WIDTH_RE = /^[\u200B-\u200D\uFEFF]$/;
const WHITESPACE_RE = /^[\s\u00A0\u3000]$/;

function normalizeMatchChar(ch: string): string {
  switch (ch) {
    case "“":
    case "”":
      return '"';
    case "‘":
    case "’":
      return "'";
    case "（":
      return "(";
    case "）":
      return ")";
    case "：":
      return ":";
    case "，":
      return ",";
    case "；":
      return ";";
    case "！":
      return "!";
    case "？":
      return "?";
    case "—":
    case "–":
      return "-";
    default:
      return ch.toLowerCase();
  }
}

function stripTrailingEllipsis(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/(?:…|\.{3,})\s*$/, "")
    .trim();
}

function buildCompactQuery(raw: string): string {
  const cleaned = stripTrailingEllipsis(raw);
  if (!cleaned) return "";
  let out = "";
  for (const ch of cleaned) {
    if (ZERO_WIDTH_RE.test(ch) || WHITESPACE_RE.test(ch)) continue;
    out += normalizeMatchChar(ch);
  }
  return out;
}

/**
 * Maps DOM text segments to a whitespace-stripped, punctuation-normalized search corpus
 * while preserving exact UTF-16 (nodeIndex, offset) coordinates for DOM Range construction.
 */
function buildCompactCorpus(segments: string[]): {
  compact: string;
  refs: CompactCharRef[];
} {
  let compact = "";
  const refs: CompactCharRef[] = [];

  for (let nodeIndex = 0; nodeIndex < segments.length; nodeIndex++) {
    const seg = segments[nodeIndex];
    if (!seg) continue;
    let offset = 0;
    while (offset < seg.length) {
      const cp = seg.codePointAt(offset);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      const step = ch.length;
      if (!ZERO_WIDTH_RE.test(ch) && !WHITESPACE_RE.test(ch)) {
        const norm = normalizeMatchChar(ch);
        for (let k = 0; k < norm.length; k++) {
          compact += norm[k];
          refs.push({ nodeIndex, offset, codeUnitLen: step });
        }
      }
      offset += step;
    }
  }

  return { compact, refs };
}

function spanFromCompactRange(
  refs: CompactCharRef[],
  startIdx: number,
  endExclusive: number
): TextSpanMatch | null {
  if (startIdx < 0 || endExclusive <= startIdx || endExclusive > refs.length) {
    return null;
  }
  const first = refs[startIdx];
  const last = refs[endExclusive - 1];
  return {
    startNodeIndex: first.nodeIndex,
    startOffset: first.offset,
    endNodeIndex: last.nodeIndex,
    endOffset: last.offset + last.codeUnitLen,
  };
}

/**
 * Locates a quoted excerpt inside an ordered list of DOM text-node strings.
 * Tolerates cross-element Markdown tags (`<code>`, `<strong>`, `<li>`, `<p>`),
 * whitespace/newline differences, and ellipsis truncation (`…` / `...`).
 */
export function findTextSpanInNormalizedSegments(
  segments: string[],
  queryText: string
): TextSpanMatch | null {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  if (typeof queryText !== "string" || !queryText.trim()) return null;

  const { compact, refs } = buildCompactCorpus(segments);
  if (!compact || refs.length === 0) return null;

  const compactQuery = buildCompactQuery(queryText);
  if (!compactQuery) return null;

  // L1: Full compact substring match
  const exactIdx = compact.indexOf(compactQuery);
  if (exactIdx >= 0) {
    return spanFromCompactRange(refs, exactIdx, exactIdx + compactQuery.length);
  }

  // L2: Head + tail anchor clamp (handles minor inline decoration differences or truncated middle)
  if (compactQuery.length >= 20) {
    const headLens = [32, 20, 12].filter((n) => n < compactQuery.length);
    for (const headLen of headLens) {
      const head = compactQuery.slice(0, headLen);
      const startIdx = compact.indexOf(head);
      if (startIdx < 0) continue;

      const tailLens = [24, 14, 8].filter((n) => n < compactQuery.length);
      const maxWindow = Math.min(
        compact.length,
        startIdx + Math.ceil(compactQuery.length * 1.65) + 96
      );
      for (const tailLen of tailLens) {
        const tail = compactQuery.slice(compactQuery.length - tailLen);
        const searchFrom = Math.min(maxWindow, startIdx + Math.max(1, headLen - 2));
        const tailIdx = compact.indexOf(tail, searchFrom);
        if (tailIdx >= startIdx && tailIdx + tailLen <= maxWindow) {
          return spanFromCompactRange(refs, startIdx, tailIdx + tailLen);
        }
      }

      // If tail didn't match (e.g., user quoted across a skipped element), highlight the longest matching prefix
      let endIdx = startIdx + headLen;
      let qCursor = headLen;
      while (
        endIdx < compact.length &&
        qCursor < compactQuery.length &&
        compact[endIdx] === compactQuery[qCursor]
      ) {
        endIdx += 1;
        qCursor += 1;
      }
      return spanFromCompactRange(refs, startIdx, endIdx);
    }
  }

  // L3: Multi-line distinctive anchor match (first and last non-trivial lines)
  const rawLines = stripTrailingEllipsis(queryText)
    .split(/\r?\n+/)
    .map((l) => buildCompactQuery(l))
    .filter((l) => l.length >= 6);
  if (rawLines.length > 0) {
    const firstLine = rawLines[0];
    const firstIdx = compact.indexOf(firstLine);
    if (firstIdx >= 0) {
      if (rawLines.length > 1) {
        const lastLine = rawLines[rawLines.length - 1];
        const maxWindow = Math.min(
          compact.length,
          firstIdx + Math.ceil(compactQuery.length * 1.8) + 120
        );
        const lastIdx = compact.indexOf(lastLine, firstIdx + firstLine.length);
        if (lastIdx >= firstIdx && lastIdx + lastLine.length <= maxWindow) {
          return spanFromCompactRange(refs, firstIdx, lastIdx + lastLine.length);
        }
      }
      return spanFromCompactRange(refs, firstIdx, firstIdx + firstLine.length);
    }

    // Try longest distinctive line if first line was stripped or altered
    const sortedLines = [...rawLines].sort((a, b) => b.length - a.length);
    for (const line of sortedLines) {
      const idx = compact.indexOf(line);
      if (idx >= 0) {
        return spanFromCompactRange(refs, idx, idx + line.length);
      }
    }
  }

  // L4: Progressive prefix fallback (minimum 8 normalized chars to avoid false-positive noise)
  for (const prefixLen of [48, 28, 16, 10, 8]) {
    if (compactQuery.length <= prefixLen) continue;
    const prefix = compactQuery.slice(0, prefixLen);
    const idx = compact.indexOf(prefix);
    if (idx >= 0) {
      let endIdx = idx + prefixLen;
      let qCursor = prefixLen;
      while (
        endIdx < compact.length &&
        qCursor < compactQuery.length &&
        compact[endIdx] === compactQuery[qCursor]
      ) {
        endIdx += 1;
        qCursor += 1;
      }
      return spanFromCompactRange(refs, idx, endIdx);
    }
  }

  return null;
}

/**
 * Merges fragmented `Range.getClientRects()` boxes into clean per-line highlight bars
 * relative to the quote root container, strictly clamped inside `[0, rootWidth]`.
 */
export function mergeClientRectsByLine(
  clientRects: RawClientRect[],
  rootRect: { left: number; top: number; width: number; height: number },
  maxBars = 36
): QuoteHighlightRect[] {
  if (!Array.isArray(clientRects) || clientRects.length === 0) return [];
  const rootW = Math.max(0, rootRect.width);
  const rootH = Math.max(0, rootRect.height);
  if (rootW < 2 || rootH < 2) return [];

  const rel = clientRects
    .filter((r) => Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0.8 && r.height > 2)
    .map((r) => {
      const left = Math.max(0, r.left - rootRect.left);
      const top = Math.max(0, r.top - rootRect.top);
      const right = Math.min(rootW, r.right - rootRect.left);
      const bottom = Math.min(rootH, r.bottom - rootRect.top);
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    })
    .filter((r) => r.width > 0.8 && r.height > 2);

  if (rel.length === 0) return [];

  // Drop giant block-container wrappers that enclose multiple finer line rects
  const filtered = rel.filter((candidate, idx) => {
    if (candidate.height < 46) return true;
    const enclosedCount = rel.reduce((acc, other, j) => {
      if (j === idx) return acc;
      if (
        other.top >= candidate.top - 2 &&
        other.bottom <= candidate.bottom + 2 &&
        other.height < candidate.height * 0.72
      ) {
        return acc + 1;
      }
      return acc;
    }, 0);
    return enclosedCount < 2;
  });

  const sorted = [...filtered].sort((a, b) => (Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left));

  const merged: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const prevH = prev.bottom - prev.top;
      const curH = r.bottom - r.top;
      const prevMidY = (prev.top + prev.bottom) / 2;
      const curMidY = (r.top + r.bottom) / 2;
      const sameLine = Math.abs(prevMidY - curMidY) <= Math.max(8, Math.min(prevH, curH) * 0.58);
      const closeHoriz = r.left <= prev.right + 18 && r.right >= prev.left - 18;
      if (sameLine && closeHoriz) {
        prev.left = Math.min(prev.left, r.left);
        prev.top = Math.min(prev.top, r.top);
        prev.right = Math.max(prev.right, r.right);
        prev.bottom = Math.max(prev.bottom, r.bottom);
        continue;
      }
    }
    merged.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }

  return merged.slice(0, maxBars).map((b) => {
    const padX = 3;
    const padY = 1;
    const left = Math.max(0, b.left - padX);
    const top = Math.max(0, b.top - padY);
    const right = Math.min(rootW, b.right + padX);
    const bottom = Math.min(rootH, b.bottom + padY);
    return {
      left: Math.round(left * 10) / 10,
      top: Math.round(top * 10) / 10,
      width: Math.max(2, Math.round((right - left) * 10) / 10),
      height: Math.max(4, Math.round((bottom - top) * 10) / 10),
    };
  });
}

/**
 * Computes an accurate target scrollTop inside the chat scroll container so the matched excerpt
 * lands comfortably below the floating glass header and above the bottom composer.
 */
export function computeScrollTopForQuoteBand(params: {
  containerTop: number;
  containerHeight: number;
  containerScrollTop: number;
  containerScrollHeight: number;
  bandTopViewport: number;
  bandBottomViewport: number;
  topSafeInset?: number;
  bottomSafeInset?: number;
}): number {
  const {
    containerTop,
    containerHeight,
    containerScrollTop,
    containerScrollHeight,
    bandTopViewport,
    bandBottomViewport,
    topSafeInset = 82,
    bottomSafeInset = 104,
  } = params;

  const absTop = containerScrollTop + (bandTopViewport - containerTop);
  const absBottom = containerScrollTop + (bandBottomViewport - containerTop);
  const bandHeight = Math.max(16, absBottom - absTop);
  const usableHeight = Math.max(120, containerHeight - topSafeInset - bottomSafeInset);

  let desiredTop: number;
  if (bandHeight <= usableHeight * 0.72) {
    const bandCenter = absTop + bandHeight / 2;
    desiredTop = bandCenter - (topSafeInset + usableHeight * 0.44);
  } else {
    desiredTop = absTop - (topSafeInset + 18);
  }

  const maxScroll = Math.max(0, containerScrollHeight - containerHeight);
  return Math.max(0, Math.min(maxScroll, Math.round(desiredTop)));
}

function stripMarkdownDecorationsForMatch(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/g, "$1");
}

/**
 * Fallback resolver for quote cards without an explicit `msg_id` (e.g. Codex `<response-annotations>`):
 * scans backward from `sourceMsgId` for the nearest preceding message containing the quoted snippet.
 */
export function findQuoteFallbackMessageId(
  messages: CleanMessageView[],
  sourceMsgId: string,
  quoteText: string
): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const compactQuery = buildCompactQuery(stripMarkdownDecorationsForMatch(quoteText));
  if (compactQuery.length < 4) return null;

  const sourceIdx = messages.findIndex((m) => m.msg_id === sourceMsgId);
  const startIdx = sourceIdx > 0 ? sourceIdx - 1 : messages.length - 1;
  const anchor = compactQuery.length > 36 ? compactQuery.slice(0, 36) : compactQuery;

  for (let i = startIdx; i >= 0; i--) {
    const candidate = messages[i];
    if (!candidate || candidate.msg_id === sourceMsgId || !candidate.body) continue;
    const compactBody = buildCompactQuery(stripMarkdownDecorationsForMatch(candidate.body));
    if (!compactBody) continue;
    if (compactBody.includes(compactQuery) || (anchor.length >= 10 && compactBody.includes(anchor))) {
      return candidate.msg_id;
    }
  }
  return null;
}

function isIgnoredHighlightAncestor(node: Node, stopRoot: HTMLElement): boolean {
  let cur: Node | null = node.parentNode;
  while (cur && cur !== stopRoot) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      const tag = el.tagName;
      if (tag === "BUTTON" || tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
        return true;
      }
      if (
        el.getAttribute("aria-hidden") === "true" ||
        el.getAttribute("data-quote-highlight-ignore") === "1"
      ) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

/**
 * Measures the exact per-line overlay rectangles and target scrollTop for a quoted excerpt
 * inside a rendered message bubble without mutating any React-owned DOM nodes.
 */
export function measureQuoteHighlightInBubble(
  bubbleEl: HTMLElement,
  quoteText: string,
  scrollContainer: HTMLElement
): MeasuredQuoteHighlight | null {
  if (!bubbleEl || !scrollContainer || !quoteText.trim()) return null;
  const quoteRoot =
    bubbleEl.querySelector<HTMLElement>('[data-msg-quote-root="1"]') ?? null;
  if (!quoteRoot) return null;

  const textNodes: Text[] = [];
  const segments: string[] = [];
  const walker = document.createTreeWalker(quoteRoot, NodeFilter.SHOW_TEXT);
  let cur = walker.nextNode();
  while (cur) {
    const textNode = cur as Text;
    const val = textNode.nodeValue || "";
    if (val.length > 0 && !isIgnoredHighlightAncestor(textNode, quoteRoot)) {
      textNodes.push(textNode);
      segments.push(val);
    }
    cur = walker.nextNode();
  }

  if (textNodes.length === 0) return null;
  const match = findTextSpanInNormalizedSegments(segments, quoteText);
  if (!match) return null;

  const startNode = textNodes[match.startNodeIndex];
  const endNode = textNodes[match.endNodeIndex];
  if (!startNode || !endNode) return null;

  const safeStartOffset = Math.max(0, Math.min(match.startOffset, startNode.length));
  const safeEndOffset = Math.max(0, Math.min(match.endOffset, endNode.length));

  const range = document.createRange();
  try {
    range.setStart(startNode, safeStartOffset);
    range.setEnd(endNode, safeEndOffset);
  } catch {
    return null;
  }

  const domRects = Array.from(range.getClientRects()).map((r) => ({
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  }));
  const rootDomRect = quoteRoot.getBoundingClientRect();
  const rects = mergeClientRectsByLine(domRects, {
    left: rootDomRect.left,
    top: rootDomRect.top,
    width: rootDomRect.width,
    height: rootDomRect.height,
  });

  if (rects.length === 0) return null;

  const bandTopViewport = rootDomRect.top + rects[0].top;
  const lastRect = rects[rects.length - 1];
  const bandBottomViewport = rootDomRect.top + lastRect.top + lastRect.height;
  const containerRect = scrollContainer.getBoundingClientRect();
  const targetScrollTop = computeScrollTopForQuoteBand({
    containerTop: containerRect.top,
    containerHeight: containerRect.height,
    containerScrollTop: scrollContainer.scrollTop,
    containerScrollHeight: scrollContainer.scrollHeight,
    bandTopViewport,
    bandBottomViewport,
  });

  return { rects, targetScrollTop };
}
