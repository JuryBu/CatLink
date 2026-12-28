import type { CleanMessageView, SafeAttachmentMeta, StateTrackEntry } from "../api/types.ts";
import { isFriendEntityId } from "./entityHelpers.ts";
import { normalizeIncomingCleanMessage } from "./messageMerge.ts";
import { normalizeThumbCacheScope } from "./thumbDiskCache.ts";

function sliceCodePointsSafe(text: string, maxLen: number): string {
  const chars = Array.from(text);
  return chars.length <= maxLen ? text : chars.slice(0, maxLen).join("");
}

export type HistoryLoadStatus = "idle" | "loading" | "loaded" | "error";

export const MESSAGE_HISTORY_CACHE_STORAGE_KEY = "catlink.msg_history_cache.v1";
export const MAX_CACHED_HISTORY_ENTITIES = 24;
export const MAX_CACHED_MESSAGES_PER_ENTITY = 25;
export const MAX_CACHED_ATTACHMENTS_PER_MESSAGE = 32;
export const MAX_CACHED_BODY_CHARS = 2400;
export const MAX_CACHED_HISTORY_TOTAL_CHARS = 220 * 1024;

interface PersistedEntityHistoryEntry {
  updatedAtMs: number;
  messages: CleanMessageView[];
}

interface PersistedHistoryCacheBlob {
  version: 1;
  scope: string;
  entries: Record<string, PersistedEntityHistoryEntry>;
}

export type MinimalStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function resolveStorage(storage?: MinimalStorage | null): MinimalStorage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage restrictions
  }
  return null;
}

/**
 * Strictly excludes human E2EE friend/room conversations so private E2EE plaintext is NEVER
 * persisted into localStorage. Only owner PC conversations, boards, inbox, and transfer are cached.
 */
export function isCacheableHistoryEntityId(entityId: string | null | undefined): boolean {
  const id = typeof entityId === "string" ? entityId.trim() : "";
  if (!id) return false;
  if (isFriendEntityId(id)) return false;
  const lower = id.toLowerCase();
  if (
    lower.startsWith("dm:") ||
    lower.startsWith("room:") ||
    lower.startsWith("u_") ||
    lower.startsWith("u:")
  ) {
    return false;
  }
  return true;
}

function compactAttachments(raw: unknown): Array<SafeAttachmentMeta & { source_machine?: string }> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<SafeAttachmentMeta & { source_machine?: string }> = [];
  for (const item of raw.slice(0, MAX_CACHED_ATTACHMENTS_PER_MESSAGE)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const fileId = typeof rec.file_id === "string" ? rec.file_id.slice(0, 128) : "";
    const name = typeof rec.name === "string" ? rec.name.slice(0, 180) : "附件";
    const kind =
      rec.kind === "image" || rec.kind === "voice" || rec.kind === "sticker" || rec.kind === "file"
        ? rec.kind
        : undefined;
    const entry: SafeAttachmentMeta & { source_machine?: string } = {
      file_id: fileId,
      name,
      bytes: typeof rec.bytes === "number" && Number.isFinite(rec.bytes) ? rec.bytes : 0,
      mime_type: typeof rec.mime_type === "string" ? rec.mime_type.slice(0, 80) : undefined,
      sha256: typeof rec.sha256 === "string" ? rec.sha256.slice(0, 80) : undefined,
      duration_ms:
        typeof rec.duration_ms === "number" && Number.isFinite(rec.duration_ms)
          ? rec.duration_ms
          : undefined,
      kind,
    };
    if (typeof rec.source_machine === "string" && rec.source_machine.trim()) {
      entry.source_machine = rec.source_machine.slice(0, 64);
    }
    if (entry.file_id || entry.name) {
      out.push(entry);
    }
  }
  return out.length > 0 ? out : undefined;
}

function compactMeta(rawMeta: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!rawMeta || typeof rawMeta !== "object") return {};
  const out: Record<string, unknown> = {};

  if (typeof rawMeta.client_created_at_ms === "number" && Number.isFinite(rawMeta.client_created_at_ms)) {
    out.client_created_at_ms = rawMeta.client_created_at_ms;
  }
  if (typeof rawMeta.dedupe_key === "string" && rawMeta.dedupe_key.trim()) {
    out.dedupe_key = rawMeta.dedupe_key.slice(0, 128);
  }
  if (typeof rawMeta.client_msg_id === "string" && rawMeta.client_msg_id.trim()) {
    out.client_msg_id = rawMeta.client_msg_id.slice(0, 128);
  }
  if (typeof rawMeta.origin_client_post_id === "string" && rawMeta.origin_client_post_id.trim()) {
    out.origin_client_post_id = rawMeta.origin_client_post_id.slice(0, 128);
  }
  if (typeof rawMeta.conversation_title === "string" && rawMeta.conversation_title.trim()) {
    out.conversation_title = rawMeta.conversation_title.slice(0, 140);
  }
  if (typeof rawMeta.board_title === "string" && rawMeta.board_title.trim()) {
    out.board_title = rawMeta.board_title.slice(0, 140);
  }
  if (typeof rawMeta.source_machine === "string" && rawMeta.source_machine.trim()) {
    out.source_machine = rawMeta.source_machine.slice(0, 64);
  }

  const compactAtts = compactAttachments(rawMeta.attachments);
  if (compactAtts) {
    out.attachments = compactAtts;
  }

  if (rawMeta.voice && typeof rawMeta.voice === "object") {
    const v = rawMeta.voice as Record<string, unknown>;
    const voiceCompact: Record<string, unknown> = {};
    if (typeof v.file_id === "string") voiceCompact.file_id = v.file_id.slice(0, 128);
    if (typeof v.name === "string") voiceCompact.name = v.name.slice(0, 128);
    if (typeof v.duration_ms === "number" && Number.isFinite(v.duration_ms)) {
      voiceCompact.duration_ms = v.duration_ms;
    }
    if (typeof v.mime_type === "string") voiceCompact.mime_type = v.mime_type.slice(0, 64);
    if (Object.keys(voiceCompact).length > 0) {
      out.voice = voiceCompact;
    }
  }

  if (rawMeta.reply_preview && typeof rawMeta.reply_preview === "object" && !Array.isArray(rawMeta.reply_preview)) {
    const rp = rawMeta.reply_preview as Record<string, unknown>;
    const rpOut: Record<string, unknown> = {};
    if (typeof rp.msg_id === "string" && rp.msg_id.trim()) rpOut.msg_id = sliceCodePointsSafe(rp.msg_id.trim(), 128);
    if (typeof rp.sender === "string" && rp.sender.trim()) rpOut.sender = sliceCodePointsSafe(rp.sender.trim(), 80);
    if (typeof rp.sender_uid === "string" && rp.sender_uid.trim()) rpOut.sender_uid = sliceCodePointsSafe(rp.sender_uid.trim(), 80);
    if (typeof rp.excerpt === "string" && rp.excerpt.trim()) rpOut.excerpt = sliceCodePointsSafe(rp.excerpt.trim(), 160);
    if (typeof rp.is_owner === "boolean") rpOut.is_owner = rp.is_owner;
    if (Object.keys(rpOut).length > 0) {
      out.reply_preview = rpOut;
    }
  }

  if (Array.isArray(rawMeta.quote_excerpts) && rawMeta.quote_excerpts.length > 0) {
    out.quote_excerpts = rawMeta.quote_excerpts.slice(0, 5).map((q) => {
      if (!q || typeof q !== "object") return q;
      const rec = q as Record<string, unknown>;
      return {
        id: typeof rec.id === "string" ? rec.id.slice(0, 64) : "",
        msg_id: typeof rec.msg_id === "string" ? rec.msg_id.slice(0, 128) : "",
        sender_title:
          typeof rec.sender_title === "string"
            ? rec.sender_title.slice(0, 80)
            : typeof rec.sender === "string"
              ? rec.sender.slice(0, 80)
              : "",
        text:
          typeof rec.text === "string"
            ? rec.text.slice(0, 220)
            : typeof rec.excerpt === "string"
              ? rec.excerpt.slice(0, 220)
              : "",
        comment: typeof rec.comment === "string" ? rec.comment.slice(0, 220) : undefined,
        is_owner: typeof rec.is_owner === "boolean" ? rec.is_owner : undefined,
      };
    });
  }

  if (Array.isArray(rawMeta.mentions) && rawMeta.mentions.length > 0) {
    out.mentions = rawMeta.mentions
      .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      .slice(0, 12)
      .map((m) => m.slice(0, 64));
  }

  return out;
}

export function compactMessageForHistoryCache(msg: CleanMessageView): CleanMessageView {
  const rawBody = typeof msg.body === "string" ? msg.body : "";
  const body =
    rawBody.length > MAX_CACHED_BODY_CHARS
      ? `${rawBody.slice(0, MAX_CACHED_BODY_CHARS)}…`
      : rawBody;
  const compactStates: StateTrackEntry[] = Array.isArray(msg.states)
    ? msg.states.slice(-4).map((s) => ({
        msg_id: s.msg_id || msg.msg_id,
        target_entity: s.target_entity || msg.target_entity,
        from_peer: s.from_peer || msg.from_peer,
        reporter_peer: s.reporter_peer || "",
        stage: s.stage,
        stage_name: s.stage_name || "",
        ack_seq: typeof s.ack_seq === "number" ? s.ack_seq : 0,
        result: s.result ?? null,
        note: typeof s.note === "string" ? s.note.slice(0, 160) : null,
        meta: {},
        updated_at_ms: typeof s.updated_at_ms === "number" ? s.updated_at_ms : msg.created_at_ms,
      }))
    : [];

  return {
    msg_id: msg.msg_id,
    dedupe_key: msg.dedupe_key,
    target_entity: msg.target_entity,
    from_peer: msg.from_peer,
    from_machine: msg.from_machine,
    origin_kind: msg.origin_kind,
    created_at_ms: msg.created_at_ms,
    local_cursor_seq: msg.local_cursor_seq ?? null,
    op: msg.op,
    source: msg.source,
    recipients: Array.isArray(msg.recipients) ? msg.recipients.slice(0, 8) : [],
    in_reply_to: msg.in_reply_to ?? null,
    floor_number: msg.floor_number ?? null,
    body,
    meta: compactMeta(msg.meta),
    bundle_ref: msg.bundle_ref ?? null,
    sender_display: {
      title: msg.sender_display?.title || "",
      host: msg.sender_display?.host || "",
      machine_id: msg.sender_display?.machine_id || "",
    },
    states: compactStates,
  };
}

function readRawCacheBlob(storage: MinimalStorage): PersistedHistoryCacheBlob | null {
  try {
    const raw = storage.getItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedHistoryCacheBlob> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.scope !== "string" ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      return null;
    }
    return {
      version: 1,
      scope: parsed.scope,
      entries: parsed.entries as Record<string, PersistedEntityHistoryEntry>,
    };
  } catch {
    return null;
  }
}

export function loadCachedMessagesForScope(
  scope: string | null | undefined,
  storage?: MinimalStorage | null
): Record<string, CleanMessageView[]> {
  const normScope = normalizeThumbCacheScope(scope);
  const store = resolveStorage(storage);
  if (!normScope || !store) return {};
  const blob = readRawCacheBlob(store);
  if (!blob || blob.scope !== normScope) return {};

  const out: Record<string, CleanMessageView[]> = {};
  for (const [entityId, entry] of Object.entries(blob.entries)) {
    if (!isCacheableHistoryEntityId(entityId)) continue;
    if (!entry || !Array.isArray(entry.messages) || entry.messages.length === 0) continue;
    const valid = entry.messages
      .filter(
        (m): m is CleanMessageView =>
          Boolean(m && typeof m.msg_id === "string" && typeof m.created_at_ms === "number")
      )
      .map(normalizeIncomingCleanMessage);
    if (valid.length > 0) {
      out[entityId] = valid;
    }
  }
  return out;
}

export function mergeCachedMessagesIntoState(
  prev: Record<string, CleanMessageView[]>,
  cached: Record<string, CleanMessageView[]>
): Record<string, CleanMessageView[]> {
  const cachedEntries = Object.entries(cached);
  if (cachedEntries.length === 0) return prev;
  let changed = false;
  const next: Record<string, CleanMessageView[]> = { ...prev };
  for (const [entityId, cachedList] of cachedEntries) {
    if (!isCacheableHistoryEntityId(entityId) || cachedList.length === 0) continue;
    const existing = prev[entityId];
    if (!existing || existing.length === 0) {
      next[entityId] = cachedList;
      changed = true;
      continue;
    }
    const map = new Map<string, CleanMessageView>();
    for (const m of cachedList) map.set(m.msg_id, m);
    for (const m of existing) map.set(m.msg_id, m);
    if (map.size !== existing.length) {
      next[entityId] = Array.from(map.values()).sort(
        (a, b) => a.created_at_ms - b.created_at_ms
      );
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function saveCachedMessagesForEntity(
  scope: string | null | undefined,
  entityId: string,
  messages: CleanMessageView[],
  storage?: MinimalStorage | null,
  nowMs: number = Date.now()
): boolean {
  const normScope = normalizeThumbCacheScope(scope);
  const store = resolveStorage(storage);
  if (!normScope || !store) return false;
  if (!isCacheableHistoryEntityId(entityId)) return false;

  const existingBlob = readRawCacheBlob(store);
  const entries: Record<string, PersistedEntityHistoryEntry> =
    existingBlob && existingBlob.scope === normScope ? { ...existingBlob.entries } : {};

  // Defensive scrub: never retain any non-cacheable entity id
  for (const key of Object.keys(entries)) {
    if (!isCacheableHistoryEntityId(key)) {
      delete entries[key];
    }
  }

  const tail = messages.slice(-MAX_CACHED_MESSAGES_PER_ENTITY).map(compactMessageForHistoryCache);
  if (tail.length === 0) {
    delete entries[entityId];
  } else {
    entries[entityId] = {
      updatedAtMs: nowMs,
      messages: tail,
    };
  }

  const orderedKeys = Object.keys(entries).sort(
    (a, b) => (entries[b]?.updatedAtMs ?? 0) - (entries[a]?.updatedAtMs ?? 0)
  );
  if (orderedKeys.length > MAX_CACHED_HISTORY_ENTITIES) {
    for (const dropKey of orderedKeys.slice(MAX_CACHED_HISTORY_ENTITIES)) {
      delete entries[dropKey];
    }
  }

  const blob: PersistedHistoryCacheBlob = {
    version: 1,
    scope: normScope,
    entries,
  };

  // Prevent a single heavy 32-attachment conversation from evicting all other 23 conversations' caches
  const maxSingleEntityChars = Math.floor(MAX_CACHED_HISTORY_TOTAL_CHARS * 0.55);
  while (
    entries[entityId] &&
    entries[entityId].messages.length > 4 &&
    JSON.stringify(entries[entityId]).length > maxSingleEntityChars
  ) {
    entries[entityId].messages = entries[entityId].messages.slice(
      Math.ceil(entries[entityId].messages.length / 2)
    );
  }

  let serialized = JSON.stringify(blob);
  while (serialized.length > MAX_CACHED_HISTORY_TOTAL_CHARS) {
    const oldestKey = Object.keys(entries)
      .filter((k) => k !== entityId)
      .sort((a, b) => (entries[a]?.updatedAtMs ?? 0) - (entries[b]?.updatedAtMs ?? 0))[0];
    if (oldestKey) {
      delete entries[oldestKey];
      serialized = JSON.stringify(blob);
      continue;
    }
    // Single remaining entity still oversized: trim its oldest messages
    const cur = entries[entityId];
    if (!cur || cur.messages.length <= 3) {
      delete entries[entityId];
      serialized = JSON.stringify(blob);
      break;
    }
    cur.messages = cur.messages.slice(Math.ceil(cur.messages.length / 2));
    serialized = JSON.stringify(blob);
  }

  try {
    store.setItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY, serialized);
    return true;
  } catch {
    // Storage quota tight: keep only current entity and retry once
    try {
      const minimal: PersistedHistoryCacheBlob = {
        version: 1,
        scope: normScope,
        entries: entries[entityId] ? { [entityId]: entries[entityId] } : {},
      };
      store.setItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY, JSON.stringify(minimal));
      return true;
    } catch {
      return false;
    }
  }
}

export function clearCachedMessagesHistory(storage?: MinimalStorage | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function formatHistoryLoadErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  const lower = raw.toLowerCase();
  if (
    lower.includes("超时") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("504")
  ) {
    return "云节点或电脑响应超时，正在自动尝试恢复";
  }
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden")
  ) {
    return "当前连接凭证已失效，请在设置页重新扫码连接";
  }
  if (
    lower.includes("503") ||
    lower.includes("offline") ||
    lower.includes("离线") ||
    lower.includes("尚未就绪") ||
    lower.includes("source_machine_offline") ||
    lower.includes("target_machine_offline")
  ) {
    return "暂时未连接到目标电脑，恢复在线后将自动同步";
  }
  return "网络或云节点响应波动，暂时未能拉取聊天记录";
}
