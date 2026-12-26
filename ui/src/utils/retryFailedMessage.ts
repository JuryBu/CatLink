import type {
  BundleRef,
  CleanMessageView,
  ContextReference,
  SafeAttachmentMeta,
} from "../api/types.ts";
import {
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "./messagePreview.ts";
import { isOwnerMessage } from "./entityHelpers.ts";
import { extractReplyPreviewMeta } from "./messageMerge.ts";
import type { OutboxItem } from "./outboxStore.ts";
import { summarizeMessageStage, type StageSummary } from "./themeSchedule.ts";

export interface RetryPendingUploadSeed {
  id: string;
  file_id: string;
  name: string;
  bytes: number;
  mime_type?: string;
  uploadedByMachine?: string;
}

export interface RetryMessageSendPayload {
  target_entity_id: string;
  body: string;
  in_reply_to: string | null;
  file_ids: string[];
  pending_uploads?: RetryPendingUploadSeed[];
  bundle_ref: BundleRef | null;
  context_refs?: ContextReference[];
  mentions?: string[];
  meta?: Record<string, unknown>;
}

export type BuildRetryPayloadResult =
  | { ok: true; payload: RetryMessageSendPayload }
  | { ok: false; reason: string };

/**
 * Runtime/delivery-attempt metadata keys that belong strictly to the original failed attempt
 * and MUST NOT be carried over into a freshly retried message.
 */
const EPHEMERAL_META_KEYS = new Set<string>([
  "core_message_id",
  "client_msg_id",
  "dedupe_key",
  "origin_client_post_id",
  "client_created_at_ms",
  "backfilled",
  "backfill",
  "failed_stage",
  "failed_before_send",
  "delivery_result",
  "delivery_status",
  "stream_status",
  "error_code",
  "burst_merged_count",
  "interrupted_mid_turn",
  "local_cursor_seq",
  "handled_by_machine",
  "source_machine",
  "source_peer",
  "cloud_sync",
  "logical_entity",
  "conversation_entity",
  "retry_of_msg_id",
  "retry_of_msg_ids",
]);

const MAX_RETRY_CHAIN_IDS = 16;
const SUPPRESSED_RETRIED_STORAGE_PREFIX = "catlink.suppressed_retried_msgs.v1:";
const MAX_SUPPRESSED_RETRIED_IDS = 300;

export function extractSupersededFailedMsgIds(
  meta: Record<string, unknown> | null | undefined
): string[] {
  if (!meta || typeof meta !== "object") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushId = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const id = raw.trim();
    if (!id || id.length > 200 || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  if (Array.isArray(meta.retry_of_msg_ids)) {
    for (const item of meta.retry_of_msg_ids) {
      pushId(item);
      if (out.length >= MAX_RETRY_CHAIN_IDS) break;
    }
  }
  if (out.length < MAX_RETRY_CHAIN_IDS) {
    pushId(meta.retry_of_msg_id);
  }
  return out;
}

export function mergeRetryOfMsgIdsIntoMeta(
  existingMeta: Record<string, unknown> | null | undefined,
  retryOfMsgId: string | null | undefined
): Record<string, unknown> | undefined {
  const cleanId = typeof retryOfMsgId === "string" ? retryOfMsgId.trim() : "";
  const base: Record<string, unknown> =
    existingMeta && typeof existingMeta === "object" ? { ...existingMeta } : {};
  if (!cleanId) {
    return Object.keys(base).length > 0 ? base : undefined;
  }
  const chain = extractSupersededFailedMsgIds(base);
  if (!chain.includes(cleanId)) {
    chain.push(cleanId);
  }
  const bounded = chain.slice(-MAX_RETRY_CHAIN_IDS);
  base.retry_of_msg_id = cleanId;
  base.retry_of_msg_ids = bounded;
  return base;
}

export function collectSupersededFailedMsgIds(
  messages: readonly CleanMessageView[],
  options?: {
    outboxItems?: readonly OutboxItem[] | null;
    localSuppressedIds?: ReadonlySet<string> | null;
  }
): Set<string> {
  const superseded = new Set<string>();
  if (options?.localSuppressedIds) {
    for (const id of options.localSuppressedIds) {
      if (typeof id === "string" && id.trim()) superseded.add(id.trim());
    }
  }
  for (const msg of messages) {
    const meta = msg.meta && typeof msg.meta === "object" ? msg.meta : null;
    for (const oldId of extractSupersededFailedMsgIds(meta)) {
      if (oldId !== msg.msg_id) {
        superseded.add(oldId);
      }
    }
  }
  if (Array.isArray(options?.outboxItems)) {
    for (const item of options.outboxItems) {
      const meta = item.meta && typeof item.meta === "object" ? item.meta : null;
      for (const oldId of extractSupersededFailedMsgIds(meta)) {
        superseded.add(oldId);
      }
    }
  }
  return superseded;
}

/**
 * Hides outgoing failed messages that have already been superseded by a retried send
 * (either via durable `meta.retry_of_msg_id(s)` on a subsequent message / queued outbox item,
 * or via local immediate suppression after retry handoff). Never hides non-owner or delivered messages.
 */
export function filterSupersededFailedMessages(
  messages: readonly CleanMessageView[],
  options: {
    ownerPeerId?: string | null;
    selfUid?: string | null;
    isFriendChat?: boolean;
    outboxItems?: readonly OutboxItem[] | null;
    localSuppressedIds?: ReadonlySet<string> | null;
  }
): CleanMessageView[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const supersededIds = collectSupersededFailedMsgIds(messages, {
    outboxItems: options.outboxItems,
    localSuppressedIds: options.localSuppressedIds,
  });
  if (supersededIds.size === 0) {
    return messages as CleanMessageView[];
  }
  let changed = false;
  const filtered: CleanMessageView[] = [];
  for (const msg of messages) {
    if (
      supersededIds.has(msg.msg_id) &&
      isOwnerMessage(msg, options.ownerPeerId, options.selfUid) &&
      isMessageDeliveryFailed(msg, { isFriendChat: options.isFriendChat })
    ) {
      changed = true;
      continue;
    }
    filtered.push(msg);
  }
  return changed ? filtered : (messages as CleanMessageView[]);
}

function resolveSuppressedStorageKey(scope: string | null | undefined): string {
  const clean = typeof scope === "string" ? scope.trim() : "";
  return `${SUPPRESSED_RETRIED_STORAGE_PREFIX}${clean || "default"}`;
}

export function loadSuppressedRetriedMsgIds(scope: string | null | undefined): Set<string> {
  if (typeof window === "undefined" || !window.localStorage) return new Set();
  try {
    const raw = window.localStorage.getItem(resolveSuppressedStorageKey(scope));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.trim()) {
        out.add(item.trim());
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export function rememberSuppressedRetriedMsgId(
  scope: string | null | undefined,
  msgId: string
): Set<string> {
  const cleanId = msgId.trim();
  const next = loadSuppressedRetriedMsgIds(scope);
  if (!cleanId) return next;
  next.delete(cleanId);
  next.add(cleanId);
  const arr = Array.from(next).slice(-MAX_SUPPRESSED_RETRIED_IDS);
  const bounded = new Set(arr);
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(resolveSuppressedStorageKey(scope), JSON.stringify(arr));
    } catch {
      // ignore quota errors
    }
  }
  return bounded;
}

export function clearSuppressedRetriedMsgIds(scope?: string | null): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (scope && scope.trim()) {
      window.localStorage.removeItem(resolveSuppressedStorageKey(scope));
      return;
    }
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(SUPPRESSED_RETRIED_STORAGE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // ignore storage errors
  }
}

function extractUploadedAttachmentSeeds(
  msg: CleanMessageView,
  meta: Record<string, unknown> | undefined
): RetryPendingUploadSeed[] {
  const seen = new Set<string>();
  const seeds: RetryPendingUploadSeed[] = [];
  const sourceMachine =
    (typeof meta?.handled_by_machine === "string" && meta.handled_by_machine.trim()) ||
    (typeof meta?.source_machine === "string" && meta.source_machine.trim()) ||
    (typeof msg.from_machine === "string" && msg.from_machine.trim()) ||
    undefined;

  if (meta && Array.isArray(meta.attachments)) {
    for (const raw of meta.attachments) {
      if (!raw || typeof raw !== "object") continue;
      const att = raw as Partial<SafeAttachmentMeta>;
      const fid = typeof att.file_id === "string" ? att.file_id.trim() : "";
      if (!fid || seen.has(fid)) continue;
      seen.add(fid);
      seeds.push({
        id: `retry_att_${fid}`,
        file_id: fid,
        name:
          typeof att.name === "string" && att.name.trim()
            ? att.name.trim()
            : "attachment.bin",
        bytes:
          typeof att.bytes === "number" && Number.isFinite(att.bytes) && att.bytes > 0
            ? Math.floor(att.bytes)
            : 0,
        ...(typeof att.mime_type === "string" && att.mime_type.trim()
          ? { mime_type: att.mime_type.trim() }
          : {}),
        ...(sourceMachine ? { uploadedByMachine: sourceMachine } : {}),
      });
    }
  }

  // Fallback for voice-only messages where file_id lives only in meta.voice.file_id
  if (meta?.voice && typeof meta.voice === "object") {
    const voice = meta.voice as Record<string, unknown>;
    const vFid = typeof voice.file_id === "string" ? voice.file_id.trim() : "";
    if (vFid && !seen.has(vFid)) {
      seen.add(vFid);
      seeds.push({
        id: `retry_voice_${vFid}`,
        file_id: vFid,
        name:
          typeof voice.name === "string" && voice.name.trim()
            ? voice.name.trim()
            : "voice-message.webm",
        bytes:
          typeof voice.bytes === "number" && Number.isFinite(voice.bytes) && voice.bytes > 0
            ? Math.floor(voice.bytes)
            : 0,
        mime_type:
          typeof voice.mime_type === "string" && voice.mime_type.trim()
            ? voice.mime_type.trim()
            : "audio/webm",
        ...(sourceMachine ? { uploadedByMachine: sourceMachine } : {}),
      });
    }
  }

  return seeds;
}

function extractUniqueMentions(meta: Record<string, unknown> | undefined): string[] {
  if (!meta || !Array.isArray(meta.mentions)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of meta.mentions) {
    if (typeof m === "string" && m.trim() && !seen.has(m.trim())) {
      seen.add(m.trim());
      out.push(m.trim());
    }
  }
  return out;
}

function extractSanitizedContextRefs(
  meta: Record<string, unknown> | undefined
): ContextReference[] {
  if (!meta || !Array.isArray(meta.context_refs)) return [];
  const stripped = stripContextRefPreviewItems(
    meta.context_refs as unknown as Array<Record<string, unknown>>
  );
  if (!Array.isArray(stripped)) return [];
  return stripped as unknown as ContextReference[];
}

function hasFriendEncryptedMedia(
  msg: CleanMessageView,
  meta: Record<string, unknown> | undefined
): boolean {
  if (msg.bundle_ref && msg.bundle_ref.bundle_id) return true;
  if (!meta) return false;
  if (Array.isArray(meta.attachments) && meta.attachments.length > 0) return true;
  if (meta.voice && typeof meta.voice === "object") return true;
  return false;
}

export function extractMessageDedupeKeyForRetry(msg: CleanMessageView): string | null {
  if (typeof msg.dedupe_key === "string" && msg.dedupe_key.trim()) {
    return msg.dedupe_key.trim();
  }
  const meta = msg.meta && typeof msg.meta === "object" ? msg.meta : null;
  if (!meta) return null;
  for (const key of ["dedupe_key", "client_msg_id", "origin_client_post_id"] as const) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function isMessageDeliveryFailed(
  msg: CleanMessageView,
  options: { isFriendChat?: boolean; stageSummary?: StageSummary }
): boolean {
  if (options.isFriendChat) {
    if (msg.social_receipt) {
      return msg.social_receipt === "failed";
    }
    return Array.isArray(msg.states) && msg.states.some((st) => st.result === "failed");
  }
  const summary = options.stageSummary ?? summarizeMessageStage(msg);
  return summary.tone === "danger";
}

export function canRetryFailedMessage(
  msg: CleanMessageView,
  options: {
    isOut: boolean;
    isFriendChat?: boolean;
    stageSummary?: StageSummary;
  }
): boolean {
  if (!options.isOut) return false;
  if (!isMessageDeliveryFailed(msg, options)) return false;

  const hasBody = typeof msg.body === "string" && msg.body.trim().length > 0;
  const meta = msg.meta && typeof msg.meta === "object" ? msg.meta : undefined;
  const hasSticker = Boolean(meta?.sticker && typeof meta.sticker === "object");

  if (options.isFriendChat) {
    // Friend E2EE media payloads (images, files, voice notes — whose body is "[语音消息]")
    // are encrypted per-attempt and cannot be silently stripped into plain text on retry.
    if (hasFriendEncryptedMedia(msg, meta)) return false;
    return hasBody || hasSticker;
  }

  const hasFileIds = extractUploadedAttachmentSeeds(msg, meta).length > 0;
  const hasBundle = Boolean(msg.bundle_ref && msg.bundle_ref.bundle_id);
  const hasVoice = Boolean(meta?.voice && typeof meta.voice === "object");
  const hasContextRefs = extractSanitizedContextRefs(meta).length > 0;
  const hasMentions = extractUniqueMentions(meta).length > 0;

  return (
    hasBody ||
    hasFileIds ||
    hasBundle ||
    hasSticker ||
    hasVoice ||
    hasContextRefs ||
    hasMentions
  );
}

export function buildRetryPayloadFromFailedMessage(
  msg: CleanMessageView,
  targetEntityId: string,
  options?: { isFriendChat?: boolean }
): BuildRetryPayloadResult {
  const cleanTargetId = (targetEntityId || msg.target_entity || "").trim();
  if (!cleanTargetId) {
    return { ok: false, reason: "无法识别目标会话，暂不能重试发送" };
  }

  const isFriendChat = Boolean(options?.isFriendChat);
  const rawMeta = msg.meta && typeof msg.meta === "object" ? msg.meta : {};
  const body = typeof msg.body === "string" ? msg.body : "";

  if (isFriendChat && hasFriendEncryptedMedia(msg, rawMeta)) {
    return {
      ok: false,
      reason: "好友图片/文件/语音附件暂不支持一键重发，请重新选择后发送",
    };
  }

  const uploadSeeds = isFriendChat ? [] : extractUploadedAttachmentSeeds(msg, rawMeta);
  const fileIds = uploadSeeds.map((u) => u.file_id);
  const bundleRef =
    !isFriendChat && fileIds.length === 0 && msg.bundle_ref && msg.bundle_ref.bundle_id
      ? msg.bundle_ref
      : null;
  const contextRefs = isFriendChat ? [] : extractSanitizedContextRefs(rawMeta);
  const mentions = isFriendChat ? [] : extractUniqueMentions(rawMeta);

  const cleanedMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    if (EPHEMERAL_META_KEYS.has(k)) continue;
    if (k === "context_refs_preview") continue;
    // Always omit stale meta.attachments so Bridge rebuilds authoritative metadata from real file_ids
    // (prevents phantom image/file cards if an attachment is missing or offline-queued).
    if (k === "attachments") continue;
    if (isFriendChat && (k === "context_refs" || k === "mentions" || k === "voice" || k === "reply_preview")) {
      continue;
    }
    cleanedMeta[k] = v;
  }

  if (contextRefs.length > 0) {
    cleanedMeta.context_refs = contextRefs;
  } else {
    delete cleanedMeta.context_refs;
  }
  if (mentions.length > 0) {
    cleanedMeta.mentions = mentions;
  } else {
    delete cleanedMeta.mentions;
  }

  const sanitizedMeta =
    sanitizeOutgoingMetaContextRefs(cleanedMeta, { dropContextRefs: isFriendChat }) ?? {};

  // Carry cross-device retry lineage for non-friend messages so both mobile and desktop
  // automatically hide the superseded failed bubble once the retried message lands.
  if (!isFriendChat && typeof msg.msg_id === "string" && msg.msg_id.trim()) {
    const priorChain = extractSupersededFailedMsgIds(rawMeta);
    const nextChain = [...priorChain.filter((id) => id !== msg.msg_id.trim()), msg.msg_id.trim()].slice(
      -MAX_RETRY_CHAIN_IDS
    );
    sanitizedMeta.retry_of_msg_id = msg.msg_id.trim();
    sanitizedMeta.retry_of_msg_ids = nextChain;
  }

  const hasSticker = Boolean(sanitizedMeta.sticker && typeof sanitizedMeta.sticker === "object");
  const hasVoice = !isFriendChat && Boolean(sanitizedMeta.voice && typeof sanitizedMeta.voice === "object");

  if (isFriendChat) {
    if (!body.trim() && !hasSticker) {
      return {
        ok: false,
        reason: "该好友消息没有可重发的文字或表情内容",
      };
    }
  } else {
    const hasContent =
      body.trim().length > 0 ||
      fileIds.length > 0 ||
      Boolean(bundleRef) ||
      contextRefs.length > 0 ||
      mentions.length > 0 ||
      hasSticker ||
      hasVoice;
    if (!hasContent) {
      return { ok: false, reason: "该消息没有可重发的文字或附件内容" };
    }
  }

  const resolvedInReplyTo =
    (typeof msg.in_reply_to === "string" && msg.in_reply_to.trim()) ||
    extractReplyPreviewMeta(rawMeta)?.msg_id ||
    null;

  return {
    ok: true,
    payload: {
      target_entity_id: cleanTargetId,
      body,
      in_reply_to: resolvedInReplyTo,
      file_ids: fileIds,
      ...(uploadSeeds.length > 0 ? { pending_uploads: uploadSeeds } : {}),
      bundle_ref: bundleRef,
      ...(contextRefs.length > 0 ? { context_refs: contextRefs } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(Object.keys(sanitizedMeta).length > 0 ? { meta: sanitizedMeta } : {}),
    },
  };
}

/**
 * If an existing Outbox item still holds this failed message (e.g. preserving local
 * un-evicted attachment blobs/vault files), return it so retrying reuses the durable queue item
 * instead of spawning a duplicate entry.
 */
export function findRetriableOutboxMatch(
  msg: CleanMessageView,
  outboxItems: OutboxItem[] | undefined
): OutboxItem | null {
  if (!Array.isArray(outboxItems) || outboxItems.length === 0) return null;
  const dedupeKey = extractMessageDedupeKeyForRetry(msg);
  if (!dedupeKey) return null;
  return (
    outboxItems.find(
      (it) =>
        it.dedupeKey === dedupeKey &&
        it.status !== "sending" &&
        (!msg.target_entity || !it.targetEntityId || it.targetEntityId === msg.target_entity || msg.target_entity === "P_owner")
    ) ?? null
  );
}
