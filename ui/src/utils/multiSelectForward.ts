import type { CleanMessageView } from "../api/types.ts";
import { formatFullTimestamp } from "./dateFormat.ts";
import { resolveValidClientCreatedAtMs } from "./messagePreview.ts";
import {
  TRANSFER_ENTITY_ID,
  isOwnerMessage,
  resolveSafeMessageSenderTitle,
} from "./entityHelpers.ts";
import {
  buildInAppForwardPayloadFromMessage,
  type IncomingShareFileItem,
  type IncomingSharePayload,
} from "./incomingShare.ts";

export const MAX_MULTI_FORWARD_FILES = 20;
export const MAX_MULTI_SELECT_MESSAGES = 30;

export interface BuildCombinedForwardPayloadParams {
  messages: CleanMessageView[];
  sourceEntityId?: string;
  sourceTitle?: string;
  ownerPeerId?: string;
  selfUid?: string | null;
  ownerDisplayName?: string;
  resolveSenderName?: (msg: CleanMessageView) => string;
  maxFiles?: number;
}

export interface BuildIndividualForwardPayloadsParams {
  messages: CleanMessageView[];
  sourceEntityId?: string;
}

export interface IndividualForwardPayloadsResult {
  payloads: IncomingSharePayload[];
  skippedCount: number;
}

export interface BuildBatchCopyTextParams {
  messages: CleanMessageView[];
  sourceTitle?: string;
  ownerPeerId?: string;
  selfUid?: string | null;
  ownerDisplayName?: string;
  resolveSenderName?: (msg: CleanMessageView) => string;
}

interface ExtractedMessageEntry {
  message: CleanMessageView;
  payload: IncomingSharePayload;
  text: string;
  files: IncomingShareFileItem[];
  senderName: string;
  senderKey: string;
  timeText: string;
}

function sanitizeSingleLine(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeTimestamp(ts: number | null | undefined): number {
  return typeof ts === "number" && Number.isFinite(ts) ? ts : 0;
}

/**
 * Deduplicates messages by non-empty `msg_id` (keeping first occurrence) and sorts
 * them strictly by `created_at_ms` ascending while preserving original order on ties.
 */
function normalizeChronologicalMessages(messages: CleanMessageView[]): CleanMessageView[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const indexed: Array<{ msg: CleanMessageView; index: number; ts: number }> = [];
  const seenMsgIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const msgId = typeof msg.msg_id === "string" ? msg.msg_id : "";
    if (msgId) {
      if (seenMsgIds.has(msgId)) continue;
      seenMsgIds.add(msgId);
    }
    const effectiveTs = resolveValidClientCreatedAtMs(
      msg.meta as Record<string, unknown> | undefined,
      normalizeTimestamp(msg.created_at_ms),
      (msg as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
    );
    indexed.push({
      msg,
      index: i,
      ts: effectiveTs,
    });
  }

  indexed.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.index - b.index;
  });

  return indexed.map((item) => item.msg);
}

/**
 * Filters `messages` by `selectedIds`, deduplicates by `msg_id`, and returns a new array
 * strictly sorted by `created_at_ms` ascending (preserving original order for equal timestamps).
 */
export function sortSelectedMessagesChronologically(
  messages: CleanMessageView[],
  selectedIds: ReadonlySet<string> | string[]
): CleanMessageView[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const idSet = new Set<string>();
  if (Array.isArray(selectedIds)) {
    for (const id of selectedIds) {
      if (typeof id === "string" && id.length > 0) {
        idSet.add(id);
      }
    }
  } else if (selectedIds && typeof selectedIds.forEach === "function") {
    selectedIds.forEach((id) => {
      if (typeof id === "string" && id.length > 0) {
        idSet.add(id);
      }
    });
  }

  if (idSet.size === 0) return [];

  const matched: CleanMessageView[] = [];
  const seenMsgIds = new Set<string>();
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const msgId = typeof msg.msg_id === "string" ? msg.msg_id : "";
    if (!msgId || !idSet.has(msgId) || seenMsgIds.has(msgId)) continue;
    seenMsgIds.add(msgId);
    matched.push(msg);
  }

  return normalizeChronologicalMessages(matched);
}

function resolveSenderAttribution(
  msg: CleanMessageView,
  options: {
    sourceTitle?: string;
    ownerPeerId?: string;
    selfUid?: string | null;
    ownerDisplayName?: string;
    resolveSenderName?: (msg: CleanMessageView) => string;
  }
): { senderName: string; senderKey: string } {
  const isOwner = isOwnerMessage(msg, options.ownerPeerId, options.selfUid);
  let senderName = "";

  if (options.resolveSenderName) {
    senderName = sanitizeSingleLine(options.resolveSenderName(msg));
  }

  if (!senderName) {
    if (isOwner) {
      senderName =
        sanitizeSingleLine(options.ownerDisplayName) ||
        sanitizeSingleLine(msg.sender_display?.title) ||
        "我";
    } else {
      senderName =
        sanitizeSingleLine(resolveSafeMessageSenderTitle(msg, options.sourceTitle)) ||
        "对话成员";
    }
  }

  let senderKey: string;
  if (isOwner) {
    senderKey = `owner:${senderName}`;
  } else if (typeof msg.sender_uid === "string" && msg.sender_uid.trim()) {
    senderKey = `uid:${msg.sender_uid.trim().toLowerCase()}|${senderName}`;
  } else if (typeof msg.from_peer === "string" && msg.from_peer.trim()) {
    senderKey = `peer:${msg.from_peer.trim()}|${senderName}`;
  } else {
    senderKey = `name:${senderName}`;
  }

  return { senderName, senderKey };
}

function isAudioAttachment(file: IncomingShareFileItem, hasVoiceMeta: boolean): boolean {
  if (hasVoiceMeta && !file.is_image) return true;
  return file.mime_type.toLowerCase().startsWith("audio/");
}

function formatAttachmentSummary(
  files: IncomingShareFileItem[],
  hasVoiceMeta = false
): string {
  if (files.length === 0) return "";
  const allImages = files.every((f) => f.is_image);
  const allAudio = !allImages && files.every((f) => isAudioAttachment(f, hasVoiceMeta));
  const anyImages = files.some((f) => f.is_image);
  const anyNonImages = files.some((f) => !f.is_image);

  const label = allImages
    ? "图片"
    : allAudio
      ? "语音"
      : anyImages && anyNonImages
        ? "图片/附件"
        : "附件";

  const maxListed = 3;
  const listedNames = files
    .slice(0, maxListed)
    .map((f) => sanitizeSingleLine(f.name) || "未命名文件");
  if (files.length <= maxListed) {
    return `[${label}: ${listedNames.join(", ")}]`;
  }
  return `[${label}: ${listedNames.join(", ")} 等 ${files.length} 个]`;
}

function getFileDedupeKey(file: IncomingShareFileItem): string {
  const fileId = typeof file.file_id === "string" ? file.file_id.trim() : "";
  if (fileId) return `fid:${fileId}`;
  const url = typeof file.url === "string" ? file.url.trim() : "";
  if (url) return `url:${url}`;
  const sourceUrl = typeof file.source_url === "string" ? file.source_url.trim() : "";
  if (sourceUrl) return `src:${sourceUrl}`;
  return `id:${file.id}`;
}

function resolveEffectiveMaxFiles(rawMaxFiles?: number): number {
  if (typeof rawMaxFiles === "number" && Number.isFinite(rawMaxFiles) && rawMaxFiles >= 1) {
    return Math.floor(rawMaxFiles);
  }
  return MAX_MULTI_FORWARD_FILES;
}

/**
 * Merges multiple selected messages (in chronological order) into a single `IncomingSharePayload`
 * (`mode: "forward"`), preserving clean single-text formatting when appropriate, deduplicating
 * files by `file_id` (priority) or `url`, and capping attachments at `maxFiles`.
 */
export function buildCombinedForwardPayload(
  params: BuildCombinedForwardPayloadParams
): IncomingSharePayload | null {
  const orderedMessages = normalizeChronologicalMessages(params.messages);
  if (orderedMessages.length === 0) return null;

  const explicitSourceEntityId = params.sourceEntityId?.trim() || undefined;
  const inferredSourceEntityId =
    explicitSourceEntityId ||
    orderedMessages.find((m) => typeof m.target_entity === "string" && m.target_entity.trim())
      ?.target_entity?.trim() ||
    undefined;
  const isTransferSource = inferredSourceEntityId === TRANSFER_ENTITY_ID;

  const entries: ExtractedMessageEntry[] = [];
  for (const msg of orderedMessages) {
    const payload = buildInAppForwardPayloadFromMessage({
      message: msg,
      sourceEntityId: explicitSourceEntityId,
    });
    if (!payload) continue;
    const { senderName, senderKey } = resolveSenderAttribution(msg, {
      sourceTitle: params.sourceTitle,
      ownerPeerId: params.ownerPeerId,
      selfUid: params.selfUid,
      ownerDisplayName: params.ownerDisplayName,
      resolveSenderName: params.resolveSenderName,
    });
    entries.push({
      message: msg,
      payload,
      text: payload.text.trim(),
      files: payload.files,
      senderName,
      senderKey,
      timeText: formatFullTimestamp(
        resolveValidClientCreatedAtMs(
          msg.meta as Record<string, unknown> | undefined,
          msg.created_at_ms,
          (msg as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
        )
      ),
    });
  }

  if (entries.length === 0) return null;

  // Deduplicate files across all selected messages in chronological order
  const dedupedFiles: IncomingShareFileItem[] = [];
  const seenFileKeys = new Set<string>();
  const skippedReasonSet = new Set<string>();

  for (const entry of entries) {
    for (const reason of entry.payload.skipped_reasons) {
      if (reason.trim()) skippedReasonSet.add(reason.trim());
    }
    for (const file of entry.files) {
      const key = getFileDedupeKey(file);
      if (seenFileKeys.has(key)) continue;
      seenFileKeys.add(key);
      dedupedFiles.push(file);
    }
  }

  const effectiveMaxFiles = resolveEffectiveMaxFiles(params.maxFiles);
  let cappedFiles = dedupedFiles;
  if (dedupedFiles.length > effectiveMaxFiles) {
    const omittedCount = dedupedFiles.length - effectiveMaxFiles;
    cappedFiles = dedupedFiles.slice(0, effectiveMaxFiles);
    skippedReasonSet.add(
      `合并转发最多附带 ${effectiveMaxFiles} 个文件，已自动截取前 ${effectiveMaxFiles} 个（省略 ${omittedCount} 个）`
    );
  }

  const now = Date.now();
  const nonce = Math.random().toString(36).slice(2, 8);
  const finalFiles: IncomingShareFileItem[] = cappedFiles.map((file, idx) => ({
    ...file,
    id: `mf_${idx + 1}_${nonce}`,
  }));

  // Assemble combined text
  const textEntries = entries.filter((e) => e.text.length > 0);
  const uniqueSenders = new Set(entries.map((e) => e.senderKey));
  const isSingleSender = uniqueSenders.size <= 1;

  let combinedText = "";
  if (textEntries.length === 0) {
    // Pure media/attachments batch: keep text empty to avoid noisy placeholders
    combinedText = "";
  } else if (textEntries.length === 1 && (isSingleSender || isTransferSource)) {
    // Single text message with single sender (or from File Transfer Assistant): preserve clean body directly
    combinedText = textEntries[0].text;
  } else {
    const blocks: string[] = [];
    for (const entry of entries) {
      const header = entry.timeText
        ? `[${entry.senderName} ${entry.timeText}]`
        : `[${entry.senderName}]`;
      const bodyPart =
        entry.text ||
        formatAttachmentSummary(entry.files, Boolean(entry.payload.voice_meta));
      if (!bodyPart) continue;
      blocks.push(`${header}\n${bodyPart}`);
    }

    if (entries.length === 1) {
      combinedText = textEntries[0].text;
    } else {
      const cleanSourceTitle =
        sanitizeSingleLine(params.sourceTitle) ||
        (isTransferSource ? "文件传输助手" : "");
      const titleLine = cleanSourceTitle
        ? `【合并转发 · ${cleanSourceTitle}（${entries.length} 条消息）】`
        : `【合并转发（${entries.length} 条消息）】`;
      combinedText = blocks.length > 0 ? `${titleLine}\n\n${blocks.join("\n\n")}` : "";
    }
  }

  if (!combinedText && finalFiles.length === 0) {
    return null;
  }

  const preservedVoiceMeta =
    entries.length === 1 && entries[0].payload.voice_meta
      ? { ...entries[0].payload.voice_meta }
      : undefined;

  return {
    batch_id: `mfw_${now.toString(36)}_${nonce}`,
    created_at_ms: now,
    mode: "forward",
    ...(inferredSourceEntityId ? { source_entity_id: inferredSourceEntityId } : {}),
    text: combinedText,
    subject: "",
    files: finalFiles,
    skipped_reasons: Array.from(skippedReasonSet),
    ...(preservedVoiceMeta ? { voice_meta: preservedVoiceMeta } : {}),
  };
}

/**
 * Generates an independent `IncomingSharePayload` for each selected message (in chronological
 * order), filtering out empty/non-forwardable messages and counting skipped ones.
 */
export function buildIndividualForwardPayloads(
  params: BuildIndividualForwardPayloadsParams
): IndividualForwardPayloadsResult {
  const orderedMessages = normalizeChronologicalMessages(params.messages);
  if (orderedMessages.length === 0) {
    return { payloads: [], skippedCount: 0 };
  }

  const explicitSourceEntityId = params.sourceEntityId?.trim() || undefined;
  const payloads: IncomingSharePayload[] = [];
  const seenBatchIds = new Set<string>();
  let skippedCount = 0;

  for (let i = 0; i < orderedMessages.length; i++) {
    const msg = orderedMessages[i];
    const payload = buildInAppForwardPayloadFromMessage({
      message: msg,
      sourceEntityId: explicitSourceEntityId,
    });
    if (!payload) {
      skippedCount += 1;
      continue;
    }
    let batchId = payload.batch_id;
    if (seenBatchIds.has(batchId)) {
      batchId = `${batchId}_${i + 1}`;
    }
    seenBatchIds.add(batchId);
    payloads.push(batchId === payload.batch_id ? payload : { ...payload, batch_id: batchId });
  }

  return { payloads, skippedCount };
}

/**
 * Formats selected messages (in chronological order) into clean, readable plain text for
 * clipboard copying. A single text message returns its clean body verbatim; multiple messages
 * are segmented with `Sender (Time):` headers and body/attachment summaries.
 */
export function buildBatchCopyText(params: BuildBatchCopyTextParams): string {
  const orderedMessages = normalizeChronologicalMessages(params.messages);
  if (orderedMessages.length === 0) return "";

  const entries: ExtractedMessageEntry[] = [];
  for (const msg of orderedMessages) {
    const payload = buildInAppForwardPayloadFromMessage({ message: msg });
    if (!payload) continue;
    const { senderName, senderKey } = resolveSenderAttribution(msg, {
      sourceTitle: params.sourceTitle,
      ownerPeerId: params.ownerPeerId,
      selfUid: params.selfUid,
      ownerDisplayName: params.ownerDisplayName,
      resolveSenderName: params.resolveSenderName,
    });
    entries.push({
      message: msg,
      payload,
      text: payload.text.trim(),
      files: payload.files,
      senderName,
      senderKey,
      timeText: formatFullTimestamp(
        resolveValidClientCreatedAtMs(
          msg.meta as Record<string, unknown> | undefined,
          msg.created_at_ms,
          (msg as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
        )
      ),
    });
  }

  if (entries.length === 0) return "";

  if (entries.length === 1) {
    const only = entries[0];
    if (only.text) {
      return only.text;
    }
    return formatAttachmentSummary(only.files, Boolean(only.payload.voice_meta));
  }

  const sections: string[] = [];
  for (const entry of entries) {
    const header = entry.timeText
      ? `${entry.senderName} (${entry.timeText}):`
      : `${entry.senderName}:`;
    const attachmentSummary = formatAttachmentSummary(
      entry.files,
      Boolean(entry.payload.voice_meta)
    );
    const contentParts: string[] = [];
    if (entry.text) contentParts.push(entry.text);
    if (attachmentSummary) contentParts.push(attachmentSummary);
    if (contentParts.length === 0) continue;
    sections.push(`${header}\n${contentParts.join("\n")}`);
  }

  return sections.join("\n\n");
}
