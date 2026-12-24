import type { CleanMessageView, StateTrackEntry } from "../api/types.ts";
import { isFriendEntityId } from "./entityHelpers.ts";
import { deriveLastMessagePreview } from "./messagePreview.ts";

export interface ReplyPreviewMeta {
  msg_id: string;
  sender: string;
  excerpt: string;
  sender_uid?: string;
  is_owner?: boolean;
  core_message_id?: string | null;
}

const MAX_REPLY_PREVIEW_SENDER_CHARS = 80;
const MAX_REPLY_PREVIEW_EXCERPT_CHARS = 160;
const RAW_BRIDGE_PEER_RE = /^P_[A-Za-z0-9._-]+_catlink_bridge$/i;
// Strips C0/C1 control chars, zero-width chars, and Unicode BiDi override/isolate controls
// to prevent invisible spoofing or empty-string bypasses in reply preview cards.
const UNSAFE_DISPLAY_CHARS_RE =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function sanitizeDisplayText(value: unknown, maxLen?: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(UNSAFE_DISPLAY_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (typeof maxLen === "number" && maxLen > 0) {
    const chars = Array.from(cleaned);
    if (chars.length > maxLen) {
      return `${chars.slice(0, Math.max(1, maxLen - 1)).join("").trimEnd()}…`;
    }
  }
  return cleaned;
}

function trimCleanId(value: unknown, maxLen = 160): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(UNSAFE_DISPLAY_CHARS_RE, "").trim();
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (lower === "null" || lower === "undefined") return "";
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen).join("") : cleaned;
}

function isRawInternalPeerSender(sender: string): boolean {
  const s = sender.trim();
  return s === "P_owner" || RAW_BRIDGE_PEER_RE.test(s);
}

/**
 * Safely parses `meta.reply_preview` produced by Bridge, SocialManager, or CatLink client,
 * stripping control, zero-width, and BiDi spoofing characters.
 */
export function extractReplyPreviewMeta(
  meta: Record<string, unknown> | null | undefined
): ReplyPreviewMeta | null {
  if (!meta || typeof meta !== "object") return null;
  const raw = meta.reply_preview;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const msgId = trimCleanId(rec.msg_id, 160);
  const sender = sanitizeDisplayText(rec.sender, MAX_REPLY_PREVIEW_SENDER_CHARS);
  const excerpt = sanitizeDisplayText(rec.excerpt, MAX_REPLY_PREVIEW_EXCERPT_CHARS);
  const senderUid = trimCleanId(rec.sender_uid, 128);
  const isOwner = typeof rec.is_owner === "boolean" ? rec.is_owner : undefined;
  const coreMessageId = trimCleanId(rec.core_message_id, 160);

  if (!msgId && !excerpt && !sender) {
    return null;
  }

  return {
    msg_id: msgId,
    sender,
    excerpt,
    ...(senderUid ? { sender_uid: senderUid } : {}),
    ...(isOwner !== undefined ? { is_owner: isOwner } : {}),
    ...(coreMessageId ? { core_message_id: coreMessageId } : {}),
  };
}

/**
 * Resolves a human-friendly sender display name for a fallback `reply_preview` card,
 * ensuring raw bridge peer IDs (e.g. `P_development_catlink_bridge`) never leak into UI
 * and untrusted friend chat payloads can never spoof owner identity.
 */
export function resolveReplyPreviewSenderLabel(
  preview: ReplyPreviewMeta,
  options: {
    ownerDisplayName: string;
    ownerPeerId?: string;
    selfUid?: string | null;
    entityTitle: string;
    isFriendChat?: boolean;
  }
): string {
  const cleanOwnerName = options.ownerDisplayName.trim() || "主人";
  const rawSender = preview.sender.trim();

  if (options.isFriendChat) {
    // External friend messages must never trust remote `is_owner` or bridge peer spoofing.
    if (options.selfUid && preview.sender_uid && preview.sender_uid === options.selfUid) {
      return cleanOwnerName;
    }
    return options.entityTitle.trim() || rawSender || "好友";
  }

  const isOwnerPreview =
    preview.is_owner === true ||
    Boolean(options.selfUid && preview.sender_uid && preview.sender_uid === options.selfUid) ||
    Boolean(options.ownerPeerId && rawSender && rawSender === options.ownerPeerId) ||
    isRawInternalPeerSender(rawSender);

  if (isOwnerPreview) {
    return cleanOwnerName;
  }
  if (rawSender) {
    return rawSender;
  }
  return options.entityTitle.trim() || "对方";
}

/**
 * Builds a compact, safe `meta.reply_preview` payload from a known reply target message
 * so realtime 5G relays, multi-machine failovers, and messages older than the 50-item window
 * always carry readable reply context.
 */
export function buildClientReplyPreview(
  replyTarget: CleanMessageView,
  options: {
    isOwnerTarget: boolean;
    senderLabel: string;
  }
): ReplyPreviewMeta | null {
  const msgId = trimCleanId(replyTarget?.msg_id, 160);
  if (!msgId) return null;
  const sender =
    sanitizeDisplayText(options.senderLabel, MAX_REPLY_PREVIEW_SENDER_CHARS) ||
    (options.isOwnerTarget ? "主人" : "对方");
  const rawBody = typeof replyTarget.body === "string" ? replyTarget.body.trim() : "";
  const rawText = rawBody || deriveLastMessagePreview(replyTarget) || "[附件]";
  const excerpt = sanitizeDisplayText(rawText, 140) || "[附件]";
  return {
    msg_id: msgId,
    sender,
    excerpt,
    is_owner: options.isOwnerTarget,
  };
}

/**
 * Backfills `in_reply_to` from `meta.reply_preview.msg_id` when an older native 5G transport
 * or partial realtime frame omits the top-level `in_reply_to` field.
 * External friend chats (`dm:*` / `room:*`) are strictly excluded so untrusted peers cannot
 * inject arbitrary `in_reply_to` pointers via `reply_preview`.
 */
export function normalizeIncomingCleanMessage(msg: CleanMessageView): CleanMessageView {
  const curReply = trimCleanId(msg.in_reply_to, 160);
  if (curReply) {
    return curReply === msg.in_reply_to ? msg : { ...msg, in_reply_to: curReply };
  }
  if (isFriendEntityId(msg.target_entity) || msg.op === "dm_msg" || msg.op === "dm_recall") {
    return msg.in_reply_to ? { ...msg, in_reply_to: null } : msg;
  }
  const preview = extractReplyPreviewMeta(msg.meta);
  if (preview?.msg_id) {
    return { ...msg, in_reply_to: preview.msg_id };
  }
  return msg;
}

function isNonEmptyArray(v: unknown): v is unknown[] {
  return Array.isArray(v) && v.length > 0;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

const PRESERVE_RICH_META_KEYS = new Set<string>([
  "reply_preview",
  "quote_excerpts",
  "attachments",
  "voice",
  "sticker",
  "context_refs",
  "context_refs_preview",
  "mentions",
  "blocks",
  "interactive_prompt",
]);

function mergeReplyPreviewRecords(
  prevVal: Record<string, unknown>,
  nextVal: Record<string, unknown>
): Record<string, unknown> {
  const prevMsgId = trimCleanId(prevVal.msg_id, 160);
  const nextMsgId = trimCleanId(nextVal.msg_id, 160);
  // Never mix fields from two different reply targets
  if (prevMsgId && nextMsgId && prevMsgId !== nextMsgId) {
    return { ...nextVal };
  }

  const prevSender = sanitizeDisplayText(prevVal.sender, MAX_REPLY_PREVIEW_SENDER_CHARS);
  const nextSender = sanitizeDisplayText(nextVal.sender, MAX_REPLY_PREVIEW_SENDER_CHARS);
  // Keep readable client sender (e.g. "主人") over raw internal bridge peer ID (e.g. "P_dev_catlink_bridge")
  const resolvedSender =
    nextSender && !(isRawInternalPeerSender(nextSender) && prevSender && !isRawInternalPeerSender(prevSender))
      ? nextSender
      : prevSender || nextSender;

  const prevExcerpt = sanitizeDisplayText(prevVal.excerpt, MAX_REPLY_PREVIEW_EXCERPT_CHARS);
  const nextExcerpt = sanitizeDisplayText(nextVal.excerpt, MAX_REPLY_PREVIEW_EXCERPT_CHARS);
  const resolvedExcerpt = nextExcerpt || prevExcerpt;

  const merged: Record<string, unknown> = { ...prevVal, ...nextVal };
  if (nextMsgId || prevMsgId) merged.msg_id = nextMsgId || prevMsgId;
  if (resolvedSender) merged.sender = resolvedSender;
  if (resolvedExcerpt) merged.excerpt = resolvedExcerpt;
  if (typeof nextVal.is_owner === "boolean") {
    merged.is_owner = nextVal.is_owner;
  } else if (typeof prevVal.is_owner === "boolean") {
    merged.is_owner = prevVal.is_owner;
  }
  return merged;
}

/**
 * Merges two message `meta` objects while preventing undefined/null/empty values in `incoming`
 * from erasing richer structured fields already known in `base`.
 */
export function mergeCleanMessageMeta(
  base: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const baseObj = isPlainRecord(base) ? base : {};
  const incObj = isPlainRecord(incoming) ? incoming : {};
  const merged: Record<string, unknown> = { ...baseObj };
  for (const [k, v] of Object.entries(incObj)) {
    if (v === undefined) continue;
    if (PRESERVE_RICH_META_KEYS.has(k)) {
      const prevVal = merged[k];
      if (v === null && prevVal !== undefined && prevVal !== null) {
        continue;
      }
      if (Array.isArray(v) && v.length === 0 && isNonEmptyArray(prevVal)) {
        continue;
      }
      if (k === "reply_preview" && isPlainRecord(v) && isPlainRecord(prevVal)) {
        merged[k] = mergeReplyPreviewRecords(prevVal, v);
        continue;
      }
    }
    merged[k] = v;
  }
  return merged;
}

function stateResultRank(result: StateTrackEntry["result"]): number {
  if (result === "done" || result === "failed") return 2;
  if (result === "processing") return 1;
  return 0;
}

function isMoreRecentStateEntry(candidate: StateTrackEntry, current: StateTrackEntry): boolean {
  if ((candidate.ack_seq ?? 0) !== (current.ack_seq ?? 0)) {
    return (candidate.ack_seq ?? 0) > (current.ack_seq ?? 0);
  }
  const candRank = stateResultRank(candidate.result);
  const currRank = stateResultRank(current.result);
  if (candRank !== currRank) {
    return candRank > currRank;
  }
  if ((candidate.updated_at_ms ?? 0) !== (current.updated_at_ms ?? 0)) {
    return (candidate.updated_at_ms ?? 0) > (current.updated_at_ms ?? 0);
  }
  if (candidate.note && !current.note) return true;
  return false;
}

function mergeTwoStatesForKey(prev: StateTrackEntry, incoming: StateTrackEntry): StateTrackEntry {
  if (isMoreRecentStateEntry(incoming, prev)) {
    const sameResult = (incoming.result ?? null) === (prev.result ?? null);
    const mergedMeta: Record<string, unknown> = { ...(prev.meta || {}), ...(incoming.meta || {}) };
    if (incoming.result === "done") {
      delete mergedMeta.failed_stage;
      delete mergedMeta.error_code;
      delete mergedMeta.delivery_status;
    }
    return {
      ...prev,
      ...incoming,
      // Never leak an in-progress or failed note across a result transition (e.g. processing/failed -> done)
      note: sameResult ? incoming.note || prev.note || null : incoming.note ?? null,
      meta: mergedMeta,
    };
  }
  const sameResult = (incoming.result ?? null) === (prev.result ?? null);
  if (sameResult && !prev.note && incoming.note) {
    return {
      ...prev,
      note: incoming.note,
      meta: { ...(incoming.meta || {}), ...(prev.meta || {}) },
    };
  }
  return prev;
}

/**
 * Merges two state track lists keyed by `(reporter_peer, stage)` so multiple reporters
 * remain distinct, empty realtime `states: []` never wipes existing progress, and terminal
 * transitions never leak stale processing/failure notes or `failed_stage` metadata.
 */
export function mergeStateTrackLists(
  existingStates: StateTrackEntry[] | undefined,
  incomingStates: StateTrackEntry[] | undefined
): StateTrackEntry[] {
  const existing = Array.isArray(existingStates) ? existingStates : [];
  const incoming = Array.isArray(incomingStates) ? incomingStates : [];
  if (incoming.length === 0) return existing;
  if (existing.length === 0) return incoming;

  const byKey = new Map<string, StateTrackEntry>();
  const keyOf = (st: StateTrackEntry) => `${st.reporter_peer || ""}:${st.stage}`;

  for (const st of existing) {
    if (!st || typeof st.stage !== "number") continue;
    const k = keyOf(st);
    const prev = byKey.get(k);
    byKey.set(k, prev ? mergeTwoStatesForKey(prev, st) : st);
  }
  for (const st of incoming) {
    if (!st || typeof st.stage !== "number") continue;
    const k = keyOf(st);
    const prev = byKey.get(k);
    byKey.set(k, prev ? mergeTwoStatesForKey(prev, st) : st);
  }
  return Array.from(byKey.values()).sort(
    (a, b) => a.stage - b.stage || (a.updated_at_ms ?? 0) - (b.updated_at_ms ?? 0)
  );
}

/**
 * Merges an incoming copy of a message with the same `msg_id` into an existing record,
 * filling missing fields (especially `in_reply_to`, `meta.reply_preview`, `local_cursor_seq`,
 * `recipients`, and `states`) without discarding richer already-observed data or resurrecting
 * recalled social messages.
 */
export function mergeCleanMessages(
  existing: CleanMessageView,
  rawIncoming: CleanMessageView
): CleanMessageView {
  const incoming = normalizeIncomingCleanMessage(rawIncoming);
  const normExisting = normalizeIncomingCleanMessage(existing);
  const isRecall = incoming.op === "dm_recall";

  if (isRecall) {
    return {
      ...normExisting,
      ...incoming,
      created_at_ms:
        Number.isFinite(incoming.created_at_ms) && incoming.created_at_ms > 0
          ? incoming.created_at_ms
          : normExisting.created_at_ms,
      in_reply_to: null,
      meta: {},
      bundle_ref: null,
    };
  }

  // Never allow a late HTTP response or duplicate frame to resurrect an already-recalled message
  if (normExisting.op === "dm_recall") {
    return normExisting;
  }

  const nextInReplyTo =
    trimCleanId(incoming.in_reply_to, 160) ||
    trimCleanId(normExisting.in_reply_to, 160) ||
    null;

  const nextRecipients =
    Array.isArray(incoming.recipients) && incoming.recipients.length > 0
      ? incoming.recipients
      : Array.isArray(normExisting.recipients)
        ? normExisting.recipients
        : [];

  const nextMeta = mergeCleanMessageMeta(normExisting.meta, incoming.meta);
  const nextStates = mergeStateTrackLists(normExisting.states, incoming.states);

  const nextCreatedAtMs =
    Number.isFinite(incoming.created_at_ms) && incoming.created_at_ms > 0
      ? incoming.created_at_ms
      : normExisting.created_at_ms;

  const nextSenderTitle =
    incoming.sender_display?.title?.trim() || normExisting.sender_display?.title || "";
  const nextSenderDisplay = {
    title: nextSenderTitle,
    host: incoming.sender_display?.host || normExisting.sender_display?.host || "",
    machine_id:
      incoming.sender_display?.machine_id || normExisting.sender_display?.machine_id || "",
    ...(incoming.sender_display?.avatar_hint || normExisting.sender_display?.avatar_hint
      ? {
          avatar_hint:
            incoming.sender_display?.avatar_hint || normExisting.sender_display?.avatar_hint,
        }
      : {}),
  };

  return {
    ...normExisting,
    ...incoming,
    created_at_ms: nextCreatedAtMs,
    dedupe_key: incoming.dedupe_key || normExisting.dedupe_key,
    from_peer: incoming.from_peer || normExisting.from_peer,
    from_machine: incoming.from_machine || normExisting.from_machine,
    local_cursor_seq:
      incoming.local_cursor_seq !== undefined && incoming.local_cursor_seq !== null
        ? incoming.local_cursor_seq
        : normExisting.local_cursor_seq,
    plain_sha256: incoming.plain_sha256 || normExisting.plain_sha256,
    source: incoming.source || normExisting.source,
    recipients: nextRecipients,
    in_reply_to: nextInReplyTo,
    floor_number:
      incoming.floor_number !== undefined && incoming.floor_number !== null
        ? incoming.floor_number
        : normExisting.floor_number,
    body: (typeof incoming.body === "string" && incoming.body) ? incoming.body : (normExisting.body || ""),
    meta: nextMeta,
    bundle_ref: incoming.bundle_ref ?? normExisting.bundle_ref ?? null,
    sender_display: nextSenderDisplay,
    states: nextStates,
    ...(incoming.social_receipt || normExisting.social_receipt
      ? { social_receipt: incoming.social_receipt ?? normExisting.social_receipt }
      : {}),
    ...(typeof incoming.is_self === "boolean" || typeof normExisting.is_self === "boolean"
      ? { is_self: typeof incoming.is_self === "boolean" ? incoming.is_self : normExisting.is_self }
      : {}),
    ...(incoming.sender_uid || normExisting.sender_uid
      ? { sender_uid: incoming.sender_uid || normExisting.sender_uid }
      : {}),
  };
}

export interface UpsertCleanMessageResult {
  list: CleanMessageView[];
  inserted: boolean;
  changed: boolean;
  message: CleanMessageView;
}

/**
 * Inserts a new message or enriches an existing message with the same `msg_id` in place.
 * Ensures a fast partial realtime push (e.g. 5G `0x02` missing `in_reply_to`) never blocks
 * the authoritative HTTP response (`res.message`) from populating `in_reply_to`, `meta`, and `states`.
 */
export function upsertCleanMessageInList(
  list: CleanMessageView[],
  rawIncoming: CleanMessageView,
  options?: { sort?: boolean }
): UpsertCleanMessageResult {
  const incoming = normalizeIncomingCleanMessage(rawIncoming);
  const idx = list.findIndex((m) => m.msg_id === incoming.msg_id);
  const shouldSort = options?.sort !== false;

  if (idx < 0) {
    const next = [...list, incoming];
    if (shouldSort) {
      next.sort((a, b) => a.created_at_ms - b.created_at_ms);
    }
    return { list: next, inserted: true, changed: true, message: incoming };
  }

  const prev = list[idx];
  const merged = mergeCleanMessages(prev, incoming);
  const prevStates = Array.isArray(prev.states) ? prev.states : [];
  const mergedStates = Array.isArray(merged.states) ? merged.states : [];
  const sameShape =
    prev.op === merged.op &&
    prev.created_at_ms === merged.created_at_ms &&
    prev.in_reply_to === merged.in_reply_to &&
    prev.body === merged.body &&
    prev.from_peer === merged.from_peer &&
    prev.from_machine === merged.from_machine &&
    prev.source === merged.source &&
    prev.is_self === merged.is_self &&
    prev.sender_uid === merged.sender_uid &&
    prev.local_cursor_seq === merged.local_cursor_seq &&
    prev.floor_number === merged.floor_number &&
    prev.dedupe_key === merged.dedupe_key &&
    prev.social_receipt === merged.social_receipt &&
    prevStates.length === mergedStates.length &&
    JSON.stringify(prev.recipients || []) === JSON.stringify(merged.recipients || []) &&
    JSON.stringify(prev.bundle_ref ?? null) === JSON.stringify(merged.bundle_ref ?? null) &&
    JSON.stringify(prev.sender_display || {}) === JSON.stringify(merged.sender_display || {}) &&
    JSON.stringify(prev.meta || {}) === JSON.stringify(merged.meta || {}) &&
    JSON.stringify(prevStates) === JSON.stringify(mergedStates);

  if (sameShape) {
    return { list, inserted: false, changed: false, message: prev };
  }

  const next = [...list];
  next[idx] = merged;
  if (shouldSort && prev.created_at_ms !== merged.created_at_ms) {
    next.sort((a, b) => a.created_at_ms - b.created_at_ms);
  }
  return { list: next, inserted: false, changed: true, message: merged };
}
