import type {
  CleanMessageView,
  MessageSearchGroup,
  MessageSearchHit,
} from "../api/types.ts";
import {
  isGenericOrRawTitle,
  isOwnerMessage,
  parseEntityCoordinates,
  resolveSafeMessageSenderTitle,
} from "./entityHelpers.ts";
import { extractQuoteExcerptsFromMeta } from "./quoteExcerpt.ts";

export const MAX_SEARCH_TOKENS = 6;
export const DEFAULT_SNIPPET_MAX_LEN = 88;
export const DEFAULT_LOCAL_SEARCH_MAX_HITS = 200;

export interface HighlightSegment {
  text: string;
  highlight: boolean;
}

export interface UnifiedMessageHit {
  msg_id: string;
  entity_id: string;
  body: string;
  snippet: string;
  sender_title: string;
  is_owner: boolean;
  created_at_ms: number;
  local_cursor_seq?: number | null;
  floor_number?: number | null;
  source: "remote" | "local";
}

export interface AggregatedEntitySearchGroup {
  entity_id: string;
  count: number;
  latest_at_ms: number;
  latest_hit: UnifiedMessageHit;
  hits: UnifiedMessageHit[];
}

export interface SearchLocalMessagesParams {
  query: string;
  messagesByEntity: Record<string, CleanMessageView[]>;
  entityIdFilter?: string;
  ownerPeerId?: string;
  selfUid?: string;
  ownerDisplayName?: string;
  resolveEntityTitle?: (entityId: string) => string;
  maxHits?: number;
}

export interface MergeMessageSearchHitsParams {
  query: string;
  remoteHits?: MessageSearchHit[];
  remoteGroups?: MessageSearchGroup[];
  localHits?: UnifiedMessageHit[];
  ownerPeerId?: string;
  selfUid?: string;
  ownerDisplayName?: string;
  resolveEntityTitle?: (entityId: string) => string;
}

export interface MergedMessageSearchResult {
  totalHits: number;
  groups: AggregatedEntitySearchGroup[];
}

/**
 * Splits a raw search query on whitespace, removes empties, deduplicates in order,
 * lowercases each term, and caps at 6 tokens.
 */
export function tokenizeSearchQuery(rawQuery: string): string[] {
  if (typeof rawQuery !== "string") return [];
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/\s+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const token = part.trim().toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_SEARCH_TOKENS) break;
  }
  return out;
}

/**
 * Case-insensitive substring check verifying all tokens appear in `text`.
 * Pure string matching avoids RegExp metacharacter pitfalls (`.*+?()[]`).
 */
export function matchesAllTokens(text: string, tokens: string[]): boolean {
  if (typeof text !== "string" || !text) return false;
  if (!Array.isArray(tokens) || tokens.length === 0) return false;
  const lower = text.toLowerCase();
  let hasEffectiveToken = false;
  for (const raw of tokens) {
    if (typeof raw !== "string") continue;
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    hasEffectiveToken = true;
    if (!lower.includes(token)) return false;
  }
  return hasEffectiveToken;
}

/**
 * Collapses newlines and consecutive whitespace into single spaces.
 */
function collapseWhitespace(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim();
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Adjusts UTF-16 slice boundaries so surrogate pairs (emoji / supplementary CJK) are never split.
 */
function safeSliceRange(text: string, start: number, end: number): string {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  if (s > 0 && s < text.length && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
    s += 1;
  }
  if (e > s && e < text.length && isHighSurrogate(text.charCodeAt(e - 1)) && isLowSurrogate(text.charCodeAt(e))) {
    e -= 1;
  }
  return text.slice(s, e);
}

/**
 * Builds a lowercased copy together with a mapping from lowercased UTF-16 index back to
 * original UTF-16 index. Handles rare Unicode characters whose lowercased form changes length.
 */
function buildLowerIndexMap(text: string): { lower: string; toOrigStart: number[]; toOrigEnd: number[] } {
  const fastLower = text.toLowerCase();
  if (fastLower.length === text.length) {
    const toOrigStart = new Array<number>(text.length);
    const toOrigEnd = new Array<number>(text.length);
    for (let i = 0; i < text.length; i++) {
      toOrigStart[i] = i;
      toOrigEnd[i] = i + 1;
    }
    return { lower: fastLower, toOrigStart, toOrigEnd };
  }

  let lower = "";
  const toOrigStart: number[] = [];
  const toOrigEnd: number[] = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    const lowCh = ch.toLowerCase();
    for (let j = 0; j < lowCh.length; j++) {
      toOrigStart.push(i);
      toOrigEnd.push(i + step);
    }
    lower += lowCh;
    i += step;
  }
  return { lower, toOrigStart, toOrigEnd };
}

interface MatchSpan {
  start: number;
  end: number;
}

function findMergedMatchSpans(text: string, tokens: string[]): MatchSpan[] {
  if (!text || tokens.length === 0) return [];
  const { lower, toOrigStart, toOrigEnd } = buildLowerIndexMap(text);
  const rawSpans: MatchSpan[] = [];

  for (const token of tokens) {
    if (!token) continue;
    let searchFrom = 0;
    while (searchFrom <= lower.length - token.length) {
      const idx = lower.indexOf(token, searchFrom);
      if (idx === -1) break;
      const endLowerIdx = idx + token.length - 1;
      const origStart = toOrigStart[idx];
      const origEnd = toOrigEnd[endLowerIdx];
      if (origStart !== undefined && origEnd !== undefined && origEnd > origStart) {
        rawSpans.push({ start: origStart, end: origEnd });
      }
      searchFrom = idx + Math.max(1, token.length);
    }
  }

  if (rawSpans.length === 0) return [];
  rawSpans.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));

  const merged: MatchSpan[] = [rawSpans[0]];
  for (let i = 1; i < rawSpans.length; i++) {
    const cur = rawSpans[i];
    const prev = merged[merged.length - 1];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) {
        prev.end = cur.end;
      }
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/**
 * Collapses whitespace, smartly crops long text around the first matched keyword
 * (preserving ~18 chars of leading context with "…" ellipsis so the match stays visible),
 * and splits the resulting snippet into contiguous `{ text, highlight }` segments
 * with zero dropped characters and zero HTML injection.
 */
export function buildHighlightSegments(
  text: string,
  rawQuery: string,
  maxLen = DEFAULT_SNIPPET_MAX_LEN
): HighlightSegment[] {
  const normalized = collapseWhitespace(text);
  if (!normalized) return [];

  const tokens = tokenizeSearchQuery(rawQuery);
  const safeMaxLen =
    Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : DEFAULT_SNIPPET_MAX_LEN;

  let excerpt = normalized;
  if (normalized.length > safeMaxLen) {
    if (safeMaxLen === 1) {
      excerpt = "…";
    } else {
      const fullSpans = findMergedMatchSpans(normalized, tokens);
      const firstSpan = fullSpans[0] ?? null;

      if (!firstSpan) {
        const sliced = safeSliceRange(normalized, 0, safeMaxLen - 1).trimEnd();
        excerpt = `${sliced}…`;
      } else {
        const matchLen = firstSpan.end - firstSpan.start;
        const availableForContext = Math.max(0, safeMaxLen - Math.min(matchLen, safeMaxLen) - 2);
        const leadContext = Math.min(18, Math.floor(availableForContext / 2));

        let start = Math.max(0, firstSpan.start - leadContext);
        const hasPrefix = start > 0;
        const prefixCost = hasPrefix ? 1 : 0;

        const remainingFromStart = normalized.length - start;
        let hasSuffix = false;
        let end = normalized.length;

        if (prefixCost + remainingFromStart > safeMaxLen) {
          hasSuffix = true;
          const contentBudget = Math.max(1, safeMaxLen - prefixCost - 1);
          end = Math.min(normalized.length, start + contentBudget);
          // Guarantee at least the start of the matched keyword appears inside the excerpt
          if (firstSpan.start >= end) {
            start = firstSpan.start;
            end = Math.min(normalized.length, start + Math.max(1, safeMaxLen - (start > 0 ? 1 : 0) - 1));
          }
        }

        const effectiveHasPrefix = start > 0;
        const effectiveHasSuffix = end < normalized.length && (hasSuffix || end < normalized.length);
        let core = safeSliceRange(normalized, start, end);
        if (effectiveHasPrefix) {
          core = core.trimStart();
        }
        if (effectiveHasSuffix) {
          core = core.trimEnd();
        }
        excerpt = `${effectiveHasPrefix ? "…" : ""}${core}${effectiveHasSuffix ? "…" : ""}`;
      }
    }
  }

  if (tokens.length === 0) {
    return [{ text: excerpt, highlight: false }];
  }

  const spans = findMergedMatchSpans(excerpt, tokens);
  if (spans.length === 0) {
    return [{ text: excerpt, highlight: false }];
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ text: excerpt.slice(cursor, span.start), highlight: false });
    }
    if (span.end > span.start) {
      segments.push({ text: excerpt.slice(span.start, span.end), highlight: true });
    }
    cursor = span.end;
  }
  if (cursor < excerpt.length) {
    segments.push({ text: excerpt.slice(cursor), highlight: false });
  }
  return segments;
}

function buildPlainSnippet(text: string, query: string, maxLen = DEFAULT_SNIPPET_MAX_LEN): string {
  const segments = buildHighlightSegments(text, query, maxLen);
  if (segments.length === 0) return "";
  return segments.map((s) => s.text).join("");
}

interface ExtractedMessageTextParts {
  body: string;
  quotes: string[];
  attachmentNames: string[];
  stickerLabels: string[];
  voiceTranscripts: string[];
}

function extractMessageSearchParts(msg: CleanMessageView): ExtractedMessageTextParts {
  const body = typeof msg.body === "string" ? msg.body.trim() : "";
  const quotes: string[] = [];
  const attachmentNames: string[] = [];
  const stickerLabels: string[] = [];
  const voiceTranscripts: string[] = [];

  const meta = msg.meta && typeof msg.meta === "object" ? msg.meta : undefined;

  // 1. Structured quote excerpts (and per-excerpt annotations) + legacy flat quote preview fields
  const quoteExcerpts = extractQuoteExcerptsFromMeta(meta);
  for (const qe of quoteExcerpts) {
    const clean = qe.text.trim();
    if (clean) quotes.push(clean);
    const cleanComment = qe.comment?.trim();
    if (cleanComment) quotes.push(cleanComment);
  }
  if (meta) {
    for (const key of ["quote_text", "quoted_text", "quoted_body", "reply_preview"] as const) {
      const val = meta[key];
      if (typeof val === "string" && val.trim()) {
        quotes.push(val.trim());
      }
    }

    // 2. Attachment filenames from meta.attachments
    const rawAttachments = meta.attachments;
    if (Array.isArray(rawAttachments)) {
      for (const item of rawAttachments) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.name === "string" && rec.name.trim()) {
          attachmentNames.push(rec.name.trim());
        }
        if (typeof rec.transcript === "string" && rec.transcript.trim()) {
          voiceTranscripts.push(rec.transcript.trim());
        }
      }
    }

    // 3. Sticker label from meta.sticker.label
    const rawSticker = meta.sticker;
    if (rawSticker && typeof rawSticker === "object") {
      const label = (rawSticker as Record<string, unknown>).label;
      if (typeof label === "string" && label.trim()) {
        stickerLabels.push(label.trim());
      }
    }

    // 4. Voice transcript / filename if present
    const rawVoice = meta.voice;
    if (rawVoice && typeof rawVoice === "object") {
      const voiceRec = rawVoice as Record<string, unknown>;
      if (typeof voiceRec.name === "string" && voiceRec.name.trim()) {
        attachmentNames.push(voiceRec.name.trim());
      }
      if (typeof voiceRec.transcript === "string" && voiceRec.transcript.trim()) {
        voiceTranscripts.push(voiceRec.transcript.trim());
      }
    }
  }

  // 5. Bundle entry filenames from bundle_ref.entries
  if (msg.bundle_ref && Array.isArray(msg.bundle_ref.entries)) {
    for (const entry of msg.bundle_ref.entries) {
      if (entry && typeof entry.name === "string" && entry.name.trim()) {
        attachmentNames.push(entry.name.trim());
      }
    }
  }

  return {
    body,
    quotes: Array.from(new Set(quotes)),
    attachmentNames: Array.from(new Set(attachmentNames)),
    stickerLabels: Array.from(new Set(stickerLabels)),
    voiceTranscripts: Array.from(new Set(voiceTranscripts)),
  };
}

function buildLocalHitDisplayText(parts: ExtractedMessageTextParts, tokens: string[]): string {
  const { body, quotes, attachmentNames, stickerLabels, voiceTranscripts } = parts;
  if (body && matchesAllTokens(body, tokens)) {
    return body;
  }

  const matchedExtras: string[] = [];
  const pushIfMatched = (prefix: string, items: string[]) => {
    for (const item of items) {
      const lower = item.toLowerCase();
      if (tokens.some((t) => lower.includes(t))) {
        matchedExtras.push(`${prefix}${item}`);
      }
    }
  };

  pushIfMatched("[附件] ", attachmentNames);
  pushIfMatched("[表情] ", stickerLabels);
  pushIfMatched("[引用] ", quotes);
  pushIfMatched("[语音转写] ", voiceTranscripts);

  if (body) {
    if (matchedExtras.length > 0) {
      // Put matched extra first when body has no token hits at all so the snippet centers cleanly
      const bodyLower = body.toLowerCase();
      const bodyHasAnyToken = tokens.some((t) => bodyLower.includes(t));
      return bodyHasAnyToken
        ? `${body} · ${matchedExtras.join(" · ")}`
        : `${matchedExtras.join(" · ")} · ${body}`;
    }
    return body;
  }

  if (matchedExtras.length > 0) {
    return matchedExtras.join(" · ");
  }

  const fallbackParts: string[] = [
    ...attachmentNames.map((n) => `[附件] ${n}`),
    ...stickerLabels.map((l) => `[表情] ${l}`),
    ...quotes.map((q) => `[引用] ${q}`),
    ...voiceTranscripts.map((v) => `[语音转写] ${v}`),
  ];
  return fallbackParts.join(" · ");
}

function compareHitsDesc(a: UnifiedMessageHit, b: UnifiedMessageHit): number {
  const timeDiff = (b.created_at_ms || 0) - (a.created_at_ms || 0);
  if (timeDiff !== 0) return timeDiff;
  const seqA = typeof a.local_cursor_seq === "number" ? a.local_cursor_seq : -1;
  const seqB = typeof b.local_cursor_seq === "number" ? b.local_cursor_seq : -1;
  if (seqB !== seqA) return seqB - seqA;
  return b.msg_id.localeCompare(a.msg_id);
}

/**
 * Searches in-memory messages across all conversations (or a single `entityIdFilter`),
 * scanning message bodies, quote excerpts, attachment filenames, bundle entries,
 * and sticker labels. Returns matching hits sorted newest-first.
 */
export function searchLocalMessages(params: SearchLocalMessagesParams): UnifiedMessageHit[] {
  const tokens = tokenizeSearchQuery(params.query);
  if (tokens.length === 0) return [];
  const map = params.messagesByEntity;
  if (!map || typeof map !== "object") return [];

  const filterEntityId = params.entityIdFilter?.trim() || "";
  const ownerDisplayName = params.ownerDisplayName?.trim() || "主人";
  const maxHits =
    typeof params.maxHits === "number" && Number.isFinite(params.maxHits) && params.maxHits > 0
      ? Math.floor(params.maxHits)
      : DEFAULT_LOCAL_SEARCH_MAX_HITS;

  const entries: Array<[string, CleanMessageView[]]> = filterEntityId
    ? Array.isArray(map[filterEntityId])
      ? [[filterEntityId, map[filterEntityId]]]
      : []
    : Object.entries(map);

  const hits: UnifiedMessageHit[] = [];
  const seenKeys = new Set<string>();

  for (const [bucketEntityId, list] of entries) {
    if (!Array.isArray(list) || list.length === 0) continue;
    for (const msg of list) {
      if (!msg || typeof msg !== "object" || typeof msg.msg_id !== "string" || !msg.msg_id.trim()) {
        continue;
      }
      const entityId = (msg.target_entity || bucketEntityId || "").trim();
      if (!entityId) continue;
      if (filterEntityId && entityId !== filterEntityId && bucketEntityId !== filterEntityId) {
        continue;
      }

      const parts = extractMessageSearchParts(msg);
      const searchableChunks = [
        parts.body,
        ...parts.quotes,
        ...parts.attachmentNames,
        ...parts.stickerLabels,
        ...parts.voiceTranscripts,
      ].filter(Boolean);

      // Filter out empty messages
      if (searchableChunks.length === 0) continue;

      const searchableText = searchableChunks.join(" ");
      if (!matchesAllTokens(searchableText, tokens)) continue;

      const dedupeKey = `${entityId}\u0000${msg.msg_id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const owner = isOwnerMessage(msg, params.ownerPeerId, params.selfUid);
      const fallbackTitle = params.resolveEntityTitle?.(entityId);
      const senderTitle = owner
        ? ownerDisplayName
        : resolveSafeMessageSenderTitle(msg, fallbackTitle);

      const displayBody = buildLocalHitDisplayText(parts, tokens);
      const snippet = buildPlainSnippet(displayBody, params.query);

      hits.push({
        msg_id: msg.msg_id,
        entity_id: entityId,
        body: displayBody,
        snippet,
        sender_title: senderTitle,
        is_owner: owner,
        created_at_ms: typeof msg.created_at_ms === "number" && Number.isFinite(msg.created_at_ms)
          ? msg.created_at_ms
          : 0,
        local_cursor_seq: msg.local_cursor_seq ?? null,
        floor_number: msg.floor_number ?? null,
        source: "local",
      });
    }
  }

  hits.sort(compareHitsDesc);
  return hits.slice(0, maxHits);
}

function resolveRemoteSenderTitle(
  hit: MessageSearchHit,
  isOwner: boolean,
  ownerDisplayName: string,
  resolveEntityTitle?: (entityId: string) => string
): string {
  if (isOwner) return ownerDisplayName;
  const coords = parseEntityCoordinates({ entity_id: hit.entity_id });
  const rawTitle = hit.sender_title?.trim() || "";
  if (rawTitle && !isGenericOrRawTitle(rawTitle, coords.conversation_id)) {
    return rawTitle;
  }
  return resolveSafeMessageSenderTitle(
    {
      target_entity: hit.entity_id,
      sender_display: {
        title: rawTitle,
        machine_id: coords.machine_id,
        host: coords.host,
      },
    },
    resolveEntityTitle?.(hit.entity_id),
    coords.conversation_id
  );
}

function normalizeRemoteHit(
  hit: MessageSearchHit,
  query: string,
  ownerPeerId: string | undefined,
  selfUid: string | undefined,
  ownerDisplayName: string,
  resolveEntityTitle?: (entityId: string) => string
): UnifiedMessageHit | null {
  if (!hit || typeof hit !== "object") return null;
  const msgId = typeof hit.msg_id === "string" ? hit.msg_id.trim() : "";
  const entityId = typeof hit.entity_id === "string" ? hit.entity_id.trim() : "";
  if (!msgId || !entityId) return null;

  const rawBody = typeof hit.body === "string" ? hit.body.trim() : "";
  const rawSnippet = typeof hit.snippet === "string" ? collapseWhitespace(hit.snippet) : "";
  const body = rawBody || rawSnippet;
  if (!body) return null;

  const socialAwareHit = hit as MessageSearchHit & { is_self?: boolean; sender_uid?: string };
  const isOwner = isOwnerMessage(
    {
      origin_kind: hit.origin_kind ?? "",
      from_peer: "",
      is_self: socialAwareHit.is_self,
      sender_uid: socialAwareHit.sender_uid,
    },
    ownerPeerId,
    selfUid
  );
  const senderTitle = resolveRemoteSenderTitle(hit, isOwner, ownerDisplayName, resolveEntityTitle);
  const snippet = rawSnippet || buildPlainSnippet(body, query);

  return {
    msg_id: msgId,
    entity_id: entityId,
    body,
    snippet,
    sender_title: senderTitle,
    is_owner: isOwner,
    created_at_ms:
      typeof hit.created_at_ms === "number" && Number.isFinite(hit.created_at_ms)
        ? hit.created_at_ms
        : 0,
    local_cursor_seq: hit.local_cursor_seq ?? null,
    floor_number: hit.floor_number ?? null,
    source: "remote",
  };
}

function pickRicherHit(existing: UnifiedMessageHit, incoming: UnifiedMessageHit): UnifiedMessageHit {
  const existingLen = existing.body.trim().length;
  const incomingLen = incoming.body.trim().length;

  let primary = existing;
  let secondary = incoming;
  if (incomingLen > existingLen) {
    primary = incoming;
    secondary = existing;
  } else if (incomingLen === existingLen && existing.source === "local" && incoming.source === "remote") {
    primary = incoming;
    secondary = existing;
  }

  return {
    ...primary,
    snippet: primary.snippet || secondary.snippet,
    sender_title: primary.sender_title || secondary.sender_title,
    created_at_ms: primary.created_at_ms || secondary.created_at_ms,
    local_cursor_seq: primary.local_cursor_seq ?? secondary.local_cursor_seq ?? null,
    floor_number: primary.floor_number ?? secondary.floor_number ?? null,
  };
}

/**
 * Merges remote `/api/v1/messages/search` results with in-memory local hits:
 * - Deduplicates strictly by `entity_id + msg_id`, keeping the fuller message body
 * - Aggregates by `entity_id`, preserving newest-first per-entity hit lists
 * - Respects backend `remoteGroups[].count` via `Math.max(group.count, hits.length)`
 * - Orders entity groups by `latest_at_ms` descending
 */
export function mergeAndGroupMessageSearchHits(
  params: MergeMessageSearchHitsParams
): MergedMessageSearchResult {
  const ownerDisplayName = params.ownerDisplayName?.trim() || "主人";
  const deduped = new Map<string, UnifiedMessageHit>();

  if (Array.isArray(params.remoteHits)) {
    for (const raw of params.remoteHits) {
      const normalized = normalizeRemoteHit(
        raw,
        params.query,
        params.ownerPeerId,
        params.selfUid,
        ownerDisplayName,
        params.resolveEntityTitle
      );
      if (!normalized) continue;
      const key = `${normalized.entity_id}\u0000${normalized.msg_id}`;
      const existing = deduped.get(key);
      deduped.set(key, existing ? pickRicherHit(existing, normalized) : normalized);
    }
  }

  if (Array.isArray(params.localHits)) {
    for (const local of params.localHits) {
      if (!local || !local.entity_id?.trim() || !local.msg_id?.trim()) continue;
      const key = `${local.entity_id.trim()}\u0000${local.msg_id.trim()}`;
      const existing = deduped.get(key);
      deduped.set(key, existing ? pickRicherHit(existing, local) : local);
    }
  }

  const hitsByEntity = new Map<string, UnifiedMessageHit[]>();
  for (const hit of deduped.values()) {
    const list = hitsByEntity.get(hit.entity_id);
    if (list) {
      list.push(hit);
    } else {
      hitsByEntity.set(hit.entity_id, [hit]);
    }
  }

  const remoteGroupByEntity = new Map<string, MessageSearchGroup>();
  if (Array.isArray(params.remoteGroups)) {
    for (const grp of params.remoteGroups) {
      if (!grp || typeof grp.entity_id !== "string" || !grp.entity_id.trim()) continue;
      const eid = grp.entity_id.trim();
      const prev = remoteGroupByEntity.get(eid);
      if (!prev) {
        remoteGroupByEntity.set(eid, grp);
      } else {
        remoteGroupByEntity.set(eid, {
          entity_id: eid,
          count: Math.max(prev.count || 0, grp.count || 0),
          latest_at_ms: Math.max(prev.latest_at_ms || 0, grp.latest_at_ms || 0),
          latest_msg_id: (grp.latest_at_ms || 0) >= (prev.latest_at_ms || 0)
            ? grp.latest_msg_id || prev.latest_msg_id
            : prev.latest_msg_id || grp.latest_msg_id,
          latest_snippet: (grp.latest_at_ms || 0) >= (prev.latest_at_ms || 0)
            ? grp.latest_snippet || prev.latest_snippet
            : prev.latest_snippet || grp.latest_snippet,
        });
      }
    }
  }

  const allEntityIds = new Set<string>([
    ...hitsByEntity.keys(),
    ...remoteGroupByEntity.keys(),
  ]);

  const groups: AggregatedEntitySearchGroup[] = [];

  for (const entityId of allEntityIds) {
    const entityHits = (hitsByEntity.get(entityId) ?? []).slice().sort(compareHitsDesc);
    const remoteGrp = remoteGroupByEntity.get(entityId);
    const reportedCount =
      remoteGrp && typeof remoteGrp.count === "number" && Number.isFinite(remoteGrp.count)
        ? Math.max(0, Math.floor(remoteGrp.count))
        : 0;

    if (entityHits.length === 0 && reportedCount <= 0) continue;

    let latestHit: UnifiedMessageHit;
    if (entityHits.length > 0) {
      latestHit = entityHits[0];
    } else {
      const summarySnippet = collapseWhitespace(remoteGrp?.latest_snippet || "");
      const fallbackMsgId = remoteGrp?.latest_msg_id?.trim() || "";
      latestHit = {
        msg_id: fallbackMsgId,
        entity_id: entityId,
        body: summarySnippet,
        snippet: summarySnippet,
        sender_title:
          params.resolveEntityTitle?.(entityId) ||
          resolveSafeMessageSenderTitle({ target_entity: entityId }),
        is_owner: false,
        created_at_ms: remoteGrp?.latest_at_ms || 0,
        local_cursor_seq: null,
        floor_number: null,
        source: "remote",
      };
    }

    const effectiveCount = Math.max(reportedCount, entityHits.length);
    const latestAtMs = Math.max(
      latestHit.created_at_ms || 0,
      remoteGrp?.latest_at_ms || 0
    );

    groups.push({
      entity_id: entityId,
      count: effectiveCount,
      latest_at_ms: latestAtMs,
      latest_hit: latestHit,
      hits: entityHits,
    });
  }

  groups.sort((a, b) => {
    const tDiff = (b.latest_at_ms || 0) - (a.latest_at_ms || 0);
    if (tDiff !== 0) return tDiff;
    const cDiff = b.count - a.count;
    if (cDiff !== 0) return cDiff;
    return a.entity_id.localeCompare(b.entity_id);
  });

  const totalHits = groups.reduce((acc, g) => acc + g.count, 0);

  return { totalHits, groups };
}

/**
 * Formats a search hit timestamp cleanly for narrow sidebars and detail rows:
 * - Today: `HH:mm`
 * - Yesterday: `昨天` (compact) or `昨天 HH:mm`
 * - Same year: `M/D` (compact) or `M/D HH:mm`
 * - Older year: `YYYY/M/D` (compact) or `YYYY/M/D HH:mm`
 */
export function formatSearchHitTimestamp(
  tsMs?: number,
  options?: { compact?: boolean; nowMs?: number }
): string {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const compact = Boolean(options?.compact);
  const now = new Date(options?.nowMs ?? Date.now());
  const d = new Date(tsMs);

  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const clock = `${hh}:${mm}`;

  const sameYear = d.getFullYear() === now.getFullYear();
  const sameMonth = sameYear && d.getMonth() === now.getMonth();
  const sameDay = sameMonth && d.getDate() === now.getDate();

  if (sameDay) return clock;

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();

  if (isYesterday) {
    return compact ? "昨天" : `昨天 ${clock}`;
  }

  if (sameYear) {
    const md = `${d.getMonth() + 1}/${d.getDate()}`;
    return compact ? md : `${md} ${clock}`;
  }

  const ymd = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return compact ? ymd : `${ymd} ${clock}`;
}
