import type { QuoteExcerptItem } from "../api/types.ts";

export const DEFAULT_QUOTE_EXCERPT_MAX_LEN = 420;
export const DEFAULT_QUOTE_EXCERPT_MAX_ITEMS = 12;
export const DEFAULT_QUOTE_COMMENT_MAX_LEN = 800;

/**
 * Truncates text by Unicode code points so surrogate pairs (emoji / CJK Extension B) are never split.
 */
function sliceCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return text;
  return chars.slice(0, maxCodePoints).join("");
}

/**
 * Normalizes a user-selected text excerpt:
 * - Unifies CRLF/CR line endings
 * - Collapses redundant spaces/tabs inside lines and trims each line
 * - Collapses consecutive blank lines into at most one blank line
 * - Safely truncates overlong text with an ellipsis ("…")
 */
export function normalizeQuoteExcerptText(
  raw: string | null | undefined,
  maxLen = DEFAULT_QUOTE_EXCERPT_MAX_LEN
): string {
  if (typeof raw !== "string") return "";
  const unified = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\r\n?/g, "\n");

  const lines = unified.split("\n").map((line) =>
    line.replace(/[ \t\f\v\u00A0]+/g, " ").trim()
  );

  // Drop leading/trailing blank lines and collapse consecutive blank lines to a single blank line
  const compacted: string[] = [];
  let prevBlank = true;
  for (const line of lines) {
    if (!line) {
      if (!prevBlank) {
        compacted.push("");
        prevBlank = true;
      }
      continue;
    }
    compacted.push(line);
    prevBlank = false;
  }
  while (compacted.length > 0 && compacted[compacted.length - 1] === "") {
    compacted.pop();
  }

  const normalized = compacted.join("\n").trim();
  if (!normalized) return "";

  const safeMax = Number.isFinite(maxLen) ? Math.floor(maxLen) : DEFAULT_QUOTE_EXCERPT_MAX_LEN;
  if (safeMax <= 0) return "";

  const chars = Array.from(normalized);
  if (chars.length <= safeMax) return normalized;
  if (safeMax === 1) return "…";

  const sliced = chars.slice(0, safeMax - 1).join("").trimEnd();
  return `${sliced}…`;
}

/**
 * Normalizes an optional user annotation attached to a single quote excerpt.
 */
export function normalizeQuoteCommentText(
  raw: string | null | undefined,
  maxLen = DEFAULT_QUOTE_COMMENT_MAX_LEN
): string {
  return normalizeQuoteExcerptText(raw, maxLen);
}

/**
 * Produces a compact single-line preview for mobile pills and composer chips.
 */
export function formatQuoteExcerptPreview(raw: string, maxChars = 14): string {
  const singleLine = normalizeQuoteExcerptText(raw, DEFAULT_QUOTE_EXCERPT_MAX_LEN)
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!singleLine) return "";
  const safeMax = Math.max(1, Math.floor(maxChars));
  const chars = Array.from(singleLine);
  if (chars.length <= safeMax) return singleLine;
  return `${sliceCodePoints(singleLine, safeMax).trimEnd()}…`;
}

export type QuoteExcerptInput = Omit<QuoteExcerptItem, "id"> & { id?: string };

/**
 * Adds a quote excerpt item to a conversation's selection list:
 * - Normalizes text and ignores empty text / missing msg_id
 * - Deduplicates by (msg_id + normalized text)
 * - Enforces maxItems limit (default 4)
 */
export function addQuoteExcerptItem(
  list: QuoteExcerptItem[],
  item: QuoteExcerptInput,
  maxItems = DEFAULT_QUOTE_EXCERPT_MAX_ITEMS
): QuoteExcerptItem[] {
  const safeList = Array.isArray(list) ? list : [];
  const safeMax = Math.max(1, Math.floor(maxItems));
  const msgId = typeof item?.msg_id === "string" ? item.msg_id.trim() : "";
  const cleanText = normalizeQuoteExcerptText(item?.text);
  if (!msgId || !cleanText) {
    return safeList;
  }

  const alreadyExists = safeList.some(
    (existing) =>
      existing.msg_id === msgId &&
      normalizeQuoteExcerptText(existing.text) === cleanText
  );
  if (alreadyExists) {
    return safeList;
  }

  if (safeList.length >= safeMax) {
    return safeList;
  }

  const senderTitle =
    typeof item.sender_title === "string" && item.sender_title.trim()
      ? item.sender_title.trim().replace(/[\r\n]+/g, " ")
      : "消息";
  const id =
    typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : `qe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const cleanComment = normalizeQuoteCommentText(item.comment);
  const nextItem: QuoteExcerptItem = {
    id,
    msg_id: msgId,
    sender_title: senderTitle,
    text: cleanText,
    ...(cleanComment ? { comment: cleanComment } : {}),
    ...(typeof item.is_owner === "boolean" ? { is_owner: item.is_owner } : {}),
  };

  return [...safeList, nextItem];
}

/**
 * Updates (or clears when blank) the per-excerpt annotation comment on a specific quote item.
 */
export function updateQuoteExcerptComment(
  list: QuoteExcerptItem[],
  excerptId: string,
  rawComment: string
): QuoteExcerptItem[] {
  if (!Array.isArray(list) || !excerptId) return list;
  const idx = list.findIndex((q) => q.id === excerptId);
  if (idx < 0) return list;
  const current = list[idx];
  const cleaned = rawComment.replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\r\n?/g, "\n");
  const capped = sliceCodePoints(cleaned, DEFAULT_QUOTE_COMMENT_MAX_LEN);
  const nextComment = capped.trim() ? capped : undefined;
  if ((current.comment ?? undefined) === nextComment) {
    return list;
  }
  const next = [...list];
  if (nextComment !== undefined) {
    next[idx] = { ...current, comment: nextComment };
  } else {
    const copy = { ...current };
    delete copy.comment;
    next[idx] = copy;
  }
  return next;
}

function formatSingleQuoteExcerptBlock(item: QuoteExcerptItem): string {
  const cleanText = normalizeQuoteExcerptText(item.text);
  if (!cleanText) return "";
  const sender =
    typeof item.sender_title === "string" && item.sender_title.trim()
      ? item.sender_title.trim().replace(/[\r\n]+/g, " ")
      : "消息";
  const lines = cleanText.split("\n");
  const formattedLines = lines.map((line, idx) => {
    if (idx === 0) {
      return `> 引用 ${sender}（片段）：${line}`;
    }
    return line ? `> ${line}` : ">";
  });
  const quotePart = formattedLines.join("\n");
  const cleanComment = normalizeQuoteCommentText(item.comment);
  if (!cleanComment) {
    return quotePart;
  }
  return `${quotePart}\n批注：${cleanComment}`;
}

/**
 * Formats selected quote excerpts (and their optional per-item annotations) into a clean
 * Markdown blockquote prefix understood clearly by AI agents and human readers alike.
 */
export function formatQuoteExcerptsPrefix(items: QuoteExcerptItem[]): string {
  if (!Array.isArray(items) || items.length === 0) return "";
  const blocks: string[] = [];
  let hasAnyComment = false;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const block = formatSingleQuoteExcerptBlock(item);
    if (block) {
      if (normalizeQuoteCommentText(item.comment)) hasAnyComment = true;
      blocks.push(block);
    }
  }
  return blocks.join(hasAnyComment ? "\n\n" : "\n");
}

/**
 * Strips the auto-prepended `> 引用 ...（片段）：...` prefix (and an optional leading single-line
 * `> 回复 ...：...` summary generated when combining a full-message reply with partial excerpts)
 * from a message body when rendering a bubble that already displays structured quote/reply cards,
 * preventing duplicate visual presentation while leaving unrelated user blockquotes intact.
 */
export function stripMatchingQuotePrefixFromBody(
  body: string,
  items: QuoteExcerptItem[],
  options?: { stripLeadingFullReplyLine?: boolean }
): string {
  if (typeof body !== "string" || !body) return body || "";
  if (!Array.isArray(items) || items.length === 0) return body;

  const normalizedBody = body.replace(/\r\n?/g, "\n");
  const leadingTrimmed = normalizedBody.replace(/^\s+/, "");
  if (!leadingTrimmed) return body;

  const tryStripQuotePrefix = (candidate: string): string | null => {
    const exactPrefix = formatQuoteExcerptsPrefix(items);
    if (exactPrefix) {
      if (candidate === exactPrefix) {
        return "";
      }
      if (candidate.startsWith(`${exactPrefix}\n`)) {
        return candidate.slice(exactPrefix.length).replace(/^\n+/, "");
      }
    }

    // Also tolerate blank lines between individual excerpt blocks (e.g. "\n\n" joined)
    const blocks = items
      .map((item) => formatSingleQuoteExcerptBlock(item))
      .filter(Boolean);
    if (blocks.length > 1) {
      let cursor = candidate;
      let matchedAll = true;
      for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        if (cursor === blk) {
          cursor = "";
        } else if (cursor.startsWith(`${blk}\n`)) {
          cursor = cursor.slice(blk.length).replace(/^\n+/, "");
        } else {
          matchedAll = false;
          break;
        }
      }
      if (matchedAll) {
        return cursor;
      }
    }

    return null;
  };

  const directStripped = tryStripQuotePrefix(leadingTrimmed);
  if (directStripped !== null) {
    return directStripped;
  }

  // When a full-message replyTarget was combined with partial quote excerpts from another message,
  // ChatView prepends a single `> 回复 <sender>：<snippet>` line immediately above the quote prefix.
  const firstNl = leadingTrimmed.indexOf("\n");
  if (firstNl > 0) {
    const firstLine = leadingTrimmed.slice(0, firstNl);
    if (/^>\s*回复\s+.+：/.test(firstLine)) {
      const afterFirstLine = leadingTrimmed.slice(firstNl + 1).replace(/^\n+/, "");
      const strippedAfterReply = tryStripQuotePrefix(afterFirstLine);
      if (strippedAfterReply !== null) {
        if (options?.stripLeadingFullReplyLine !== false) {
          return strippedAfterReply;
        }
        return strippedAfterReply ? `${firstLine}\n\n${strippedAfterReply}` : firstLine;
      }
    }
  }

  return body;
}

/**
 * Safely parses and validates `message.meta.quote_excerpts`, discarding malformed entries.
 */
export function extractQuoteExcerptsFromMeta(
  meta: Record<string, unknown> | undefined | null
): QuoteExcerptItem[] {
  if (!meta || typeof meta !== "object") return [];
  const raw = meta.quote_excerpts;
  if (!Array.isArray(raw) || raw.length === 0) return [];

  const result: QuoteExcerptItem[] = [];
  const seen = new Set<string>();
  const hardLimit = 16;

  for (let idx = 0; idx < raw.length; idx++) {
    if (result.length >= hardLimit) break;
    const entry = raw[idx];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const msgId = typeof rec.msg_id === "string" ? rec.msg_id.trim() : "";
    const rawText = typeof rec.text === "string" ? rec.text : "";
    const cleanText = normalizeQuoteExcerptText(rawText);
    if (!msgId || !cleanText) continue;

    const dedupeKey = `${msgId}\u0000${cleanText}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const senderTitle =
      typeof rec.sender_title === "string" && rec.sender_title.trim()
        ? rec.sender_title.trim().replace(/[\r\n]+/g, " ")
        : "消息";
    const id =
      typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : `qe_${idx}_${msgId}`;
    const cleanComment = normalizeQuoteCommentText(
      typeof rec.comment === "string" ? rec.comment : ""
    );

    result.push({
      id,
      msg_id: msgId,
      sender_title: senderTitle,
      text: cleanText,
      ...(cleanComment ? { comment: cleanComment } : {}),
      ...(typeof rec.is_owner === "boolean" ? { is_owner: rec.is_owner } : {}),
    });
  }

  return result;
}
