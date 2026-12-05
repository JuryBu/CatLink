import {
  AlertCircle,
  ArrowUpRight,
  AtSign,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  FolderSync,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Reply,
  Volume2,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type {
  CleanMessageView,
  ContextReference,
  DeliveryStage,
  SafeAttachmentMeta,
  StateTrackEntry,
} from "../api/types";
import {
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  parseEntityCoordinates,
} from "../utils/entityHelpers";
import { parseMessageBlocks } from "../utils/markdownLite";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import {
  STAGE_LABELS,
  formatBytes,
  formatShortTime,
  summarizeMessageStage,
  type StageSummary,
} from "../utils/themeSchedule";
import type { LightboxImageItem } from "./ImageLightboxModal";

export interface MessageBubbleProps {
  message: CleanMessageView;
  isOut: boolean;
  repliedMessage?: CleanMessageView;
  entityTitle: string;
  ownerDisplayName: string;
  compactBubbles: boolean;
  autoDownloadMedia?: boolean;
  voiceToTextEnabled?: boolean;
  entityAvatarDataUrl: string | null;
  ownerAvatarDataUrl: string | null;
  expandedTrack: boolean;
  copiedKey: string | null;
  buildFileUrl: (fileId: string) => string;
  buildEntryUrl: (bundleId: string, entryName: string) => string;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  onClickEntityAvatar: () => void;
  onReply: (msg: CleanMessageView) => void;
  onToggleExpandTrack: (msgId: string) => void;
  onCopyCode: (key: string, text: string) => void;
  onOpenLightbox: (images: LightboxImageItem[], initialIndex: number) => void;
  onJumpToEntity?: (entityId: string, ref?: ContextReference) => void;
}

interface UnifiedAttachment {
  key: string;
  fileId?: string;
  name: string;
  bytes: number;
  mime?: string;
  url: string;
  rawUrl?: string;
  kind?: "image" | "voice" | "sticker" | "file";
  durationMs?: number;
  transcript?: string;
}

interface StickerMeta {
  label: string;
  dataUrl: string;
}

interface VoiceMeta {
  file_id?: string;
  duration_ms?: number;
  transcript?: string;
  mime_type?: string;
  name?: string;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const AUDIO_EXT_RE = /\.(webm|ogg|wav|mp3|m4a|opus|aac)$/i;
const WAVE_BAR_HEIGHTS = [34, 62, 92, 54, 80, 100, 68, 44, 76, 58, 38];

/** Module-level singleton so clicking a new voice bar pauses any previously playing one */
let activePlayingAudio: HTMLAudioElement | null = null;

function extractStickerMeta(meta: Record<string, unknown> | undefined): StickerMeta | null {
  if (!meta || typeof meta !== "object") return null;
  const raw = meta.sticker;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rawDataUrl =
    typeof rec.data_url === "string"
      ? rec.data_url
      : typeof rec.dataUrl === "string"
        ? rec.dataUrl
        : "";
  const safeDataUrl = sanitizeRasterImageDataUrl(rawDataUrl);
  if (!safeDataUrl) return null;
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : "表情包";
  return { label, dataUrl: safeDataUrl };
}

function extractVoiceMeta(meta: Record<string, unknown> | undefined): VoiceMeta | null {
  if (!meta || typeof meta !== "object") return null;
  const raw = meta.voice;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  return {
    file_id: typeof rec.file_id === "string" ? rec.file_id : undefined,
    duration_ms: typeof rec.duration_ms === "number" ? rec.duration_ms : undefined,
    transcript: typeof rec.transcript === "string" ? rec.transcript : undefined,
    mime_type: typeof rec.mime_type === "string" ? rec.mime_type : undefined,
    name: typeof rec.name === "string" ? rec.name : undefined,
  };
}

function extractMentions(meta: Record<string, unknown> | undefined): string[] {
  if (!meta || typeof meta !== "object") return [];
  const raw = meta.mentions;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/^@+/, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function extractContextRefs(meta: Record<string, unknown> | undefined): ContextReference[] {
  if (!meta || typeof meta !== "object") return [];
  const raw = Array.isArray(meta.context_refs)
    ? meta.context_refs
    : Array.isArray(meta.context_refs_preview)
      ? meta.context_refs_preview
      : null;
  if (!raw) return [];
  const out: ContextReference[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const kind = rec.kind === "transfer" ? "transfer" : rec.kind === "conversation" ? "conversation" : null;
    if (!kind) continue;
    const fileIds = Array.isArray(rec.file_ids)
      ? rec.file_ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const messageIds = Array.isArray(rec.message_ids)
      ? rec.message_ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const rawEntityId = typeof rec.entity_id === "string" ? rec.entity_id : undefined;
    const rawMachineId = typeof rec.machine_id === "string" ? rec.machine_id : undefined;
    const rawHost = typeof rec.host === "string" ? rec.host : undefined;
    const rawConvId = typeof rec.conversation_id === "string" ? rec.conversation_id : undefined;
    const parsedCoords =
      kind === "conversation"
        ? parseEntityCoordinates({
            entity_id: rawEntityId,
            machine_id: rawMachineId,
            host: rawHost,
            conversation_id: rawConvId,
          })
        : {};
    out.push({
      id: typeof rec.id === "string" ? rec.id : undefined,
      kind,
      entity_id: rawEntityId,
      file_ids: fileIds && fileIds.length > 0 ? fileIds : undefined,
      message_ids: messageIds && messageIds.length > 0 ? messageIds : undefined,
      recent_rounds: typeof rec.recent_rounds === "number" ? rec.recent_rounds : undefined,
      machine_id: parsedCoords.machine_id ?? rawMachineId,
      host: parsedCoords.host ?? rawHost,
      conversation_id: parsedCoords.conversation_id ?? rawConvId,
      workspace: typeof rec.workspace === "string" ? rec.workspace : undefined,
      title: typeof rec.title === "string" ? rec.title : undefined,
      label: typeof rec.label === "string" ? rec.label : undefined,
      preview: typeof rec.preview === "string" ? rec.preview : undefined,
    });
  }
  return out;
}

function formatContextRefDepth(ref: ContextReference): string {
  if (ref.message_ids && ref.message_ids.length > 0) {
    return `指定 ${ref.message_ids.length} 条`;
  }
  if (typeof ref.recent_rounds === "number" && ref.recent_rounds > 0) {
    return `近 ${ref.recent_rounds} 轮`;
  }
  return "0 轮坐标";
}

function isAudioItem(item: UnifiedAttachment, voiceFileId?: string): boolean {
  if (item.kind === "voice") return true;
  if (voiceFileId && item.fileId && item.fileId === voiceFileId) return true;
  if (item.mime && item.mime.toLowerCase().includes("audio/")) return true;
  if (AUDIO_EXT_RE.test(item.name)) return true;
  return false;
}

function isImageItem(item: UnifiedAttachment): boolean {
  if (item.kind === "image") return true;
  if (item.kind === "voice" || item.kind === "file") return false;
  if (item.mime && item.mime.toLowerCase().startsWith("image/") && !item.mime.toLowerCase().includes("svg")) {
    return true;
  }
  return IMAGE_EXT_RE.test(item.name);
}

function formatVoiceDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return `--"`;
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}"`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}'${String(sec).padStart(2, "0")}"`;
}

export function MessageBubble({
  message,
  isOut,
  repliedMessage,
  entityTitle,
  ownerDisplayName,
  compactBubbles,
  autoDownloadMedia = true,
  voiceToTextEnabled = false,
  entityAvatarDataUrl,
  ownerAvatarDataUrl,
  expandedTrack,
  copiedKey,
  buildFileUrl,
  buildEntryUrl,
  loadCachedImageUrl,
  onClickEntityAvatar,
  onReply,
  onToggleExpandTrack,
  onCopyCode,
  onOpenLightbox,
  onJumpToEntity,
}: MessageBubbleProps): JSX.Element {
  const stageSummary = useMemo(() => summarizeMessageStage(message), [message]);
  const sticker = useMemo(() => extractStickerMeta(message.meta), [message.meta]);
  const voiceMeta = useMemo(() => extractVoiceMeta(message.meta), [message.meta]);
  const mentions = useMemo(() => extractMentions(message.meta), [message.meta]);
  const contextRefs = useMemo(() => extractContextRefs(message.meta), [message.meta]);

  const isTransferMessage =
    message.target_entity === TRANSFER_ENTITY_ID ||
    message.meta?.logical_entity === TRANSFER_ENTITY_ID ||
    message.meta?.conversation_entity === TRANSFER_ENTITY_ID;

  const isInterruptedMidTurn = useMemo(() => {
    if (Boolean(message.meta?.interrupted_mid_turn)) return true;
    return (message.states || []).some((st) => Boolean(st.meta?.interrupted_mid_turn));
  }, [message.meta, message.states]);

  // Build deduplicated & categorized attachments (images, voices, files)
  const { images, voices, files } = useMemo(() => {
    const unified: UnifiedAttachment[] = [];
    const seenFileIds = new Set<string>();
    const seenAttachmentNameSizes = new Set<string>();

    const rawAttachments = Array.isArray((message.meta as { attachments?: unknown[] })?.attachments)
      ? ((message.meta as { attachments: SafeAttachmentMeta[] }).attachments || [])
      : [];

    for (const att of rawAttachments) {
      if (!att || !att.file_id) continue;
      // Within rawAttachments, deduplicate strictly by file_id so multiple pasted "image.png" screenshots stay intact
      if (seenFileIds.has(att.file_id)) continue;
      seenFileIds.add(att.file_id);
      const attBytes = typeof att.bytes === "number" && att.bytes > 0 ? att.bytes : 0;
      if (att.name && attBytes > 0) {
        seenAttachmentNameSizes.add(`${att.name}|${attBytes}`);
      }

      const matchesVoiceMeta = Boolean(voiceMeta?.file_id && voiceMeta.file_id === att.file_id);
      const rawUrl = buildFileUrl(att.file_id);
      unified.push({
        key: `f_${att.file_id}`,
        fileId: att.file_id,
        name: att.name || (matchesVoiceMeta ? "语音消息.webm" : "附件"),
        bytes: att.bytes || 0,
        mime: att.mime_type || (matchesVoiceMeta ? voiceMeta?.mime_type : undefined),
        url: rawUrl,
        rawUrl,
        kind: matchesVoiceMeta ? "voice" : att.kind,
        durationMs: att.duration_ms ?? (matchesVoiceMeta ? voiceMeta?.duration_ms : undefined),
        transcript: att.transcript ?? (matchesVoiceMeta ? voiceMeta?.transcript : undefined),
      });
    }

    if (message.bundle_ref && message.bundle_ref.entries.length > 0) {
      const seenBundleKeys = new Set<string>();
      for (const entry of message.bundle_ref.entries) {
        const entryBytes = typeof entry.raw_bytes === "number" && entry.raw_bytes > 0 ? entry.raw_bytes : 0;
        const nameSizeSig = `${entry.name}|${entryBytes}`;
        // Cross-bundle deduplication only applies when bytes > 0
        if (entry.name && entryBytes > 0 && seenAttachmentNameSizes.has(nameSizeSig)) continue;
        const bundleKey = `${message.bundle_ref.bundle_id}|${entry.name}`;
        if (seenBundleKeys.has(bundleKey)) continue;
        seenBundleKeys.add(bundleKey);
        const rawUrl = buildEntryUrl(message.bundle_ref.bundle_id, entry.name);
        unified.push({
          key: `b_${message.bundle_ref.bundle_id}_${entry.name}`,
          name: entry.name,
          bytes: entry.raw_bytes || 0,
          mime: entry.mime,
          url: rawUrl,
          rawUrl,
        });
      }
    }

    // If meta.voice references a file_id not already in attachments, append a voice bar
    if (voiceMeta?.file_id && !unified.some((u) => u.fileId === voiceMeta.file_id)) {
      const rawUrl = buildFileUrl(voiceMeta.file_id);
      unified.push({
        key: `v_${voiceMeta.file_id}`,
        fileId: voiceMeta.file_id,
        name: voiceMeta.name || "语音消息.webm",
        bytes: 0,
        mime: voiceMeta.mime_type || "audio/webm",
        url: rawUrl,
        rawUrl,
        kind: "voice",
        durationMs: voiceMeta.duration_ms,
        transcript: voiceMeta.transcript,
      });
    }

    const imgList: UnifiedAttachment[] = [];
    const voiceList: UnifiedAttachment[] = [];
    const fileList: UnifiedAttachment[] = [];

    for (const item of unified) {
      if (isAudioItem(item, voiceMeta?.file_id)) {
        voiceList.push(item);
      } else if (isImageItem(item)) {
        imgList.push(item);
      } else {
        fileList.push(item);
      }
    }

    return { images: imgList, voices: voiceList, files: fileList };
  }, [buildEntryUrl, buildFileUrl, message.bundle_ref, message.meta, voiceMeta]);

  // Strip standalone placeholder lines for sticker / voice messages (including burst-merged multi-line bodies)
  const effectiveBody = useMemo(() => {
    const raw = message.body || "";
    if (!raw.trim()) return "";

    const lines = raw.split(/\r?\n/);
    const filtered = lines.filter((line) => {
      const trimmedLine = line.trim();
      if (sticker) {
        const normalized = trimmedLine.replace(/\s+/g, " ");
        if (
          normalized === `[表情包: ${sticker.label}]` ||
          normalized === `[表情包:${sticker.label}]` ||
          normalized === "[表情包]"
        ) {
          return false;
        }
      }
      if (voices.length > 0 && (trimmedLine === "[语音消息]" || trimmedLine === "[语音]")) {
        return false;
      }
      return true;
    });

    return filtered.join("\n").trim();
  }, [message.body, sticker, voices.length]);

  const blocks = useMemo(() => parseMessageBlocks(effectiveBody), [effectiveBody]);

  // Pure sticker mode: borderless clean sticker presentation when there is no extra body/attachments/refs
  const isPureSticker =
    Boolean(sticker) &&
    !effectiveBody &&
    images.length === 0 &&
    voices.length === 0 &&
    files.length === 0 &&
    mentions.length === 0 &&
    contextRefs.length === 0;

  // Map latest StateTrackEntry per delivery stage for rich hover notes
  const stateByStage = useMemo(() => {
    const map = new Map<DeliveryStage, StateTrackEntry>();
    for (const st of message.states || []) {
      const prev = map.get(st.stage);
      if (
        !prev ||
        st.ack_seq > prev.ack_seq ||
        (st.ack_seq === prev.ack_seq && st.updated_at_ms >= prev.updated_at_ms)
      ) {
        map.set(st.stage, st);
      }
    }
    return map;
  }, [message.states]);

  const stageTooltipText = useMemo(() => {
    const lines: string[] = [];
    const lat = stageSummary.latencyMs != null ? ` (${stageSummary.latencyMs}ms)` : "";
    lines.push(`当前状态：${stageSummary.label}${lat}`);
    if (stageSummary.note) {
      lines.push(`备注：${stageSummary.note}`);
    }
    const detailedNotes = Array.from(stateByStage.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, entry]) => Boolean(entry.note && entry.note.trim()))
      .map(([step, entry]) => `[${STAGE_LABELS[step]}] ${entry.note}`);
    if (detailedNotes.length > 0) {
      lines.push(...detailedNotes);
    }
    lines.push("点击展开五段送达详情");
    return lines.join("\n");
  }, [stageSummary, stateByStage]);

  const senderTitle = message.sender_display?.title || entityTitle || message.from_peer;
  const ownerInitial = (ownerDisplayName || "我").trim().slice(0, 1).toUpperCase();

  return (
    <div
      className={`anim-bubble flex items-start gap-2 max-w-full min-w-0 ${
        isOut ? "justify-end" : "justify-start"
      }`}
    >
      {/* Incoming peer avatar — strictly top-aligned (items-start) */}
      {!isOut && (
        <button
          type="button"
          onClick={onClickEntityAvatar}
          title="点击更换该对话头像"
          className="w-8 h-8 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold cursor-pointer mt-0.5 shadow-sm ring-1 ring-white/25"
          style={{
            background: entityAvatarDataUrl ? "transparent" : "var(--accent-soft)",
            color: "var(--accent-strong)",
          }}
        >
          {entityAvatarDataUrl ? (
            <img
              src={entityAvatarDataUrl}
              alt={senderTitle}
              className="w-8 h-8 object-cover"
            />
          ) : (
            senderTitle.slice(0, 1).toUpperCase()
          )}
        </button>
      )}

      {/* Bubble column */}
      <div
        className={`flex flex-col min-w-0 max-w-[82%] md:max-w-[74%] ${
          isOut ? "items-end" : "items-start"
        }`}
      >
        {/* Sender header row right beside the top-aligned avatar with frosted chip backing */}
        {!isOut && (
          <div className="flex items-center gap-1.5 mb-1 catlink-scaled-preview max-w-full flex-wrap">
            <span
              className="catlink-sender-chip inline-flex items-center px-2 py-0.5 rounded-full font-semibold max-w-full shadow-xs"
              style={{ color: "var(--text-primary)" }}
            >
              <span className="truncate">{senderTitle}</span>
            </span>
            {message.sender_display?.machine_id && (
              <span
                className="catlink-sender-chip px-1.5 py-[1px] rounded-full text-[0.86em] shrink-0"
                style={{ color: "var(--text-secondary)" }}
              >
                {formatMachineName(message.sender_display.machine_id)}
              </span>
            )}
            {message.floor_number ? (
              <span
                className="catlink-sender-chip px-1.5 py-[1px] rounded-full text-[0.86em] opacity-85 shrink-0"
                style={{ color: "var(--text-secondary)" }}
              >
                #{message.floor_number}
              </span>
            ) : null}
          </div>
        )}

        {/* Message content bubble (or borderless sticker container) */}
        <div
          className={`group relative max-w-full min-w-0 ${
            isPureSticker
              ? "px-1 py-0.5"
              : `rounded-[20px] ${compactBubbles ? "px-3 py-2" : "px-3.5 py-2.5"} ${
                  isOut
                    ? "glass-bubble-out rounded-tr-[6px]"
                    : "glass-bubble-in rounded-tl-[6px]"
                }`
          }`}
        >
          {/* Quote / Reply reference block */}
          {repliedMessage && (
            <div
              className="mb-1.5 px-2.5 py-1 rounded-xl catlink-scaled-preview border-l-2 max-w-full"
              style={{
                background: "rgba(var(--surface-rgb), 0.36)",
                borderColor: "var(--accent)",
              }}
            >
              <div className="font-semibold text-[0.92em] truncate" style={{ color: "var(--accent-strong)" }}>
                {repliedMessage.origin_kind === "human_owner" ||
                (repliedMessage.sender_display?.title || "").includes("catlink_bridge") ||
                repliedMessage.from_peer.includes("catlink_bridge")
                  ? ownerDisplayName
                  : repliedMessage.sender_display?.title || repliedMessage.from_peer}
              </div>
              <div className="truncate opacity-80">{repliedMessage.body || "[附件]"}</div>
            </div>
          )}

          {/* @Mention wake tags */}
          {mentions.length > 0 && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1 max-w-full">
              {mentions.map((alias) => (
                <span
                  key={alias}
                  title={`精准唤醒 @${alias}`}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[11px] font-medium max-w-full"
                  style={{
                    background: "rgba(14, 165, 233, 0.16)",
                    border: "1px solid rgba(14, 165, 233, 0.34)",
                    color: "var(--accent-strong)",
                  }}
                >
                  <AtSign className="w-3 h-3 shrink-0" />
                  <span className="truncate">{alias}</span>
                </span>
              ))}
            </div>
          )}

          {/* Structured cross-window / transfer context reference chips */}
          {contextRefs.length > 0 && (
            <div className="mb-1.5 space-y-1.5 max-w-full min-w-0">
              {contextRefs.map((ref, idx) => {
                const key = ref.id || `${ref.kind}_${ref.entity_id || idx}_${idx}`;
                if (ref.kind === "transfer") {
                  const targetTransferId = ref.entity_id || TRANSFER_ENTITY_ID;
                  const canJump = Boolean(onJumpToEntity && targetTransferId);
                  const fileCount = ref.file_ids?.length || 0;
                  const titleText = ref.label || ref.title || "文件传输助手引用";
                  const inner = (
                    <>
                      <span
                        className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                        style={{
                          background: "rgba(245, 158, 11, 0.18)",
                          color: "var(--warn)",
                        }}
                      >
                        <FolderSync className="w-3.5 h-3.5" />
                      </span>
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[11.5px] font-semibold truncate">{titleText}</span>
                          <span
                            className="text-[10px] px-1.5 py-[0.5px] rounded-full shrink-0"
                            style={{
                              background: "rgba(245, 158, 11, 0.16)",
                              color: "var(--warn)",
                            }}
                          >
                            {fileCount > 1 ? `传输助手 · ${fileCount} 文件` : "传输助手"}
                          </span>
                        </div>
                        {ref.preview && (
                          <div className="text-[10.5px] opacity-75 truncate mt-0.5">{ref.preview}</div>
                        )}
                      </div>
                      {canJump && (
                        <ArrowUpRight className="w-3.5 h-3.5 opacity-65 shrink-0" />
                      )}
                    </>
                  );

                  return canJump ? (
                    <button
                      key={key}
                      type="button"
                      onClick={() => onJumpToEntity?.(targetTransferId, ref)}
                      title="点击打开文件传输助手"
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl cursor-pointer max-w-full min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.50)",
                        border: "1px solid rgba(245, 158, 11, 0.34)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {inner}
                    </button>
                  ) : (
                    <div
                      key={key}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl max-w-full min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.50)",
                        border: "1px solid rgba(245, 158, 11, 0.34)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {inner}
                    </div>
                  );
                }

                const convTitle =
                  ref.title || ref.label || ref.conversation_id || ref.entity_id || "引用对话";
                const depthLabel = formatContextRefDepth(ref);
                const coords = [
                  ref.machine_id ? formatMachineName(ref.machine_id) : null,
                  ref.host ? formatHostName(ref.host) : null,
                  ref.workspace || null,
                ].filter(Boolean);
                const coordText =
                  coords.length > 0
                    ? coords.join(" · ")
                    : ref.conversation_id
                      ? `ID ${ref.conversation_id.slice(0, 12)}`
                      : "";
                const canJump = Boolean(onJumpToEntity && ref.entity_id);
                const inner = (
                  <>
                    <span
                      className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                      style={{
                        background: "rgba(139, 92, 246, 0.18)",
                        color: "#8b5cf6",
                      }}
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                    </span>
                    <div className="min-w-0 flex-1 text-left">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11.5px] font-semibold truncate">{convTitle}</span>
                        <span
                          className="text-[10px] px-1.5 py-[0.5px] rounded-full shrink-0 font-medium"
                          style={{
                            background: "rgba(139, 92, 246, 0.18)",
                            color: "var(--accent-strong)",
                          }}
                        >
                          {depthLabel}
                        </span>
                      </div>
                      {coordText && (
                        <div className="text-[10.5px] opacity-75 truncate mt-0.5">{coordText}</div>
                      )}
                      {ref.preview && (
                        <div className="text-[10px] opacity-65 truncate mt-0.5">{ref.preview}</div>
                      )}
                    </div>
                    {canJump && (
                      <ArrowUpRight className="w-3.5 h-3.5 opacity-65 shrink-0" />
                    )}
                  </>
                );

                return canJump ? (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onJumpToEntity?.(ref.entity_id!, ref)}
                    title={`点击跳转到对话「${convTitle}」`}
                    className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl cursor-pointer max-w-full min-w-0"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.50)",
                      border: "1px solid rgba(139, 92, 246, 0.34)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {inner}
                  </button>
                ) : (
                  <div
                    key={key}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl max-w-full min-w-0"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.50)",
                      border: "1px solid rgba(139, 92, 246, 0.34)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {inner}
                  </div>
                );
              })}
            </div>
          )}

          {/* Custom Sticker rendering (clean borderless image <= 120px + hover label) */}
          {sticker && (
            <div className="group/sticker relative inline-flex flex-col items-start mb-1">
              <img
                src={sticker.dataUrl}
                alt={sticker.label}
                title={`表情包：${sticker.label}`}
                loading="lazy"
                className="max-w-[120px] max-h-[120px] w-auto h-auto object-contain rounded-xl select-none drop-shadow-sm"
              />
              <span
                className="pointer-events-none opacity-0 group-hover/sticker:opacity-100 transition-opacity mt-1 px-2 py-0.5 rounded-full text-[10px] glass-chrome"
                style={{ color: "var(--text-secondary)" }}
              >
                {sticker.label}
              </span>
            </div>
          )}

          {/* Clean Markdown body */}
          {blocks.length > 0 && (
            <div className="selectable-text space-y-1.5 catlink-scaled-msg break-words">
              {blocks.map((block, idx) =>
                block.type === "code" ? (
                  <div
                    key={idx}
                    className="rounded-xl overflow-hidden text-[0.88em] my-1 max-w-full"
                    style={{
                      background: "rgba(12, 18, 30, 0.78)",
                      color: "#e6f1ff",
                      border: "1px solid rgba(255,255,255,0.12)",
                    }}
                  >
                    <div className="flex items-center justify-between px-2.5 py-1 bg-white/5 text-[0.86em]">
                      <span className="opacity-70">{block.lang || "code"}</span>
                      <button
                        type="button"
                        onClick={() => onCopyCode(`${message.msg_id}_${idx}`, block.content)}
                        className="flex items-center gap-1 opacity-80 hover:opacity-100 cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        <span>{copiedKey === `${message.msg_id}_${idx}` ? "已复制" : "复制"}</span>
                      </button>
                    </div>
                    <pre className="p-2.5 overflow-x-auto m-0 font-mono whitespace-pre">
                      <code>{block.content}</code>
                    </pre>
                  </div>
                ) : (
                  <p key={idx} className="m-0 whitespace-pre-wrap">
                    {block.runs.map((run, rIdx) => {
                      if (run.type === "bold") return <strong key={rIdx}>{run.text}</strong>;
                      if (run.type === "code") {
                        return (
                          <code
                            key={rIdx}
                            className="px-1.5 py-0.5 rounded-md text-[0.88em] font-mono"
                            style={{ background: "rgba(128, 148, 178, 0.22)" }}
                          >
                            {run.text}
                          </code>
                        );
                      }
                      if (run.type === "link") {
                        return (
                          <a
                            key={rIdx}
                            href={run.href}
                            target="_blank"
                            rel="noreferrer"
                            className="underline decoration-dotted break-all"
                            style={{ color: "var(--accent-strong)" }}
                          >
                            {run.label}
                          </a>
                        );
                      }
                      return <span key={rIdx}>{run.text}</span>;
                    })}
                  </p>
                )
              )}
            </div>
          )}

          {/* Adaptive Multi-Image Grid (1: natural aspect max-h-300px, 2: 2-col, 3+: compact 2/3-col grid) */}
          {images.length > 0 && (
            <AdaptiveImageGrid
              images={images}
              hasTopGap={blocks.length > 0 || Boolean(sticker)}
              autoDownloadMedia={autoDownloadMedia}
              loadCachedImageUrl={loadCachedImageUrl}
              onOpenLightbox={onOpenLightbox}
            />
          )}

          {/* Voice Message Bars (QQ/WeChat style rounded bar with live waveform & audio playback) */}
          {voices.length > 0 && (
            <div className={`${blocks.length > 0 || images.length > 0 ? "mt-2" : ""} space-y-1.5 max-w-full`}>
              {voices.map((v) => (
                <VoiceMessageBar
                  key={v.key}
                  url={v.url}
                  durationMs={v.durationMs}
                  transcript={v.transcript}
                  voiceToTextEnabled={voiceToTextEnabled}
                  isOut={isOut}
                />
              ))}
            </div>
          )}

          {/* Generic File Attachments */}
          {files.length > 0 && (
            <div
              className={`${
                blocks.length > 0 || images.length > 0 || voices.length > 0 ? "mt-2" : ""
              } space-y-1.5`}
            >
              {files.map((item) => (
                <a
                  key={item.key}
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  download={item.name}
                  className="flex items-center gap-2.5 px-3 py-2 rounded-xl no-underline max-w-full"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.55)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                >
                  <FileText className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
                  <div className="min-w-0 flex-1 catlink-scaled-preview">
                    <div className="font-medium truncate">{item.name}</div>
                    <div className="text-[0.88em] opacity-65">{formatBytes(item.bytes)}</div>
                  </div>
                  <Download className="w-4 h-4 opacity-70 shrink-0" />
                </a>
              ))}
            </div>
          )}

          {/* Footer meta: mid-turn interrupt badge + reply action + timestamp + 5-stage tick */}
          <div
            className={`mt-1.5 flex items-center justify-end gap-1.5 sm:gap-2 catlink-scaled-preview flex-wrap ${
              isPureSticker
                ? "glass-chrome px-2 py-0.5 rounded-full inline-flex float-right clear-both"
                : "opacity-85"
            }`}
          >
            {isInterruptedMidTurn && (
              <span
                title="该消息在对方上一轮思考中途插队送达"
                className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[0.88em] font-medium shrink-0"
                style={{
                  background: "rgba(229, 153, 24, 0.20)",
                  color: "var(--warn)",
                }}
              >
                <Zap className="w-2.5 h-2.5" />
                <span>中途插队</span>
              </span>
            )}

            <button
              type="button"
              onClick={() => onReply(message)}
              className="opacity-65 md:opacity-0 md:group-hover:opacity-95 focus:opacity-95 flex items-center gap-0.5 cursor-pointer text-[0.92em]"
              title="引用回复"
            >
              <Reply className="w-3 h-3" />
              <span>回复</span>
            </button>

            <span className="opacity-80 text-[0.92em]">{formatShortTime(message.created_at_ms)}</span>

            {isOut &&
              (isTransferMessage ? (
                <span
                  className="inline-flex items-center gap-0.5 font-medium text-[0.92em]"
                  title={
                    stageSummary.tone === "danger"
                      ? stageSummary.note || "传输同步异常"
                      : "已同步至文件传输助手独立空间"
                  }
                  style={{ color: stageSummary.tone === "danger" ? "var(--danger)" : "var(--ok)" }}
                >
                  {stageSummary.tone === "danger" ? (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>同步异常</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-3.5 h-3.5 shrink-0" />
                      <span>已同步</span>
                    </>
                  )}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onToggleExpandTrack(message.msg_id)}
                  className="spring-btn inline-flex items-center gap-1 cursor-pointer font-medium text-[0.92em]"
                  title={stageTooltipText}
                  style={{
                    color:
                      stageSummary.tone === "success"
                        ? "var(--ok)"
                        : stageSummary.tone === "danger"
                          ? "var(--danger)"
                          : stageSummary.tone === "working" || stageSummary.tone === "info"
                            ? "var(--accent-strong)"
                            : undefined,
                  }}
                >
                  <StageTickIcon summary={stageSummary} />
                  <span>
                    {stageSummary.label}
                    {stageSummary.latencyMs != null ? ` ${stageSummary.latencyMs}ms` : ""}
                  </span>
                </button>
              ))}
          </div>
        </div>

        {/* Expandable 5-stage progress pill with per-stage hover notes */}
        {isOut && !isTransferMessage && expandedTrack && (
          <div className="anim-pop mt-1 glass-panel px-3 py-1.5 rounded-2xl flex flex-col gap-1 catlink-scaled-preview max-w-full">
            <div className="flex items-center gap-1 flex-wrap justify-end">
              {([1, 2, 3, 4, 5] as const).map((step, i) => {
                const entry = stateByStage.get(step);
                const reached = stageSummary.stage >= step;
                const failed = step === 5 && stageSummary.tone === "danger";
                const done = step === 5 && stageSummary.tone === "success";
                const stepHover = entry
                  ? `${STAGE_LABELS[step]} · ${entry.stage_name || ""}${
                      entry.note ? `\n说明：${entry.note}` : ""
                    }${
                      entry.updated_at_ms >= message.created_at_ms
                        ? `\n耗时：${entry.updated_at_ms - message.created_at_ms}ms`
                        : ""
                    }`
                  : reached
                    ? `${STAGE_LABELS[step]} 已完成`
                    : `${STAGE_LABELS[step]} 等待中`;

                return (
                  <span key={step} className="inline-flex items-center gap-1">
                    <span
                      title={stepHover}
                      className="px-1.5 py-0.5 rounded-full font-medium cursor-default"
                      style={{
                        background: failed
                          ? "rgba(229, 72, 77, 0.22)"
                          : done
                            ? "rgba(18, 184, 134, 0.20)"
                            : reached
                              ? "var(--accent-soft)"
                              : "transparent",
                        color: failed
                          ? "var(--danger)"
                          : done
                            ? "var(--ok)"
                            : reached
                              ? "var(--accent-strong)"
                              : "var(--text-muted)",
                      }}
                    >
                      {STAGE_LABELS[step]}
                      {entry?.note ? " ·" : ""}
                    </span>
                    {i < 4 && <span className="opacity-45">→</span>}
                  </span>
                );
              })}
            </div>

            {stageSummary.note && (
              <div
                className="text-[10.5px] opacity-80 text-right break-words"
                style={{ color: "var(--text-secondary)" }}
              >
                {stageSummary.note}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Outgoing owner avatar — strictly top-aligned (items-start), never pinned to bottom */}
      {isOut && (
        <div
          title={ownerDisplayName || "我"}
          className="w-8 h-8 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold mt-0.5 shadow-sm ring-1 ring-white/25"
          style={{
            background: ownerAvatarDataUrl ? "transparent" : "var(--accent)",
            color: "var(--accent-text)",
          }}
        >
          {ownerAvatarDataUrl ? (
            <img
              src={ownerAvatarDataUrl}
              alt={ownerDisplayName || "我"}
              className="w-8 h-8 object-cover"
            />
          ) : (
            ownerInitial
          )}
        </div>
      )}
    </div>
  );
}

function AdaptiveImageGrid({
  images,
  hasTopGap,
  autoDownloadMedia,
  loadCachedImageUrl,
  onOpenLightbox,
}: {
  images: UnifiedAttachment[];
  hasTopGap: boolean;
  autoDownloadMedia: boolean;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  onOpenLightbox: (items: LightboxImageItem[], initialIndex: number) => void;
}): JSX.Element {
  const [resolvedMap, setResolvedMap] = useState<Record<string, string>>({});
  const [manualLoadedMap, setManualLoadedMap] = useState<Record<string, boolean>>({});
  const [fallbackRawMap, setFallbackRawMap] = useState<Record<string, boolean>>({});
  const [loadFailedMap, setLoadFailedMap] = useState<Record<string, boolean>>({});
  const mountedRef = useRef<boolean>(true);
  const requestedKeysRef = useRef<Set<string>>(new Set());
  const thumbRetryCountRef = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    for (const img of images) {
      const rawUrl = (img.rawUrl || img.url || "").trim();
      if (!rawUrl) continue;
      if (!autoDownloadMedia && !manualLoadedMap[img.key]) continue;
      const reqSig = `${img.key}|${rawUrl}`;
      if (requestedKeysRef.current.has(reqSig)) continue;
      requestedKeysRef.current.add(reqSig);
      void loadCachedImageUrl(rawUrl)
        .then((resolved) => {
          if (!mountedRef.current) return;
          if (resolved) {
            setResolvedMap((prev) =>
              prev[img.key] === resolved ? prev : { ...prev, [img.key]: resolved }
            );
            setLoadFailedMap((prev) => {
              if (!prev[img.key]) return prev;
              const copy = { ...prev };
              delete copy[img.key];
              return copy;
            });
          } else {
            setFallbackRawMap((prev) => (prev[img.key] ? prev : { ...prev, [img.key]: true }));
          }
        })
        .catch(() => {
          requestedKeysRef.current.delete(reqSig);
          if (mountedRef.current) {
            setFallbackRawMap((prev) => (prev[img.key] ? prev : { ...prev, [img.key]: true }));
          }
        });
    }
  }, [autoDownloadMedia, images, loadCachedImageUrl, manualLoadedMap]);

  const handleRequestLoad = (img: UnifiedAttachment) => {
    setManualLoadedMap((prev) => (prev[img.key] ? prev : { ...prev, [img.key]: true }));
  };

  const handleRetryFailedImg = (item: UnifiedAttachment) => {
    const rawUrl = (item.rawUrl || item.url || "").trim();
    if (!rawUrl) return;
    thumbRetryCountRef.current[item.key] = 0;
    requestedKeysRef.current.delete(`${item.key}|${rawUrl}`);
    setLoadFailedMap((prev) => {
      const copy = { ...prev };
      delete copy[item.key];
      return copy;
    });
    setFallbackRawMap((prev) => {
      const copy = { ...prev };
      delete copy[item.key];
      return copy;
    });
    setResolvedMap((prev) => {
      const copy = { ...prev };
      delete copy[item.key];
      return copy;
    });
    void loadCachedImageUrl(rawUrl)
      .then((resolved) => {
        if (!mountedRef.current) return;
        if (resolved) {
          setResolvedMap((prev) => ({ ...prev, [item.key]: resolved }));
        } else {
          setFallbackRawMap((prev) => ({ ...prev, [item.key]: true }));
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setFallbackRawMap((prev) => ({ ...prev, [item.key]: true }));
        }
      });
  };

  const resolveImgSrc = (item: UnifiedAttachment): string | null => {
    const rawFallback = (item.rawUrl || item.url || "").trim();
    if (!rawFallback) return null;
    if (fallbackRawMap[item.key]) return rawFallback;
    return resolvedMap[item.key] || null;
  };

  const handleImgError = (item: UnifiedAttachment) => {
    const rawFallback = (item.rawUrl || item.url || "").trim();
    if (!rawFallback) {
      setLoadFailedMap((prev) => ({ ...prev, [item.key]: true }));
      return;
    }

    const prevCachedUrl = resolvedMap[item.key];
    // If a cached thumbnail blob: URL failed (e.g. LRU-evicted), try re-fetching a fresh thumbnail once
    // before falling back to full rawUrl so thumbnail memory optimization stays intact.
    if (!fallbackRawMap[item.key] && (thumbRetryCountRef.current[item.key] || 0) === 0) {
      thumbRetryCountRef.current[item.key] = 1;
      requestedKeysRef.current.delete(`${item.key}|${rawFallback}`);
      setResolvedMap((prev) => {
        if (!(item.key in prev)) return prev;
        const copy = { ...prev };
        delete copy[item.key];
        return copy;
      });
      void loadCachedImageUrl(rawFallback)
        .then((refreshed) => {
          if (!mountedRef.current) return;
          if (refreshed && refreshed !== prevCachedUrl) {
            setResolvedMap((prev) => ({ ...prev, [item.key]: refreshed }));
          } else {
            setFallbackRawMap((prev) => ({ ...prev, [item.key]: true }));
          }
        })
        .catch(() => {
          if (mountedRef.current) {
            setFallbackRawMap((prev) => ({ ...prev, [item.key]: true }));
          }
        });
      return;
    }

    if (!fallbackRawMap[item.key]) {
      setFallbackRawMap((prev) => ({ ...prev, [item.key]: true }));
      return;
    }

    setLoadFailedMap((prev) => ({ ...prev, [item.key]: true }));
  };

  const handleOpen = (idx: number) => {
    const validImages = images.filter((img) => Boolean((img.rawUrl || img.url || "").trim()));
    if (validImages.length === 0) return;
    const targetKey = images[idx]?.key;
    const nextIdx = Math.max(
      0,
      validImages.findIndex((img) => img.key === targetKey)
    );
    const items: LightboxImageItem[] = validImages.map((img) => {
      const originalRawUrl = (img.rawUrl || img.url || "").trim();
      const cachedThumbUrl = resolvedMap[img.key] || originalRawUrl;
      return {
        url: cachedThumbUrl,
        rawUrl: originalRawUrl,
        name: img.name,
      };
    });
    onOpenLightbox(items, nextIdx);
  };

  // 1 image: natural aspect ratio with clean max height
  if (images.length === 1) {
    const item = images[0];
    const rawUrl = (item.rawUrl || item.url || "").trim();
    if (!rawUrl) {
      return (
        <div className={hasTopGap ? "mt-2" : ""}>
          <div
            className="flex items-center gap-2.5 px-3.5 py-3 rounded-2xl max-w-[260px]"
            style={{
              background: "rgba(var(--surface-rgb), 0.42)",
              border: "1px dashed var(--border-color)",
              color: "var(--text-secondary)",
            }}
            title={`图片未连接网关：${item.name}`}
          >
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 opacity-80"
              style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
            >
              <ImageIcon className="w-4 h-4" />
            </span>
            <div className="min-w-0 flex-1 catlink-scaled-preview">
              <div className="font-medium truncate">网关未连接 · 图片离线</div>
              <div className="text-[0.86em] opacity-70 truncate">
                {item.name}
                {item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : ""}
              </div>
            </div>
          </div>
        </div>
      );
    }
    const shouldRenderImg = autoDownloadMedia || Boolean(manualLoadedMap[item.key]);
    if (!shouldRenderImg) {
      return (
        <div className={hasTopGap ? "mt-2" : ""}>
          <button
            type="button"
            onClick={() => handleRequestLoad(item)}
            className="spring-btn flex items-center gap-2.5 px-3.5 py-3 rounded-2xl cursor-pointer max-w-[260px] text-left"
            style={{
              background: "rgba(var(--surface-rgb), 0.45)",
              border: "1px dashed var(--border-color)",
              color: "var(--text-primary)",
            }}
            title={`点击加载图片：${item.name}`}
          >
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <ImageIcon className="w-4 h-4" />
            </span>
            <div className="min-w-0 flex-1 catlink-scaled-preview">
              <div className="font-medium truncate">点击加载图片</div>
              <div className="text-[0.86em] opacity-65 truncate">
                {item.name}
                {item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : ""}
              </div>
            </div>
          </button>
        </div>
      );
    }

    if (loadFailedMap[item.key]) {
      return (
        <div className={hasTopGap ? "mt-2" : ""}>
          <button
            type="button"
            onClick={() => handleRetryFailedImg(item)}
            className="spring-btn flex items-center gap-2.5 px-3.5 py-3 rounded-2xl cursor-pointer max-w-[260px] text-left"
            style={{
              background: "rgba(var(--surface-rgb), 0.42)",
              border: "1px dashed var(--border-color)",
              color: "var(--text-secondary)",
            }}
            title={`图片加载失败，点击重试：${item.name}`}
          >
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: "rgba(229, 72, 77, 0.14)", color: "var(--danger)" }}
            >
              <ImageIcon className="w-4 h-4" />
            </span>
            <div className="min-w-0 flex-1 catlink-scaled-preview">
              <div className="font-medium truncate">图片加载失败 · 点击重试</div>
              <div className="text-[0.86em] opacity-70 truncate">{item.name}</div>
            </div>
          </button>
        </div>
      );
    }

    const src = resolveImgSrc(item);
    if (!src) {
      return (
        <div className={hasTopGap ? "mt-2" : ""}>
          <div
            className="w-[220px] max-w-full h-[140px] rounded-2xl flex flex-col items-center justify-center gap-1.5 text-[11px] opacity-70"
            style={{
              background: "rgba(var(--surface-rgb), 0.42)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Loader2 className="w-4 h-4 animate-spin" style={{ color: "var(--accent-strong)" }} />
            <span className="truncate max-w-[180px]">{item.name}</span>
          </div>
        </div>
      );
    }
    return (
      <div className={hasTopGap ? "mt-2" : ""}>
        <button
          type="button"
          onClick={() => handleOpen(0)}
          className="block rounded-2xl overflow-hidden max-w-full cursor-pointer shadow-sm bg-black/5"
          title={`查看大图：${item.name}`}
        >
          <img
            src={src}
            alt={item.name}
            loading="lazy"
            onError={() => handleImgError(item)}
            className="max-h-[300px] max-w-[260px] sm:max-w-[320px] w-auto h-auto object-contain rounded-2xl"
          />
        </button>
      </div>
    );
  }

  // 2 images: side-by-side 2 columns; 4 images: neat 2x2 grid; 3 or 5+ images: compact 3-column grid
  const colClass = images.length === 2 || images.length === 4 ? "grid-cols-2" : "grid-cols-3";
  const widthClass =
    images.length === 2
      ? "w-[240px] sm:w-[290px]"
      : images.length === 4
        ? "w-[236px] sm:w-[280px]"
        : "w-[246px] sm:w-[306px]";

  return (
    <div className={`${hasTopGap ? "mt-2" : ""} grid ${colClass} gap-1.5 ${widthClass} max-w-full`}>
      {images.map((item, idx) => {
        const rawUrl = (item.rawUrl || item.url || "").trim();
        if (!rawUrl) {
          return (
            <div
              key={item.key}
              title={`网关未连接，暂无法查看：${item.name}`}
              className="relative aspect-square rounded-xl overflow-hidden flex flex-col items-center justify-center gap-1 p-1.5 text-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                border: "1px dashed var(--border-color)",
                color: "var(--text-secondary)",
              }}
            >
              <ImageIcon className="w-4 h-4 shrink-0 opacity-65" />
              <span className="text-[10px] leading-tight opacity-75">图片离线</span>
            </div>
          );
        }

        const shouldRenderImg = autoDownloadMedia || Boolean(manualLoadedMap[item.key]);
        if (!shouldRenderImg) {
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => handleRequestLoad(item)}
              title={`点击加载图片 (${idx + 1}/${images.length})：${item.name}`}
              className="spring-btn relative aspect-square rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px dashed var(--border-color)",
                color: "var(--text-secondary)",
              }}
            >
              <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
              <span className="text-[10px] leading-tight font-medium">点击加载图片</span>
            </button>
          );
        }

        if (loadFailedMap[item.key]) {
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => handleRetryFailedImg(item)}
              title={`图片加载失败，点击重试：${item.name}`}
              className="spring-btn relative aspect-square rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                border: "1px dashed var(--border-color)",
                color: "var(--text-secondary)",
              }}
            >
              <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--danger)" }} />
              <span className="text-[10px] leading-tight">点此重试</span>
            </button>
          );
        }

        const src = resolveImgSrc(item);
        if (!src) {
          return (
            <div
              key={item.key}
              className="relative aspect-square rounded-xl overflow-hidden flex items-center justify-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <Loader2 className="w-4 h-4 animate-spin opacity-65" />
            </div>
          );
        }
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => handleOpen(idx)}
            title={`查看大图 (${idx + 1}/${images.length})：${item.name}`}
            className="relative aspect-square rounded-xl overflow-hidden cursor-pointer bg-black/10 group/img"
          >
            <img
              src={src}
              alt={item.name}
              loading="lazy"
              onError={() => handleImgError(item)}
              className="w-full h-full object-cover transition-transform duration-200 group-hover/img:scale-[1.04]"
            />
          </button>
        );
      })}
    </div>
  );
}

function VoiceMessageBar({
  url,
  durationMs,
  transcript,
  voiceToTextEnabled,
  isOut,
}: {
  url: string;
  durationMs?: number;
  transcript?: string;
  voiceToTextEnabled: boolean;
  isOut: boolean;
}): JSX.Element {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [measuredMs, setMeasuredMs] = useState<number | undefined>(durationMs);
  const [playError, setPlayError] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState<boolean>(
    () => Boolean(voiceToTextEnabled && transcript && transcript.trim().length > 0)
  );

  useEffect(() => {
    setMeasuredMs(durationMs);
  }, [durationMs]);

  useEffect(() => {
    if (voiceToTextEnabled && transcript && transcript.trim().length > 0) {
      setShowTranscript(true);
    }
  }, [voiceToTextEnabled, transcript]);

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      if (audio) {
        if (activePlayingAudio === audio) {
          activePlayingAudio = null;
        }
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
    };
  }, []);

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    setPlayError(null);
    if (playing) {
      audio.pause();
      if (activePlayingAudio === audio) {
        activePlayingAudio = null;
      }
      setPlaying(false);
      return;
    }
    try {
      if (activePlayingAudio && activePlayingAudio !== audio) {
        try {
          activePlayingAudio.pause();
        } catch {
          // ignore pause errors on previous audio element
        }
      }
      activePlayingAudio = audio;
      await audio.play();
      setPlaying(true);
    } catch {
      if (activePlayingAudio === audio) {
        activePlayingAudio = null;
      }
      setPlaying(false);
      setPlayError("音频暂无法播放");
    }
  };

  const secCount = Math.max(1, Math.round((measuredMs || 3000) / 1000));
  const barWidthPx = Math.min(248, Math.max(162, 146 + secCount * 3));

  return (
    <div className="space-y-1.5 max-w-full min-w-0">
      <audio
        ref={audioRef}
        src={url}
        preload="none"
        onLoadedMetadata={(e) => {
          const dur = e.currentTarget.duration;
          if (Number.isFinite(dur) && dur > 0) {
            setMeasuredMs(Math.round(dur * 1000));
          }
        }}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          const durationSec =
            Number.isFinite(el.duration) && el.duration > 0
              ? el.duration
              : measuredMs && measuredMs > 0
                ? measuredMs / 1000
                : 0;
          if (durationSec > 0) {
            setProgress(Math.min(1, Math.max(0, el.currentTime / durationSec)));
          }
        }}
        onEnded={() => {
          if (activePlayingAudio === audioRef.current) {
            activePlayingAudio = null;
          }
          setPlaying(false);
          setProgress(0);
        }}
        onPause={() => {
          if (activePlayingAudio === audioRef.current) {
            activePlayingAudio = null;
          }
          setPlaying(false);
        }}
        onError={() => {
          if (activePlayingAudio === audioRef.current) {
            activePlayingAudio = null;
          }
          setPlaying(false);
        }}
      />

      <div
        className="flex items-center gap-2.5 px-2.5 py-2 rounded-2xl max-w-full min-w-0"
        style={{
          width: `min(100%, ${barWidthPx}px)`,
          background: isOut ? "rgba(var(--surface-rgb), 0.34)" : "rgba(var(--surface-muted-rgb), 0.62)",
          border: "1px solid var(--border-subtle)",
        }}
      >
        <button
          type="button"
          onClick={() => void togglePlay()}
          aria-label={playing ? "暂停语音" : "播放语音"}
          className="spring-btn w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer shadow-sm"
          style={{
            background: "var(--accent)",
            color: "var(--accent-text)",
          }}
        >
          {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
        </button>

        {/* Waveform visualization */}
        <div className="flex-1 min-w-0 flex items-center gap-[3px] h-6" aria-hidden="true">
          {WAVE_BAR_HEIGHTS.map((h, i) => {
            const barRatio = (i + 1) / WAVE_BAR_HEIGHTS.length;
            const active = playing && barRatio <= Math.max(0.12, progress);
            return (
              <span
                key={i}
                className={`flex-1 rounded-full transition-all duration-150 ${
                  playing ? "animate-pulse" : ""
                }`}
                style={{
                  height: `${Math.max(24, h)}%`,
                  background: active
                    ? "var(--accent-strong)"
                    : playing
                      ? "var(--accent)"
                      : "currentColor",
                  opacity: active ? 1 : playing ? 0.65 : 0.38,
                  animationDelay: playing ? `${i * 70}ms` : undefined,
                }}
              />
            );
          })}
        </div>

        <span className="catlink-scaled-preview font-mono font-medium shrink-0 opacity-85">
          {formatVoiceDuration(measuredMs)}
        </span>
      </div>

      {playError && (
        <div className="catlink-scaled-preview px-1" style={{ color: "var(--danger)" }}>
          {playError}
        </div>
      )}

      {transcript && transcript.trim().length > 0 && (
        <div className="max-w-full">
          <button
            type="button"
            onClick={() => setShowTranscript((v) => !v)}
            className="inline-flex items-center gap-1 catlink-scaled-preview opacity-75 hover:opacity-100 cursor-pointer px-1"
            style={{ color: "var(--accent-strong)" }}
          >
            <Volume2 className="w-3 h-3" />
            <span>{showTranscript ? "收起转文字" : "查看转文字"}</span>
            {showTranscript ? (
              <ChevronUp className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
          </button>
          {showTranscript && (
            <div
              className="anim-pop mt-1 px-2.5 py-1.5 rounded-xl catlink-scaled-preview leading-relaxed selectable-text break-words"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {transcript}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StageTickIcon({ summary }: { summary: StageSummary }): JSX.Element {
  if (summary.tone === "danger") {
    return <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--danger)" }} />;
  }
  if (summary.tone === "working") {
    return (
      <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" style={{ color: "var(--accent-strong)" }} />
    );
  }
  if (summary.stage === 5 && summary.tone === "success") {
    return <CheckCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />;
  }
  if (summary.stage >= 4) {
    return <CheckCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (summary.stage === 3) {
    return <Check className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (summary.stage === 2) {
    return <CheckCheck className="w-3.5 h-3.5 shrink-0 opacity-70" />;
  }
  return <Check className="w-3.5 h-3.5 shrink-0 opacity-65" />;
}
