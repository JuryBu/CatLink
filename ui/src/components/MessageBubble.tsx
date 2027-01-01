import {
  AlertCircle,
  Archive,
  ArrowUpRight,
  AtSign,
  Box,
  Check,
  CheckCheck,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerUpLeft,
  Download,
  FileCode2,
  FileText,
  Film,
  FolderSync,
  Forward,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Play,
  Reply,
  RotateCcw,
  Share2,
  ShieldCheck,
  SmilePlus,
  User,
  Users,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { registerCatLinkBackHandler } from "../api/platform";
import type {
  BoardMemberInfo,
  CleanMessageView,
  ContextReference,
  DeliveryStage,
  DirectoryEntity,
  SafeAttachmentMeta,
  StateTrackEntry,
  UiPersonalization,
} from "../api/types";
import {
  resolveBoardMentionChip,
  resolveBoardPostAuthor,
  type ResolvedBoardActor,
} from "../utils/boardHelpers";
import {
  isSocialPendingMessageId,
} from "../utils/socialPendingQueue";
import {
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  isFriendEntityId,
  isGenericOrRawTitle,
  isOwnerMessage,
  parseEntityCoordinates,
  resolveSafeMessageSenderTitle,
} from "../utils/entityHelpers";
import {
  DEFAULT_VISIBLE_FILE_LIST_COUNT,
  DEFAULT_VISIBLE_IMAGE_GRID_COUNT,
  DEFAULT_VISIBLE_VOICE_LIST_COUNT,
  sliceAttachmentBatch,
  summarizeHiddenAttachmentProgress,
} from "../utils/attachmentBatchLayout";
import {
  classifyFileAttachment,
  isGeneratedVoiceRecordingName,
  resolveInlineAudioPreloadMode,
  shouldReloadInlineAudioBeforePlay,
  type FileAttachmentClassification,
  type FileAttachmentDescriptor,
} from "../utils/fileAttachment";
import {
  extractQuoteExcerptsFromMeta,
  stripMatchingQuotePrefixFromBody,
} from "../utils/quoteExcerpt";
import type { ActiveQuoteHighlight } from "../utils/quoteHighlight";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import { formatFullTimestamp, formatMessageBubbleTime } from "../utils/dateFormat";
import { orderClipboardImageCandidates } from "../utils/imageSharePolicy";
import { deriveLastMessagePreview, resolveValidClientCreatedAtMs } from "../utils/messagePreview";
import {
  extractReplyPreviewMeta,
  resolveReplyPreviewSenderLabel,
} from "../utils/messageMerge";
import {
  STAGE_LABELS,
  formatBytes,
  formatDeliveryFailureReason,
  formatHumanElapsed,
  isBackfilledMessage,
  sanitizeStageLatencyMs,
  summarizeMessageStage,
  type StageSummary,
} from "../utils/themeSchedule";
import { canRetryFailedMessage } from "../utils/retryFailedMessage";
import type { LightboxImageItem } from "./ImageLightboxModal";
import { MarkdownMessage } from "./MarkdownMessage";
import { InteractivePromptCard } from "./InteractivePromptCard";
import { AgentBlocksView } from "./AgentBlocksView";
import { parseNativeAgentMessage } from "../utils/nativeAgentFormat";
import { parseInteractivePrompt, type InteractivePromptSpec } from "../utils/agentProtocol";
import {
  extractAgentBlocksFromMessage,
  extractInlineThinkBlocks,
  extractInlineVisualizeBlocks,
  type AgentApprovalBlock,
} from "../utils/agentBlocks";

export interface MessageBubbleProps {
  message: CleanMessageView;
  isOut: boolean;
  hasSubsequentReply?: boolean;
  hasDirectReply?: boolean;
  isBoard?: boolean;
  boardMembers?: BoardMemberInfo[];
  allEntities?: DirectoryEntity[];
  personalization?: Pick<
    UiPersonalization,
    "entity_aliases" | "resolved_titles" | "entity_avatars" | "owner_display_name" | "owner_avatar_data_url"
  >;
  isSearchHighlighted?: boolean;
  activeQuoteHighlight?: ActiveQuoteHighlight | null;
  repliedMessage?: CleanMessageView;
  entityTitle: string;
  entityConversationId?: string;
  ownerPeerId?: string;
  selfUid?: string | null;
  isFriendChat?: boolean;
  ownerDisplayName: string;
  compactBubbles: boolean;
  autoDownloadMedia?: boolean;
  voiceToTextEnabled?: boolean;
  entityAvatarDataUrl: string | null;
  ownerAvatarDataUrl: string | null;
  expandedTrack: boolean;
  copiedKey: string | null;
  buildFileUrl: (fileId: string, variant?: "original" | "thumb", sourceMachine?: string) => string;
  buildEntryUrl: (bundleId: string, entryName: string) => string;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  onClickEntityAvatar: () => void;
  onReply: (msg: CleanMessageView) => void;
  onForwardMessage?: (msg: CleanMessageView) => void;
  onRetryMessage?: (msg: CleanMessageView) => void;
  onCancelPendingMessage?: (msg: CleanMessageView) => void;
  retryingMessage?: boolean;
  multiSelectMode?: boolean;
  multiSelected?: boolean;
  onToggleMultiSelect?: (msg: CleanMessageView) => void;
  onStartMultiSelect?: (msg: CleanMessageView) => void;
  sourceOfflineHint?: string | null;
  recoveryEpoch?: number;
  cacheEpoch?: number;
  onToggleExpandTrack: (msgId: string) => void;
  onCopyCode: (key: string, text: string) => void;
  onOpenLightbox: (images: LightboxImageItem[], initialIndex: number) => void;
  onForwardImage?: (source: { url: string; rawUrl?: string; name?: string }) => void;
  onShareImageExternal?: (source: {
    url: string;
    rawUrl?: string;
    name?: string;
    isOriginalBlob?: boolean;
    originalUnavailableHint?: string;
  }) => void;
  onSaveImageAsSticker?: (source: { url: string; rawUrl?: string; name?: string }) => void;
  onSaveImageToDevice?: (source: {
    url: string;
    rawUrl?: string;
    name?: string;
    isOriginalBlob?: boolean;
    originalUnavailableHint?: string;
  }) => void;
  onImageActionToast?: (text: string, tone?: "info" | "success" | "error") => void;
  onJumpToQuote?: (target: { msgId?: string; quoteText?: string; sourceMsgId: string }) => void;
  onJumpToEntity?: (entityId: string, ref?: ContextReference) => void;
  onOpenBoardMemberProfile?: (actor: ResolvedBoardActor) => void;
  onQuickMentionBoardMember?: (actor: ResolvedBoardActor) => void;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
  onOpenFileMenu?: (file: FileAttachmentDescriptor) => void;
  cachedFileKeys?: Record<string, boolean>;
  fileProgressByKey?: Record<string, { phase: string; percent: number; message?: string }>;
  onSubmitInteractivePrompt?: (payload: {
    prompt_id: string;
    selected_ids: string[];
    custom_text?: string;
    prompt: InteractivePromptSpec;
  }) => Promise<void> | void;
  submittingPromptId?: string | null;
  onSubmitApproval?: (payload: {
    approval_id: string;
    decision_id: string;
    decision_label: string;
    block: AgentApprovalBlock;
  }) => Promise<void> | void;
  submittingApprovalId?: string | null;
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
const WAVE_BAR_HEIGHTS = [
  34, 62, 88, 50, 78, 100, 64, 42, 86, 58, 92, 60, 48, 74,
];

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
    const kind: ContextReference["kind"] | null =
      rec.kind === "transfer"
        ? "transfer"
        : rec.kind === "conversation"
          ? "conversation"
          : rec.kind === "friend"
            ? "friend"
            : rec.kind === "room"
              ? "room"
              : null;
    if (!kind) continue;
    const fileIds = Array.isArray(rec.file_ids)
      ? rec.file_ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const messageIds = Array.isArray(rec.message_ids)
      ? rec.message_ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const rawEntityId = typeof rec.entity_id === "string" ? rec.entity_id : undefined;
    const rawPeerUid =
      typeof rec.peer_uid === "string" && rec.peer_uid.trim() ? rec.peer_uid.trim() : undefined;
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
      ...(rawPeerUid ? { peer_uid: rawPeerUid } : {}),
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
  if (ref.kind === "friend" || ref.kind === "room") {
    if (ref.message_ids && ref.message_ids.length > 0) {
      return `指定消息 (${ref.message_ids.length} 条)`;
    }
    if (typeof ref.recent_rounds === "number" && ref.recent_rounds > 0) {
      return `最近 ${ref.recent_rounds} 轮`;
    }
    return "仅名片";
  }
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

function formatVoiceElapsedSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return `0"`;
  const totalSec = Math.max(0, Math.floor(sec));
  if (totalSec < 60) return `${totalSec}"`;
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${min}'${String(rem).padStart(2, "0")}"`;
}

interface ImageContextMenuState {
  mode: "desktop" | "mobile";
  x: number;
  y: number;
  url: string;
  rawUrl?: string;
  name: string;
  onViewLarge: () => void;
}

function clampMenuCoord(v: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, v));
}

function triggerFallbackImageDownload(url: string, filename: string): void {
  if (!url || typeof document === "undefined") return;
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "image.png";
  a.target = "_blank";
  a.rel = "noreferrer";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function copyImageSourceToClipboard(url: string, rawUrl?: string): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }

  const candidates = orderClipboardImageCandidates(url, rawUrl);
  if (candidates.length === 0) return false;

  const resolvePngBlob = async (): Promise<Blob> => {
    let blob: Blob | null = null;
    for (const candidate of candidates) {
      try {
        const resp = await fetch(candidate);
        if (resp.ok) {
          const b = await resp.blob();
          if (b.size > 0) {
            blob = b;
            break;
          }
        }
      } catch {
        // try next candidate
      }
    }
    if (!blob) throw new Error("image_fetch_failed");

    if (blob.type.toLowerCase() === "image/png") {
      return blob;
    }

    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("decode_failed"));
        el.src = objUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, img.naturalWidth || 1);
      canvas.height = Math.max(1, img.naturalHeight || 1);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, 0, 0);
        const converted = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob((res) => resolve(res), "image/png");
        });
        if (converted && converted.size > 0) {
          return converted;
        }
      }
      return blob;
    } catch {
      return blob;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  };

  // Start clipboard.write synchronously within the click gesture via Promise-backed ClipboardItem
  // so slow 5G original fetches never expire the browser user-activation window (~5s).
  const pngBlobPromise = resolvePngBlob();
  try {
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pngBlobPromise }),
    ]);
    return true;
  } catch {
    // Fallback for WebViews that reject Promise values inside ClipboardItem
    try {
      const pngBlob = await pngBlobPromise;
      await navigator.clipboard.write([
        new ClipboardItem({ [pngBlob.type || "image/png"]: pngBlob }),
      ]);
      return true;
    } catch {
      return false;
    }
  }
}

export function MessageBubble({
  message,
  isOut: isOutProp,
  hasSubsequentReply = false,
  hasDirectReply = false,
  isBoard = false,
  boardMembers = [],
  allEntities = [],
  personalization,
  isSearchHighlighted = false,
  activeQuoteHighlight = null,
  repliedMessage,
  entityTitle,
  entityConversationId,
  ownerPeerId,
  selfUid,
  isFriendChat = false,
  ownerDisplayName,
  compactBubbles,
  autoDownloadMedia = true,
  voiceToTextEnabled = false,
  entityAvatarDataUrl,
  ownerAvatarDataUrl,
  expandedTrack,
  copiedKey: _copiedKey,
  buildFileUrl,
  buildEntryUrl,
  loadCachedImageUrl,
  onClickEntityAvatar,
  onReply,
  onForwardMessage,
  onRetryMessage,
  onCancelPendingMessage,
  retryingMessage = false,
  multiSelectMode = false,
  multiSelected = false,
  onToggleMultiSelect,
  onStartMultiSelect,
  sourceOfflineHint = null,
  recoveryEpoch = 0,
  cacheEpoch = 0,
  onToggleExpandTrack,
  onCopyCode,
  onOpenLightbox,
  onForwardImage,
  onShareImageExternal,
  onSaveImageAsSticker,
  onSaveImageToDevice,
  onImageActionToast,
  onJumpToQuote,
  onJumpToEntity,
  onOpenBoardMemberProfile,
  onQuickMentionBoardMember,
  onOpenFile,
  onOpenFileMenu,
  cachedFileKeys,
  fileProgressByKey,
  onSubmitInteractivePrompt,
  submittingPromptId,
  onSubmitApproval,
  submittingApprovalId,
}: MessageBubbleProps): JSX.Element {
  const isFriendMessage = Boolean(isFriendChat || isFriendEntityId(message.target_entity));
  const isOut = useMemo(() => {
    if (
      isFriendMessage ||
      typeof message.is_self === "boolean" ||
      (Boolean(selfUid) && Boolean(message.sender_uid))
    ) {
      return isOwnerMessage(message, ownerPeerId, selfUid);
    }
    return isOutProp;
  }, [isFriendMessage, isOutProp, message, ownerPeerId, selfUid]);

  const socialReceipt = useMemo<"sending" | "sent" | "delivered" | "read" | "failed">(() => {
    if (message.social_receipt) return message.social_receipt;
    const states = message.states || [];
    if (states.some((st) => st.result === "failed")) return "failed";
    const maxStage = states.reduce((acc, st) => Math.max(acc, st.stage || 0), 0);
    if (maxStage >= 5) return "read";
    if (maxStage >= 3) return "delivered";
    if (maxStage >= 2) return "sent";
    if (maxStage === 1) return "sending";
    return "sent";
  }, [message.social_receipt, message.states]);

  const isBackfill = useMemo(() => isBackfilledMessage(message), [message]);
  const stageSummary = useMemo(
    () =>
      summarizeMessageStage(message, {
        hasSubsequentReply,
        hasDirectReply,
        isBoard,
      }),
    [hasDirectReply, hasSubsequentReply, isBoard, message]
  );

  const isPendingSocialOptimistic = isSocialPendingMessageId(message.msg_id);
  const canShowRetryAction = useMemo(
    () =>
      Boolean(
        onRetryMessage &&
          !multiSelectMode &&
          ((isPendingSocialOptimistic && socialReceipt === "failed") ||
            canRetryFailedMessage(message, {
              isOut,
              isFriendChat: isFriendMessage,
              stageSummary,
            }))
      ),
    [
      isFriendMessage,
      isOut,
      isPendingSocialOptimistic,
      message,
      multiSelectMode,
      onRetryMessage,
      socialReceipt,
      stageSummary,
    ]
  );

  const failedStep: DeliveryStage | null =
    stageSummary.tone === "danger" ? (stageSummary.failedStage ?? stageSummary.stage) : null;

  const displayStageLabel = useMemo(() => {
    if (stageSummary.tone === "danger") {
      if (failedStep === 3) return "入核失败";
      if (failedStep === 4) return "投递失败";
      if (failedStep === 1 || failedStep === 2) return "发送失败";
    }
    return stageSummary.label;
  }, [failedStep, stageSummary.label, stageSummary.tone]);

  const displayStageNote = useMemo(() => {
    if (stageSummary.tone === "danger") {
      return formatDeliveryFailureReason(stageSummary.note, failedStep ?? undefined);
    }
    return stageSummary.note;
  }, [failedStep, stageSummary.note, stageSummary.tone]);

  const resolveGatewayAttachmentUrl = useCallback(
    (rawPath: string): string | null => {
      const trimmed = rawPath.trim();
      if (!trimmed || isFriendMessage) return null;
      const fileMatch = /^\/api\/v1\/files\/([^/?#]+)(?:\?([^#]*))?$/i.exec(trimmed);
      if (fileMatch) {
        try {
          const fileId = decodeURIComponent(fileMatch[1]);
          const params = new URLSearchParams(fileMatch[2] || "");
          const variant = params.get("variant") === "thumb" ? "thumb" : "original";
          const built = buildFileUrl(fileId, variant);
          return built || null;
        } catch {
          return null;
        }
      }
      const bundleMatch = /^\/api\/v1\/bundles\/([^/?#]+)\/entries\/([^?#]+)/i.exec(trimmed);
      if (bundleMatch) {
        try {
          const bundleId = decodeURIComponent(bundleMatch[1]);
          const entryName = decodeURIComponent(bundleMatch[2]);
          const built = buildEntryUrl(bundleId, entryName);
          return built || null;
        } catch {
          return null;
        }
      }
      return null;
    },
    [buildEntryUrl, buildFileUrl, isFriendMessage]
  );

  const resolveMarkdownImageSrc = useCallback(
    (rawSrc: string): string | null => {
      const trimmed = rawSrc.trim();
      if (!trimmed) return null;
      if (/^https?:\/\//i.test(trimmed)) return trimmed;
      if (isFriendMessage) {
        return null;
      }
      const fileMatch = /^\/api\/v1\/files\/([^/?#]+)(?:\?([^#]*))?$/i.exec(trimmed);
      if (fileMatch) {
        try {
          const fileId = decodeURIComponent(fileMatch[1]);
          const params = new URLSearchParams(fileMatch[2] || "");
          const variant = params.get("variant") === "thumb" ? "thumb" : "original";
          const built = buildFileUrl(fileId, variant);
          return built || null;
        } catch {
          return null;
        }
      }
      const bundleMatch = /^\/api\/v1\/bundles\/([^/?#]+)\/entries\/([^?#]+)/i.exec(trimmed);
      if (bundleMatch) {
        try {
          const bundleId = decodeURIComponent(bundleMatch[1]);
          const entryName = decodeURIComponent(bundleMatch[2]);
          const built = buildEntryUrl(bundleId, entryName);
          return built || null;
        } catch {
          return null;
        }
      }
      return null;
    },
    [buildEntryUrl, buildFileUrl, isFriendMessage]
  );
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const [imageMenu, setImageMenu] = useState<ImageContextMenuState | null>(null);
  const [voicesExpanded, setVoicesExpanded] = useState<boolean>(false);
  const [filesExpanded, setFilesExpanded] = useState<boolean>(false);
  useEffect(() => {
    setVoicesExpanded(false);
    setFilesExpanded(false);
  }, [message.msg_id]);
  const stickerLongPressTimerRef = useRef<number | null>(null);
  const stickerLongPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const stickerLongPressTriggeredRef = useRef<boolean>(false);

  const sticker = useMemo(() => extractStickerMeta(message.meta), [message.meta]);
  const voiceMeta = useMemo(() => extractVoiceMeta(message.meta), [message.meta]);
  const mentions = useMemo(
    () => (isFriendMessage ? [] : extractMentions(message.meta)),
    [isFriendMessage, message.meta]
  );
  const contextRefs = useMemo(
    () => (isFriendMessage ? [] : extractContextRefs(message.meta)),
    [isFriendMessage, message.meta]
  );
  const quoteExcerpts = useMemo(() => extractQuoteExcerptsFromMeta(message.meta), [message.meta]);
  // Security redline: external friend chats must never render unverified remote `meta.reply_preview`
  // fallbacks (prevents forged "replied to Owner" cards); only render locally decrypted `repliedMessage`.
  const replyPreviewFallback = useMemo(
    () => (isFriendMessage ? null : extractReplyPreviewMeta(message.meta)),
    [isFriendMessage, message.meta]
  );
  const wholeReplyTargetMsgId =
    repliedMessage?.msg_id ||
    replyPreviewFallback?.msg_id ||
    (typeof message.in_reply_to === "string" && message.in_reply_to.trim()
      ? message.in_reply_to.trim()
      : "");
  const showWholeReplyCard = Boolean(
    (repliedMessage || replyPreviewFallback) &&
      (!wholeReplyTargetMsgId || !quoteExcerpts.some((q) => q.msg_id === wholeReplyTargetMsgId))
  );
  const wholeReplySenderLabel = useMemo(() => {
    if (repliedMessage) {
      return isOwnerMessage(repliedMessage, ownerPeerId, selfUid)
        ? ownerDisplayName
        : resolveSafeMessageSenderTitle(repliedMessage, entityTitle, entityConversationId);
    }
    if (replyPreviewFallback) {
      return resolveReplyPreviewSenderLabel(replyPreviewFallback, {
        ownerDisplayName,
        ownerPeerId,
        selfUid,
        entityTitle,
        isFriendChat: isFriendMessage,
      });
    }
    return "";
  }, [
    entityConversationId,
    entityTitle,
    isFriendMessage,
    ownerDisplayName,
    ownerPeerId,
    repliedMessage,
    replyPreviewFallback,
    selfUid,
  ]);
  const wholeReplyExcerptText = useMemo(() => {
    if (repliedMessage) {
      const safeBody = typeof repliedMessage.body === "string" ? repliedMessage.body.trim() : "";
      return safeBody || deriveLastMessagePreview(repliedMessage) || "[附件]";
    }
    if (replyPreviewFallback) {
      return replyPreviewFallback.excerpt || "[附件]";
    }
    return "";
  }, [repliedMessage, replyPreviewFallback]);

  const clearStickerLongPress = useCallback(() => {
    if (stickerLongPressTimerRef.current !== null) {
      window.clearTimeout(stickerLongPressTimerRef.current);
      stickerLongPressTimerRef.current = null;
    }
    stickerLongPressStartRef.current = null;
  }, []);

  useEffect(() => () => clearStickerLongPress(), [clearStickerLongPress]);

  const isTransferMessage =
    message.target_entity === TRANSFER_ENTITY_ID ||
    message.meta?.logical_entity === TRANSFER_ENTITY_ID ||
    message.meta?.conversation_entity === TRANSFER_ENTITY_ID;

  // Live 1s elapsed timer while message is delivered / processing (auto-stops after 2h to save battery; disabled for transfer & friend chats)
  useEffect(() => {
    if (!isOut || isTransferMessage || isFriendMessage || !stageSummary.isLiveTicking) return;
    if (Date.now() - stageSummary.startedAtMs > 2 * 60 * 60 * 1000) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => {
      const now = Date.now();
      setLiveNowMs(now);
      if (now - stageSummary.startedAtMs > 2 * 60 * 60 * 1000) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isFriendMessage, isOut, isTransferMessage, stageSummary.isLiveTicking, stageSummary.startedAtMs]);

  const displayElapsedMs = useMemo(() => {
    if (isFriendMessage) return null;
    if (stageSummary.isLiveTicking && !isTransferMessage) {
      return Math.max(stageSummary.latencyMs ?? 0, Math.max(0, liveNowMs - stageSummary.startedAtMs));
    }
    return stageSummary.latencyMs;
  }, [
    isFriendMessage,
    isTransferMessage,
    liveNowMs,
    stageSummary.isLiveTicking,
    stageSummary.latencyMs,
    stageSummary.startedAtMs,
  ]);

  const displayElapsedLabel = useMemo(
    () => (displayElapsedMs != null ? formatHumanElapsed(displayElapsedMs) : ""),
    [displayElapsedMs]
  );

  const isInterruptedMidTurn = useMemo(() => {
    if (isFriendMessage) return false;
    if (Boolean(message.meta?.interrupted_mid_turn)) return true;
    return (message.states || []).some((st) => Boolean(st.meta?.interrupted_mid_turn));
  }, [isFriendMessage, message.meta, message.states]);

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
      const rawAttObj = att as unknown as { url?: string; preview_url?: string };
      const isAllowedDirectUrl = (candidate?: string): boolean => {
        if (typeof candidate !== "string" || !candidate) return false;
        if (
          candidate.startsWith("https://appassets.androidplatform.net/social-media/") ||
          candidate.startsWith("http://catlink-social-media.localhost/") ||
          candidate.startsWith("/social-media/") ||
          candidate.includes("/api/v1/social/media/")
        ) {
          return true;
        }
        return isPendingSocialOptimistic && candidate.startsWith("blob:");
      };
      const directSocialUrl = isAllowedDirectUrl(rawAttObj.url)
        ? rawAttObj.url!
        : isAllowedDirectUrl(rawAttObj.preview_url)
          ? rawAttObj.preview_url!
          : "";
      const attSourceMachine =
        (typeof (att as unknown as { source_machine?: unknown }).source_machine === "string" &&
          String((att as unknown as { source_machine?: string }).source_machine).trim()) ||
        message.from_machine ||
        undefined;
      const rawUrl = directSocialUrl || buildFileUrl(att.file_id, "original", attSourceMachine);
      const isLikelyImage =
        att.kind === "image" ||
        (typeof att.mime_type === "string" &&
          att.mime_type.toLowerCase().startsWith("image/") &&
          !att.mime_type.toLowerCase().includes("svg")) ||
        IMAGE_EXT_RE.test(att.name || "");
      const thumbUrl = directSocialUrl
        ? directSocialUrl
        : isLikelyImage && !matchesVoiceMeta
          ? buildFileUrl(att.file_id, "thumb", attSourceMachine)
          : rawUrl;
      unified.push({
        key: `f_${att.file_id}`,
        fileId: att.file_id,
        name: att.name || (matchesVoiceMeta ? "语音消息.webm" : "附件"),
        bytes: att.bytes || 0,
        mime: att.mime_type || (matchesVoiceMeta ? voiceMeta?.mime_type : undefined),
        url: thumbUrl,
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
      const voiceDirect =
        typeof (voiceMeta as unknown as { url?: string }).url === "string" &&
        ((voiceMeta as unknown as { url: string }).url.startsWith("https://appassets.androidplatform.net/social-media/") ||
          (voiceMeta as unknown as { url: string }).url.startsWith("http://catlink-social-media.localhost/") ||
          (voiceMeta as unknown as { url: string }).url.startsWith("/social-media/") ||
          (voiceMeta as unknown as { url: string }).url.includes("/api/v1/social/media/"))
          ? (voiceMeta as unknown as { url: string }).url
          : "";
      const rawUrl = voiceDirect || buildFileUrl(voiceMeta.file_id);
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

  // Strip auto-prepended quote-excerpt prefix (when structured quote cards are present) and sticker/voice placeholders
  const effectiveBody = useMemo(() => {
    const raw = message.body || "";
    if (!raw.trim()) return "";

    const bodyWithoutQuotePrefix =
      quoteExcerpts.length > 0
        ? stripMatchingQuotePrefixFromBody(raw, quoteExcerpts, {
            stripLeadingFullReplyLine: showWholeReplyCard,
          })
        : raw;
    if (!bodyWithoutQuotePrefix.trim()) return "";

    const lines = bodyWithoutQuotePrefix.split(/\r?\n/);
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
  }, [message.body, quoteExcerpts, showWholeReplyCard, sticker, voices.length]);

  const nativeParsed = useMemo(
    () =>
      isFriendMessage
        ? {
            body: effectiveBody,
            annotations: [],
            contextChips: [],
            collapsedBlocks: [],
            commCoreEnvelope: null,
          }
        : parseNativeAgentMessage(effectiveBody),
    [effectiveBody, isFriendMessage]
  );
  const [expandedSystemIdx, setExpandedSystemIdx] = useState<Record<number, boolean>>({});
  const interactivePrompt = useMemo(
    () =>
      isFriendMessage
        ? null
        : parseInteractivePrompt(message.meta?.interactive_prompt, message.msg_id),
    [isFriendMessage, message.meta?.interactive_prompt, message.msg_id]
  );
  const streamStatus = isFriendMessage
    ? null
    : message.meta?.stream_status === "streaming" || message.meta?.stream_status === "aborted"
      ? (message.meta.stream_status as "streaming" | "aborted")
      : null;

  const inlineThinkSplit = useMemo(
    () =>
      isFriendMessage
        ? { body: nativeParsed.body, thinkBlocks: [] }
        : extractInlineThinkBlocks(nativeParsed.body, {
            isStreaming: streamStatus === "streaming",
          }),
    [isFriendMessage, nativeParsed.body, streamStatus]
  );
  const inlineVisualizeSplit = useMemo(
    () =>
      isFriendMessage
        ? { body: inlineThinkSplit.body, widgetBlocks: [] }
        : extractInlineVisualizeBlocks(inlineThinkSplit.body, files),
    [files, inlineThinkSplit.body, isFriendMessage]
  );
  const agentBlocks = useMemo(
    () =>
      isFriendMessage
        ? []
        : extractAgentBlocksFromMessage(message, {
            inlineThinkBlocks: inlineThinkSplit.thinkBlocks,
            inlineWidgetBlocks: inlineVisualizeSplit.widgetBlocks,
          }),
    [inlineThinkSplit.thinkBlocks, inlineVisualizeSplit.widgetBlocks, isFriendMessage, message]
  );
  const leadingAgentBlocks = useMemo(
    () =>
      agentBlocks.filter(
        (b) =>
          b.type === "thinking" ||
          b.type === "plan" ||
          b.type === "subagent" ||
          b.type === "tool_call" ||
          b.type === "terminal" ||
          b.type === "diff"
      ),
    [agentBlocks]
  );
  const trailingAgentBlocks = useMemo(
    () =>
      agentBlocks.filter(
        (b) =>
          b.type === "html_widget" ||
          b.type === "diagram" ||
          b.type === "svg" ||
          b.type === "chart" ||
          b.type === "callout" ||
          b.type === "gallery" ||
          b.type === "file_card" ||
          b.type === "approval" ||
          b.type === "kv_card" ||
          b.type === "unknown"
      ),
    [agentBlocks]
  );

  const displayMarkdownBody = inlineVisualizeSplit.body;
  const hasEffectiveBody = displayMarkdownBody.length > 0;
  const hasNativeCards =
    nativeParsed.annotations.length > 0 ||
    nativeParsed.contextChips.length > 0 ||
    nativeParsed.collapsedBlocks.length > 0 ||
    Boolean(nativeParsed.commCoreEnvelope) ||
    Boolean(interactivePrompt) ||
    agentBlocks.length > 0;

  // Pure sticker mode: borderless clean sticker presentation when there is no reply quote, extra body, attachments, or refs
  const isPureSticker =
    Boolean(sticker) &&
    !repliedMessage &&
    !showWholeReplyCard &&
    quoteExcerpts.length === 0 &&
    !hasEffectiveBody &&
    !hasNativeCards &&
    images.length === 0 &&
    voices.length === 0 &&
    files.length === 0 &&
    mentions.length === 0 &&
    contextRefs.length === 0;

  // Pure file card mode: minimal outer padding so 360px narrow screens give file titles generous room (QQ-style)
  const isPureFileCard =
    !sticker &&
    !repliedMessage &&
    !showWholeReplyCard &&
    quoteExcerpts.length === 0 &&
    !hasEffectiveBody &&
    !hasNativeCards &&
    images.length === 0 &&
    voices.length === 0 &&
    files.length > 0 &&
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
    const lat = displayElapsedLabel ? ` (${displayElapsedLabel})` : "";
    lines.push(`当前状态：${displayStageLabel}${lat}`);
    if (displayStageNote) {
      lines.push(`备注：${displayStageNote}`);
    }
    const detailedNotes = Array.from(stateByStage.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, entry]) => Boolean(entry.note && entry.note.trim()))
      .map(([step, entry]) => {
        const displayStep =
          entry.result === "failed" && failedStep !== null ? failedStep : step;
        return `[${STAGE_LABELS[displayStep]}] ${entry.note}`;
      });
    if (detailedNotes.length > 0) {
      lines.push(...detailedNotes);
    }
    lines.push("点击展开五段送达详情");
    return lines.join("\n");
  }, [displayElapsedLabel, displayStageLabel, displayStageNote, failedStep, stateByStage]);

  const boardResolveCtx = useMemo(
    () => ({
      entities: allEntities,
      personalization: personalization || {
        entity_aliases: {},
        resolved_titles: {},
        entity_avatars: {},
        owner_display_name: ownerDisplayName,
        owner_avatar_data_url: ownerAvatarDataUrl,
      },
      ownerPeerId,
    }),
    [allEntities, ownerAvatarDataUrl, ownerDisplayName, ownerPeerId, personalization]
  );

  const resolvedBoardAuthor = useMemo(
    () => (isBoard ? resolveBoardPostAuthor(message, boardMembers, boardResolveCtx) : null),
    [boardMembers, boardResolveCtx, isBoard, message]
  );

  const resolvedMentionChips = useMemo(
    () =>
      mentions.map((raw) =>
        resolveBoardMentionChip(raw, boardMembers, boardResolveCtx)
      ),
    [boardMembers, boardResolveCtx, mentions]
  );

  const senderTitle =
    isBoard && resolvedBoardAuthor
      ? resolvedBoardAuthor.displayName
      : isFriendMessage && entityTitle?.trim()
        ? entityTitle.trim()
        : resolveSafeMessageSenderTitle(message, entityTitle, entityConversationId);
  const incomingAvatarUrl =
    isBoard && resolvedBoardAuthor
      ? resolvedBoardAuthor.avatarDataUrl
      : entityAvatarDataUrl;
  const senderMachineId = isFriendMessage
    ? ""
    : (isBoard && resolvedBoardAuthor?.machineId) || message.sender_display?.machine_id || message.from_machine;
  const senderHost = isFriendMessage
    ? ""
    : (isBoard && resolvedBoardAuthor?.host) || message.sender_display?.host;
  const senderHostTag =
    !isFriendMessage && isBoard && senderHost && senderHost !== "board" && senderHost !== "owner"
      ? formatHostName(senderHost)
      : "";
  const canOpenAuthorProfile = Boolean(
    isBoard && resolvedBoardAuthor && !resolvedBoardAuthor.isOwner && onOpenBoardMemberProfile
  );
  const canJumpToAuthorDirect = Boolean(
    isBoard && resolvedBoardAuthor?.canJumpDirect && resolvedBoardAuthor.entityId && onJumpToEntity
  );
  const avatarLongPressTimerRef = useRef<number | null>(null);
  const avatarLongPressedRef = useRef(false);
  const avatarPressStartRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    return () => {
      if (avatarLongPressTimerRef.current !== null) {
        window.clearTimeout(avatarLongPressTimerRef.current);
        avatarLongPressTimerRef.current = null;
      }
    };
  }, []);

  const clearAvatarLongPress = useCallback(() => {
    if (avatarLongPressTimerRef.current !== null) {
      window.clearTimeout(avatarLongPressTimerRef.current);
      avatarLongPressTimerRef.current = null;
    }
    avatarPressStartRef.current = null;
  }, []);

  const handleAvatarPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!isBoard || !resolvedBoardAuthor || resolvedBoardAuthor.isOwner || !onQuickMentionBoardMember) {
        return;
      }
      avatarLongPressedRef.current = false;
      clearAvatarLongPress();
      avatarPressStartRef.current = { x: e.clientX, y: e.clientY };
      avatarLongPressTimerRef.current = window.setTimeout(() => {
        avatarLongPressTimerRef.current = null;
        avatarPressStartRef.current = null;
        avatarLongPressedRef.current = true;
        onQuickMentionBoardMember(resolvedBoardAuthor);
      }, 420);
    },
    [clearAvatarLongPress, isBoard, onQuickMentionBoardMember, resolvedBoardAuthor]
  );

  const handleAvatarPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      const start = avatarPressStartRef.current;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
        clearAvatarLongPress();
      }
    },
    [clearAvatarLongPress]
  );

  const quoteSenderTitle = isOut ? ownerDisplayName || "主人" : senderTitle;
  const ownerInitial = ((ownerDisplayName || "").trim() || "我").slice(0, 1).toUpperCase();
  const validatedClientCreatedAt = resolveValidClientCreatedAtMs(
    message.meta,
    message.created_at_ms,
    (message as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
  );
  const hasPreservedClientTime =
    validatedClientCreatedAt !== message.created_at_ms &&
    validatedClientCreatedAt < message.created_at_ms &&
    message.created_at_ms - validatedClientCreatedAt <= 7 * 24 * 60 * 60 * 1000;
  const displayCreatedAtMs = hasPreservedClientTime ? validatedClientCreatedAt : message.created_at_ms;
  const displayTimestampTitle = hasPreservedClientTime
    ? `发送于 ${formatFullTimestamp(validatedClientCreatedAt)} · 同步于 ${formatFullTimestamp(message.created_at_ms)}`
    : formatFullTimestamp(message.created_at_ms);
  const triggerQuoteJump = useCallback(
    (target: { msgId?: string; quoteText?: string }) => {
      if (!onJumpToQuote) return;
      const selected = typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
      if (selected) return;
      onJumpToQuote({ ...target, sourceMsgId: message.msg_id });
    },
    [message.msg_id, onJumpToQuote]
  );

  return (
    <div
      data-msg-id={message.msg_id}
      data-multi-selected={multiSelectMode && multiSelected ? "1" : undefined}
      onClickCapture={
        multiSelectMode && onToggleMultiSelect
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleMultiSelect(message);
            }
          : undefined
      }
      onContextMenuCapture={
        multiSelectMode
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
            }
          : undefined
      }
      className={`anim-bubble flex items-start gap-2 max-w-full min-w-0 ${
        multiSelectMode ? "cursor-pointer rounded-2xl px-1.5 py-1 select-none transition-colors" : ""
      } ${isOut ? "justify-end" : "justify-start"} ${isSearchHighlighted ? "catlink-msg-search-flash" : ""}`}
      style={
        multiSelectMode && multiSelected
          ? { background: "rgba(47, 155, 244, 0.12)" }
          : undefined
      }
    >
      {/* Left multi-select checkbox column (stays pinned to left edge for both incoming and outgoing rows) */}
      {multiSelectMode && (
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onToggleMultiSelect?.(message);
          }}
          aria-label={multiSelected ? "取消勾选此消息" : "勾选此消息"}
          aria-pressed={multiSelected}
          className={`w-5 h-5 mt-2 rounded-full border-2 flex items-center justify-center shrink-0 transition-all cursor-pointer ${
            isOut ? "mr-auto" : ""
          }`}
          style={
            multiSelected
              ? {
                  background: "var(--accent)",
                  borderColor: "var(--accent)",
                  color: "var(--accent-text)",
                }
              : {
                  background: "rgba(var(--surface-rgb), 0.72)",
                  borderColor: "var(--border-color)",
                }
          }
        >
          {multiSelected && <Check className="w-3 h-3 stroke-[3]" />}
        </button>
      )}
      {/* Incoming peer avatar — strictly top-aligned (items-start); long-press/right-click @ in boards */}
      {!isOut && (
        <button
          type="button"
          onPointerDown={handleAvatarPointerDown}
          onPointerMove={handleAvatarPointerMove}
          onPointerUp={clearAvatarLongPress}
          onPointerLeave={clearAvatarLongPress}
          onPointerCancel={clearAvatarLongPress}
          onContextMenu={(e) => {
            if (isBoard && resolvedBoardAuthor && !resolvedBoardAuthor.isOwner && onQuickMentionBoardMember) {
              e.preventDefault();
              clearAvatarLongPress();
              onQuickMentionBoardMember(resolvedBoardAuthor);
            }
          }}
          onClick={() => {
            if (avatarLongPressedRef.current) {
              avatarLongPressedRef.current = false;
              return;
            }
            if (canOpenAuthorProfile && resolvedBoardAuthor) {
              onOpenBoardMemberProfile?.(resolvedBoardAuthor);
            } else if (canJumpToAuthorDirect && resolvedBoardAuthor?.entityId) {
              onJumpToEntity?.(resolvedBoardAuthor.entityId);
            } else {
              onClickEntityAvatar();
            }
          }}
          title={
            isBoard && resolvedBoardAuthor && !resolvedBoardAuthor.isOwner
              ? `点击查看「${senderTitle}」资料与私聊 · 长按/右键快捷 @TA`
              : canJumpToAuthorDirect
                ? `点击进入与「${senderTitle}」的单聊`
                : "点击更换该对话头像"
          }
          className={`w-8 h-8 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold cursor-pointer mt-0.5 shadow-sm ring-1 ring-white/25 select-none ${
            multiSelectMode ? "pointer-events-none" : ""
          }`}
          style={{
            background: incomingAvatarUrl ? "transparent" : "var(--accent-soft)",
            color: "var(--accent-strong)",
          }}
        >
          {incomingAvatarUrl ? (
            <img
              src={incomingAvatarUrl}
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
        } ${multiSelectMode ? "pointer-events-none select-none" : ""}`}
      >
        {/* Sender header row right beside the top-aligned avatar with frosted chip backing */}
        {!isOut && (
          <div className="flex items-center gap-1.5 mb-1 catlink-scaled-preview max-w-full flex-wrap">
            {canOpenAuthorProfile && resolvedBoardAuthor ? (
              <button
                type="button"
                onClick={() => onOpenBoardMemberProfile?.(resolvedBoardAuthor)}
                title={`查看「${senderTitle}」资料、私聊或加通讯录`}
                className="catlink-sender-chip inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold max-w-full shadow-xs cursor-pointer hover:opacity-90"
                style={{ color: "var(--text-primary)" }}
              >
                <span className="truncate">{senderTitle}</span>
              </button>
            ) : canJumpToAuthorDirect && resolvedBoardAuthor?.entityId ? (
              <button
                type="button"
                onClick={() => onJumpToEntity?.(resolvedBoardAuthor.entityId!)}
                title={`进入「${senderTitle}」单聊`}
                className="catlink-sender-chip inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold max-w-full shadow-xs cursor-pointer hover:opacity-90"
                style={{ color: "var(--text-primary)" }}
              >
                <span className="truncate">{senderTitle}</span>
              </button>
            ) : (
              <span
                className="catlink-sender-chip inline-flex items-center px-2 py-0.5 rounded-full font-semibold max-w-full shadow-xs"
                style={{ color: "var(--text-primary)" }}
              >
                <span className="truncate">{senderTitle}</span>
              </span>
            )}
            {senderMachineId && (
              <span
                className="catlink-sender-chip px-1.5 py-[1px] rounded-full text-[0.86em] shrink-0"
                style={{ color: "var(--text-secondary)" }}
              >
                {formatMachineName(senderMachineId)}
              </span>
            )}
            {senderHostTag && (
              <span
                className="catlink-sender-chip px-1.5 py-[1px] rounded-full text-[0.86em] shrink-0"
                style={{ color: "var(--accent-strong)" }}
              >
                {senderHostTag}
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
              ? `flex flex-col ${isOut ? "items-end" : "items-start"} px-1 py-0.5`
              : `rounded-[20px] ${
                  isPureFileCard
                    ? "p-1.5"
                    : compactBubbles
                      ? "px-3 py-2"
                      : "px-3.5 py-2.5"
                } ${
                  isOut
                    ? "glass-bubble-out rounded-tr-[6px]"
                    : "glass-bubble-in rounded-tl-[6px]"
                }`
          }`}
        >
          {/* Quote / Reply reference block (uses live repliedMessage, falling back to meta.reply_preview when target is outside loaded window or mid-sync) */}
          {showWholeReplyCard && (
            <div
              role={onJumpToQuote && wholeReplyTargetMsgId ? "button" : undefined}
              tabIndex={onJumpToQuote && wholeReplyTargetMsgId ? 0 : undefined}
              title={onJumpToQuote && wholeReplyTargetMsgId ? "点击定位到原消息" : undefined}
              data-reply-reference-card="1"
              data-reply-target-msg-id={wholeReplyTargetMsgId || undefined}
              onClick={
                onJumpToQuote && wholeReplyTargetMsgId
                  ? () => triggerQuoteJump({ msgId: wholeReplyTargetMsgId })
                  : undefined
              }
              onKeyDown={
                onJumpToQuote && wholeReplyTargetMsgId
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        triggerQuoteJump({ msgId: wholeReplyTargetMsgId });
                      }
                    }
                  : undefined
              }
              className={`mb-1.5 px-2.5 py-1 rounded-xl catlink-scaled-preview border-l-2 max-w-full min-w-0 overflow-hidden ${
                onJumpToQuote && wholeReplyTargetMsgId
                  ? "cursor-pointer transition-all hover:brightness-110 active:scale-[0.99]"
                  : ""
              }`}
              style={{
                background: "rgba(var(--surface-rgb), 0.36)",
                borderColor: "var(--accent)",
              }}
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <div className="font-semibold text-[0.92em] truncate min-w-0" style={{ color: "var(--accent-strong)" }}>
                  {wholeReplySenderLabel}
                </div>
                {onJumpToQuote && wholeReplyTargetMsgId && (
                  <CornerUpLeft className="w-3 h-3 opacity-55 shrink-0" aria-hidden="true" />
                )}
              </div>
              <div className="truncate opacity-80">{wholeReplyExcerptText}</div>
            </div>
          )}

          {/* Structured partial text quote excerpt cards (with optional per-item annotation) */}
          {quoteExcerpts.length > 0 && (
            <div className="mb-1.5 space-y-1.5 max-w-full min-w-0">
              {quoteExcerpts.map((excerpt, qIdx) => {
                const resolvedExcerptSender =
                  excerpt.is_owner === true
                    ? ownerDisplayName || excerpt.sender_title || "主人"
                    : repliedMessage && repliedMessage.msg_id === excerpt.msg_id
                      ? isOwnerMessage(repliedMessage, ownerPeerId, selfUid)
                        ? ownerDisplayName
                        : resolveSafeMessageSenderTitle(
                            repliedMessage,
                            entityTitle,
                            entityConversationId
                          )
                      : excerpt.sender_title;
                const excerptComment = excerpt.comment?.trim() || "";
                const canJumpExcerpt = Boolean(onJumpToQuote && excerpt.msg_id);
                return (
                  <div
                    key={excerpt.id}
                    role={canJumpExcerpt ? "button" : undefined}
                    tabIndex={canJumpExcerpt ? 0 : undefined}
                    title={canJumpExcerpt ? "点击跳转到原文对应段落" : undefined}
                    data-quote-excerpt-card="1"
                    data-quote-target-msg-id={excerpt.msg_id}
                    onClick={
                      canJumpExcerpt
                        ? () =>
                            triggerQuoteJump({
                              msgId: excerpt.msg_id,
                              quoteText: excerpt.text,
                            })
                        : undefined
                    }
                    onKeyDown={
                      canJumpExcerpt
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              triggerQuoteJump({
                                msgId: excerpt.msg_id,
                                quoteText: excerpt.text,
                              });
                            }
                          }
                        : undefined
                    }
                    className={`px-2.5 py-1.5 rounded-xl catlink-scaled-preview border-l-[3px] max-w-full min-w-0 overflow-hidden ${
                      canJumpExcerpt ? "cursor-pointer transition-all hover:brightness-110 active:scale-[0.99]" : ""
                    }`}
                    style={{
                      background: "rgba(var(--surface-rgb), 0.44)",
                      borderColor: "var(--accent)",
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
                        style={{
                          background: "var(--accent-soft)",
                          color: "var(--accent-strong)",
                        }}
                      >
                        {quoteExcerpts.length > 1 ? `片段 #${qIdx + 1}` : "片段"}
                      </span>
                      <span
                        className="font-semibold text-[0.92em] truncate min-w-0"
                        style={{ color: "var(--accent-strong)" }}
                      >
                        {resolvedExcerptSender}
                      </span>
                      {canJumpExcerpt && (
                        <CornerUpLeft
                          className="w-3 h-3 opacity-55 shrink-0 ml-auto"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap break-words line-clamp-4 opacity-80 leading-snug">
                      {excerpt.text}
                    </div>
                    {excerptComment && (
                      <div
                        className="mt-1.5 pt-1.5 border-t border-[var(--border-subtle)] flex items-start gap-1.5 min-w-0"
                      >
                        <span
                          className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0 mt-[1px]"
                          style={{
                            background: "var(--accent)",
                            color: "var(--accent-text)",
                          }}
                        >
                          批注
                        </span>
                        <div className="text-[1.03em] font-medium whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed min-w-0 flex-1 select-text">
                          {excerptComment}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* @Mention wake tags */}
          {resolvedMentionChips.length > 0 && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1 max-w-full">
              {resolvedMentionChips.map((chip, idx) => {
                const canJumpChip = Boolean(!chip.isAll && !chip.isOwner && chip.entityId && onJumpToEntity);
                if (canJumpChip) {
                  return (
                    <button
                      key={`${chip.raw}_${idx}`}
                      type="button"
                      onClick={() => onJumpToEntity?.(chip.entityId!)}
                      title={`精准唤醒 @${chip.label}（点击进入单聊）`}
                      className="spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium max-w-full cursor-pointer"
                      style={{
                        background: "rgba(14, 165, 233, 0.16)",
                        border: "1px solid rgba(14, 165, 233, 0.34)",
                        color: "var(--accent-strong)",
                      }}
                    >
                      {chip.avatarDataUrl ? (
                        <img
                          src={chip.avatarDataUrl}
                          alt={chip.label}
                          className="w-3.5 h-3.5 rounded-full object-cover shrink-0"
                        />
                      ) : (
                        <AtSign className="w-3 h-3 shrink-0" />
                      )}
                      <span className="truncate">{chip.label}</span>
                    </button>
                  );
                }
                return (
                  <span
                    key={`${chip.raw}_${idx}`}
                    title={`精准唤醒 @${chip.label}`}
                    className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[11px] font-medium max-w-full"
                    style={{
                      background: chip.isAll
                        ? "rgba(245, 158, 11, 0.18)"
                        : "rgba(14, 165, 233, 0.16)",
                      border: chip.isAll
                        ? "1px solid rgba(245, 158, 11, 0.34)"
                        : "1px solid rgba(14, 165, 233, 0.34)",
                      color: chip.isAll ? "var(--warn)" : "var(--accent-strong)",
                    }}
                  >
                    <AtSign className="w-3 h-3 shrink-0" />
                    <span className="truncate">{chip.label}</span>
                  </span>
                );
              })}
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

                if (ref.kind === "friend") {
                  const friendTitle =
                    ref.title?.trim() ||
                    ref.label?.trim().replace(/\s*·\s*(?:仅名片|最近\s*\d+\s*轮|指定.*)$/, "") ||
                    "好友";
                  const depthLabel = formatContextRefDepth(ref);
                  const canJump = Boolean(onJumpToEntity && ref.entity_id);
                  const inner = (
                    <>
                      <span
                        className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                        style={{
                          background: "rgba(16, 185, 129, 0.16)",
                          color: "var(--ok)",
                        }}
                      >
                        <User className="w-3.5 h-3.5" />
                      </span>
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="text-[11.5px] font-semibold truncate">
                            引用好友对话：{friendTitle}
                          </span>
                          <span
                            className="text-[10px] px-1.5 py-[0.5px] rounded-full shrink-0 font-medium"
                            style={{
                              background: "rgba(16, 185, 129, 0.16)",
                              color: "var(--ok)",
                            }}
                          >
                            {depthLabel}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 flex-wrap min-w-0">
                          <span
                            className="inline-flex items-center gap-0.5 text-[9.5px] px-1.5 py-[0.5px] rounded-full font-semibold shrink-0"
                            style={{
                              background: "rgba(16, 185, 129, 0.12)",
                              border: "1px solid rgba(16, 185, 129, 0.28)",
                              color: "var(--ok)",
                            }}
                          >
                            <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                            <span>仅 AI 只读参考</span>
                          </span>
                          {ref.preview && (
                            <span className="text-[10px] opacity-70 truncate min-w-0 flex-1">
                              {ref.preview}
                            </span>
                          )}
                        </div>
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
                      title={`点击跳转到与「${friendTitle}」的好友聊天`}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl cursor-pointer max-w-full min-w-0"
                      style={{
                        background: "rgba(16, 185, 129, 0.08)",
                        border: "1px solid rgba(16, 185, 129, 0.36)",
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
                        background: "rgba(16, 185, 129, 0.08)",
                        border: "1px solid rgba(16, 185, 129, 0.36)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {inner}
                    </div>
                  );
                }

                if (ref.kind === "room") {
                  const roomTitle = ref.title?.trim() || ref.label?.trim() || "混合群聊";
                  const depthLabel = formatContextRefDepth(ref);
                  const canJump = Boolean(onJumpToEntity && ref.entity_id);
                  const inner = (
                    <>
                      <span
                        className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                        style={{
                          background: "rgba(16, 185, 129, 0.16)",
                          color: "var(--ok)",
                        }}
                      >
                        <Users className="w-3.5 h-3.5" />
                      </span>
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="text-[11.5px] font-semibold truncate">{roomTitle}</span>
                          <span
                            className="text-[10px] px-1.5 py-[0.5px] rounded-full shrink-0 font-medium"
                            style={{
                              background: "rgba(16, 185, 129, 0.16)",
                              color: "var(--ok)",
                            }}
                          >
                            {depthLabel}
                          </span>
                        </div>
                        {ref.preview && (
                          <div className="text-[10px] opacity-70 truncate mt-0.5">{ref.preview}</div>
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
                      title={`点击跳转到群聊「${roomTitle}」`}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl cursor-pointer max-w-full min-w-0"
                      style={{
                        background: "rgba(16, 185, 129, 0.08)",
                        border: "1px solid rgba(16, 185, 129, 0.34)",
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
                        background: "rgba(16, 185, 129, 0.08)",
                        border: "1px solid rgba(16, 185, 129, 0.34)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {inner}
                    </div>
                  );
                }

                const rawRefTitle = ref.title?.trim() || "";
                const rawRefLabel = ref.label?.trim() || "";
                const fallbackCoordTitle = [
                  ref.machine_id ? formatMachineName(ref.machine_id) : "",
                  ref.host ? formatHostName(ref.host) : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                const convTitle =
                  (rawRefTitle && !isGenericOrRawTitle(rawRefTitle, ref.conversation_id)
                    ? rawRefTitle
                    : "") ||
                  (rawRefLabel && !isGenericOrRawTitle(rawRefLabel, ref.conversation_id)
                    ? rawRefLabel
                    : "") ||
                  fallbackCoordTitle ||
                  "引用对话";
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

          {/* Custom Sticker rendering (clean borderless image <= 120px + right-click/long-press menu + floating hover label) */}
          {sticker && (
            <div
              className={`group/sticker relative inline-flex flex-col ${
                isPureSticker && isOut ? "items-end" : "items-start"
              } ${isPureSticker ? "" : "mb-1.5"}`}
            >
              <button
                type="button"
                onClick={() => {
                  if (stickerLongPressTriggeredRef.current) {
                    stickerLongPressTriggeredRef.current = false;
                    return;
                  }
                  onOpenLightbox(
                    [{ url: sticker.dataUrl, rawUrl: sticker.dataUrl, name: sticker.label }],
                    0
                  );
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (
                    stickerLongPressTriggeredRef.current ||
                    (typeof window !== "undefined" && Boolean(window.CatLinkAndroid))
                  ) {
                    return;
                  }
                  setImageMenu({
                    mode: "desktop",
                    x: e.clientX,
                    y: e.clientY,
                    url: sticker.dataUrl,
                    rawUrl: sticker.dataUrl,
                    name: sticker.label,
                    onViewLarge: () =>
                      onOpenLightbox(
                        [{ url: sticker.dataUrl, rawUrl: sticker.dataUrl, name: sticker.label }],
                        0
                      ),
                  });
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0];
                  if (!touch) return;
                  stickerLongPressTriggeredRef.current = false;
                  clearStickerLongPress();
                  stickerLongPressStartRef.current = { x: touch.clientX, y: touch.clientY };
                  stickerLongPressTimerRef.current = window.setTimeout(() => {
                    stickerLongPressTriggeredRef.current = true;
                    stickerLongPressTimerRef.current = null;
                    setImageMenu({
                      mode: "mobile",
                      x: touch.clientX,
                      y: touch.clientY,
                      url: sticker.dataUrl,
                      rawUrl: sticker.dataUrl,
                      name: sticker.label,
                      onViewLarge: () =>
                        onOpenLightbox(
                          [{ url: sticker.dataUrl, rawUrl: sticker.dataUrl, name: sticker.label }],
                          0
                        ),
                    });
                  }, 420);
                }}
                onTouchMove={(e) => {
                  const start = stickerLongPressStartRef.current;
                  const touch = e.touches[0];
                  if (!start || !touch) return;
                  if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
                    clearStickerLongPress();
                  }
                }}
                onTouchEnd={clearStickerLongPress}
                onTouchCancel={clearStickerLongPress}
                className="block rounded-xl cursor-pointer focus:outline-none"
                title={`表情包：${sticker.label}（点击查看大图，右键/长按更多操作）`}
              >
                <img
                  src={sticker.dataUrl}
                  alt={sticker.label}
                  loading="lazy"
                  draggable={false}
                  style={{ WebkitTouchCallout: "none" }}
                  className="block max-w-[120px] max-h-[120px] w-auto h-auto object-contain rounded-xl select-none drop-shadow-sm"
                />
              </button>
              {sticker.label ? (
                <span
                  className={`pointer-events-none opacity-0 group-hover/sticker:opacity-100 transition-opacity absolute z-20 bottom-full ${
                    isPureSticker && isOut ? "right-0" : "left-0"
                  } mb-1 max-w-[min(200px,70vw)] truncate whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] glass-chrome shadow-sm`}
                  style={{ color: "var(--text-secondary)" }}
                >
                  {sticker.label}
                </span>
              ) : null}
            </div>
          )}

          {/* Native hybrid envelope origin badge (never mislabels agent_message/external_event as direct owner input; disabled in friend chats) */}
          {!isFriendMessage && (() => {
            const metaEnv = message.meta?.comm_core_envelope as
              | { sourceKind?: string; sourceLabel?: string; machineId?: string }
              | undefined;
            const env =
              nativeParsed.commCoreEnvelope ||
              (metaEnv && typeof metaEnv.sourceLabel === "string"
                ? {
                    sourceKind: metaEnv.sourceKind || "unknown",
                    sourceLabel: metaEnv.sourceLabel,
                    machineId: metaEnv.machineId,
                  }
                : message.origin_kind === "external_event"
                  ? {
                      sourceKind: "external_event",
                      sourceLabel: "外部事件转送",
                      machineId: message.from_machine,
                    }
                  : null);
            if (!env) return null;
            return (
              <div className="mb-1.5 flex items-center gap-1.5 flex-wrap max-w-full min-w-0">
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold max-w-full min-w-0"
                  style={{
                    background:
                      env.sourceKind === "human_message"
                        ? "var(--accent-soft)"
                        : "rgba(245, 158, 11, 0.16)",
                    color:
                      env.sourceKind === "human_message"
                        ? "var(--accent-strong)"
                        : "var(--warn)",
                  }}
                >
                  <span className="truncate">{env.sourceLabel}</span>
                  {env.machineId && (
                    <span className="opacity-75 shrink-0">· {formatMachineName(env.machineId)}</span>
                  )}
                </span>
              </div>
            );
          })()}

          {/* Collapsed native host system blocks (Codex XML / AGENTS.md / AGY CONTEXT_SUMMARY / CC task-notification) */}
          {nativeParsed.collapsedBlocks.length > 0 && (
            <div className="mb-2 space-y-1 max-w-full min-w-0">
              {nativeParsed.collapsedBlocks.map((blk, idx) => {
                const isOpen = Boolean(expandedSystemIdx[idx]);
                return (
                  <div
                    key={`sys_${idx}`}
                    className="rounded-xl overflow-hidden text-[11px]"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.42)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSystemIdx((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-black/5"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="px-1.5 py-[0.5px] rounded-md text-[9.5px] font-semibold shrink-0"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.7)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {blk.label}
                        </span>
                        <span className="truncate opacity-75">{blk.summary || "点击展开查看原始上下文"}</span>
                      </div>
                      {isOpen ? (
                        <ChevronUp className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      )}
                    </button>
                    {isOpen && (
                      <pre
                        className="px-2.5 py-2 text-[10.5px] leading-relaxed whitespace-pre-wrap break-all max-h-[220px] overflow-y-auto border-t border-[var(--border-subtle)] font-mono opacity-85"
                        style={{ background: "rgba(0, 0, 0, 0.06)" }}
                      >
                        {blk.raw}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Extracted Codex / IDE context file chips */}
          {nativeParsed.contextChips.length > 0 && (
            <div className="mb-2 flex items-center gap-1.5 flex-wrap max-w-full min-w-0">
              {nativeParsed.contextChips.map((chip, idx) => (
                <span
                  key={`ctx_${idx}`}
                  title={chip.detail}
                  className="inline-flex items-center gap-1 max-w-full px-2 py-0.5 rounded-lg text-[10.5px] font-medium"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.52)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <FileCode2 className="w-3 h-3 shrink-0" style={{ color: "var(--accent-strong)" }} />
                  <span className="truncate max-w-[180px]">{chip.name}</span>
                </span>
              ))}
            </div>
          )}

          {/* Structured Codex Response Annotations / AGY Quote cards */}
          {nativeParsed.annotations.length > 0 && (
            <div className="mb-2 space-y-1.5 max-w-full min-w-0">
              {nativeParsed.annotations.map((ann) => {
                const canJumpAnn = Boolean(onJumpToQuote && ann.quote && ann.quote.trim());
                return (
                  <div
                    key={ann.id}
                    role={canJumpAnn ? "button" : undefined}
                    tabIndex={canJumpAnn ? 0 : undefined}
                    title={canJumpAnn ? "点击跳转到原文对应段落" : undefined}
                    onClick={
                      canJumpAnn
                        ? () => triggerQuoteJump({ quoteText: ann.quote })
                        : undefined
                    }
                    onKeyDown={
                      canJumpAnn
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              triggerQuoteJump({ quoteText: ann.quote });
                            }
                          }
                        : undefined
                    }
                    className={`rounded-xl px-2.5 py-2 border-l-[3px] space-y-1.5 max-w-full min-w-0 overflow-hidden ${
                      canJumpAnn ? "cursor-pointer transition-all hover:brightness-110 active:scale-[0.99]" : ""
                    }`}
                    style={{
                      background: "rgba(var(--surface-rgb), 0.50)",
                      borderColor: "var(--accent)",
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {ann.sourceLabel || "片段批注"}
                      </span>
                      {canJumpAnn && (
                        <CornerUpLeft
                          className="w-3 h-3 opacity-55 shrink-0 ml-auto"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    {ann.quote && (
                      <div
                        className="text-[11.5px] leading-relaxed opacity-80 whitespace-pre-wrap [overflow-wrap:anywhere] pl-2 border-l border-[var(--border-subtle)]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {ann.quote}
                      </div>
                    )}
                    {ann.comment && (
                      <div className="text-[12.5px] font-medium leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] select-text">
                        {ann.comment}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Leading structured agent blocks (thinking / plan / subagent / tool calls / terminal / code diffs) */}
          {leadingAgentBlocks.length > 0 && (
            <div className={hasEffectiveBody ? "mb-2" : ""}>
              <AgentBlocksView
                blocks={leadingAgentBlocks}
                submittingApprovalId={submittingApprovalId}
                onSubmitApproval={onSubmitApproval}
                resolveFileUrl={buildFileUrl}
                resolveGatewayUrl={resolveGatewayAttachmentUrl}
                onOpenLightbox={onOpenLightbox}
                onOpenFile={onOpenFile}
              />
            </div>
          )}

          {/* Clean Safe Markdown body (annotated as single-message partial quote root) */}
          {hasEffectiveBody && (
            <div className="relative min-w-0 max-w-full">
              <div
                data-msg-quote-root="1"
                data-msg-id={message.msg_id}
                data-msg-sender={quoteSenderTitle}
                data-msg-is-owner={isOut ? "1" : "0"}
                className="selectable-text min-w-0 max-w-full"
              >
                <MarkdownMessage
                  content={displayMarkdownBody}
                  compact={compactBubbles}
                  disableRichCodeBlocks={isFriendMessage}
                  className="catlink-scaled-msg"
                  onCopyCode={(code, blockIdx) => onCopyCode(`${message.msg_id}_${blockIdx}`, code)}
                  onOpenLightbox={onOpenLightbox}
                  onOpenFile={onOpenFile}
                  resolveImageSrc={resolveMarkdownImageSrc}
                  loadCachedImageUrl={loadCachedImageUrl}
                />
              </div>
              {activeQuoteHighlight &&
                activeQuoteHighlight.msgId === message.msg_id &&
                activeQuoteHighlight.rects.length > 0 && (
                  <div
                    key={activeQuoteHighlight.nonce}
                    aria-hidden="true"
                    data-quote-highlight-overlay="1"
                    className="pointer-events-none absolute inset-0 overflow-hidden z-[2]"
                  >
                    {activeQuoteHighlight.rects.map((rect, rIdx) => (
                      <span
                        key={rIdx}
                        className="catlink-quote-text-highlight"
                        style={{
                          left: `${rect.left}px`,
                          top: `${rect.top}px`,
                          width: `${rect.width}px`,
                          height: `${rect.height}px`,
                        }}
                      />
                    ))}
                  </div>
                )}
            </div>
          )}

          {/* Streaming / aborted live indicator */}
          {streamStatus === "streaming" && (
            <div
              className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium"
              style={{ color: "var(--accent-strong)" }}
            >
              <span
                className="w-1.5 h-3.5 rounded-full animate-pulse inline-block"
                style={{ background: "var(--accent)" }}
              />
              <span>正在流式生成…</span>
            </div>
          )}
          {streamStatus === "aborted" && (
            <div
              className="mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium"
              style={{ background: "rgba(229, 153, 24, 0.16)", color: "var(--warn)" }}
            >
              <span>已停止生成</span>
            </div>
          )}

          {/* Interactive desktop-agent multiple-choice decision card */}
          {interactivePrompt && (
            <div className={hasEffectiveBody || hasNativeCards ? "mt-2" : ""}>
              <InteractivePromptCard
                prompt={interactivePrompt}
                submitting={submittingPromptId === interactivePrompt.prompt_id}
                onSubmit={(payload) =>
                  onSubmitInteractivePrompt?.({ ...payload, prompt: interactivePrompt })
                }
              />
            </div>
          )}

          {/* Trailing structured agent blocks (visual widgets / diagrams / charts / approvals / kv cards / unknown) */}
          {trailingAgentBlocks.length > 0 && (
            <div
              className={
                hasEffectiveBody || leadingAgentBlocks.length > 0 || Boolean(interactivePrompt)
                  ? "mt-2"
                  : ""
              }
            >
              <AgentBlocksView
                blocks={trailingAgentBlocks}
                submittingApprovalId={submittingApprovalId}
                onSubmitApproval={onSubmitApproval}
                resolveFileUrl={buildFileUrl}
                resolveGatewayUrl={resolveGatewayAttachmentUrl}
                onOpenLightbox={onOpenLightbox}
                onOpenFile={onOpenFile}
              />
            </div>
          )}

          {/* Adaptive Multi-Image Grid (1: natural aspect max-h-300px, 2: 2-col, 3+: compact 2/3-col grid) */}
          {images.length > 0 && (
            <AdaptiveImageGrid
              key={message.msg_id}
              images={images}
              hasTopGap={hasEffectiveBody || Boolean(sticker) || agentBlocks.length > 0}
              autoDownloadMedia={autoDownloadMedia}
              sourceOfflineHint={sourceOfflineHint}
              recoveryEpoch={recoveryEpoch}
              cacheEpoch={cacheEpoch}
              loadCachedImageUrl={loadCachedImageUrl}
              onOpenLightbox={onOpenLightbox}
              onOpenImageMenu={setImageMenu}
            />
          )}

          {/* Voice Message Bars (QQ/WeChat style rounded bar with live waveform, audio playback & full file actions) */}
          {voices.length > 0 && (() => {
            const voiceSlice = sliceAttachmentBatch(
              voices,
              DEFAULT_VISIBLE_VOICE_LIST_COUNT,
              voicesExpanded
            );
            const hiddenVoiceProgress = summarizeHiddenAttachmentProgress(
              voices,
              DEFAULT_VISIBLE_VOICE_LIST_COUNT,
              voicesExpanded,
              fileProgressByKey
            );
            return (
              <div className={`${hasEffectiveBody || images.length > 0 || agentBlocks.length > 0 ? "mt-2" : ""} space-y-1.5 max-w-full min-w-0`}>
                {voiceSlice.visible.map((v) => {
                  const descriptor: FileAttachmentDescriptor = {
                    key: v.key,
                    fileId: v.fileId,
                    name: v.name || "语音消息.webm",
                    bytes: v.bytes,
                    mime: v.mime || "audio/webm",
                    url: v.rawUrl || v.url,
                    rawUrl: v.rawUrl || v.url,
                  };
                  return (
                    <VoiceMessageBar
                      key={v.key}
                      msgId={message.msg_id}
                      senderTitle={quoteSenderTitle}
                      file={descriptor}
                      url={v.url}
                      durationMs={v.durationMs}
                      transcript={v.transcript}
                      voiceToTextEnabled={voiceToTextEnabled}
                      autoDownloadMedia={autoDownloadMedia}
                      isOut={isOut}
                      isCached={Boolean(cachedFileKeys?.[v.key])}
                      progress={fileProgressByKey?.[v.key]}
                      onOpenFile={onOpenFile}
                      onOpenFileMenu={onOpenFileMenu}
                    />
                  );
                })}
                {voiceSlice.collapsible && (
                  <button
                    type="button"
                    aria-expanded={voicesExpanded}
                    onClick={() => setVoicesExpanded((v) => !v)}
                    className="spring-btn w-full flex items-center justify-between gap-2 flex-wrap max-w-full px-3 py-1.5 rounded-xl text-[11.5px] font-medium cursor-pointer text-left leading-snug"
                    style={{
                      background: isOut
                        ? "rgba(var(--surface-rgb), 0.34)"
                        : "rgba(var(--surface-muted-rgb), 0.62)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    {voicesExpanded ? (
                      <>
                        <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                          <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                          <span className="min-w-0 break-words">
                            收起其余 {voiceSlice.totalCount - DEFAULT_VISIBLE_VOICE_LIST_COUNT} 条音频
                          </span>
                        </span>
                        <span className="text-[10.5px] opacity-80 shrink-0">
                          共 {voiceSlice.totalCount} 条
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                          <span className="min-w-0 break-words">
                            展开其余 {voiceSlice.hiddenCount} 条音频
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1.5 flex-wrap text-[10.5px] opacity-85 min-w-0">
                          <span>
                            共 {voiceSlice.totalCount} 条
                            {voiceSlice.totalBytes > 0 ? ` · ${formatBytes(voiceSlice.totalBytes)}` : ""}
                          </span>
                          {hiddenVoiceProgress.downloadingCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-medium"
                              style={{
                                background: "rgba(var(--accent-rgb), 0.16)",
                                color: "var(--accent-strong)",
                              }}
                            >
                              <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                              <span>含 {hiddenVoiceProgress.downloadingCount} 项下载中</span>
                            </span>
                          )}
                          {hiddenVoiceProgress.errorCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-medium"
                              style={{
                                background: "rgba(220, 38, 38, 0.16)",
                                color: "var(--danger)",
                              }}
                            >
                              <AlertCircle className="w-2.5 h-2.5 shrink-0" />
                              <span>含 {hiddenVoiceProgress.errorCount} 项失败</span>
                            </span>
                          )}
                        </span>
                      </>
                    )}
                  </button>
                )}
              </div>
            );
          })()}

          {/* Rich File Attachment Cards (QQ-style layout blended with CatLink frosted glass) */}
          {files.length > 0 && (() => {
            const fileSlice = sliceAttachmentBatch(
              files,
              DEFAULT_VISIBLE_FILE_LIST_COUNT,
              filesExpanded
            );
            const hiddenFileProgress = summarizeHiddenAttachmentProgress(
              files,
              DEFAULT_VISIBLE_FILE_LIST_COUNT,
              filesExpanded,
              fileProgressByKey
            );
            return (
              <div
                className={`${
                  hasEffectiveBody || images.length > 0 || voices.length > 0 || agentBlocks.length > 0 ? "mt-2" : ""
                } space-y-2 max-w-full min-w-0`}
              >
                {fileSlice.visible.map((item) => {
                  const descriptor: FileAttachmentDescriptor = {
                    key: item.key,
                    fileId: item.fileId,
                    name: item.name,
                    bytes: item.bytes,
                    mime: item.mime,
                    url: item.rawUrl || item.url,
                    rawUrl: item.rawUrl || item.url,
                    isExternalUntrusted: isFriendMessage && !isOut,
                  };
                  return (
                    <FileAttachmentCard
                      key={item.key}
                      file={descriptor}
                      isOut={isOut}
                      isCached={Boolean(cachedFileKeys?.[item.key])}
                      progress={fileProgressByKey?.[item.key]}
                      onOpenFile={onOpenFile}
                      onOpenFileMenu={onOpenFileMenu}
                    />
                  );
                })}
                {fileSlice.collapsible && (
                  <button
                    type="button"
                    aria-expanded={filesExpanded}
                    onClick={() => setFilesExpanded((v) => !v)}
                    className="spring-btn w-full flex items-center justify-between gap-2 flex-wrap max-w-full px-3 py-1.5 rounded-xl text-[11.5px] font-medium cursor-pointer text-left leading-snug"
                    style={{
                      background: isOut
                        ? "rgba(var(--surface-rgb), 0.72)"
                        : "rgba(var(--surface-elevated-rgb), 0.84)",
                      border: "1px solid var(--border-color)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    {filesExpanded ? (
                      <>
                        <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                          <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                          <span className="min-w-0 break-words">
                            收起其余 {fileSlice.totalCount - DEFAULT_VISIBLE_FILE_LIST_COUNT} 个文件
                          </span>
                        </span>
                        <span className="text-[10.5px] opacity-80 shrink-0">
                          共 {fileSlice.totalCount} 个
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                          <span className="min-w-0 break-words">
                            展开其余 {fileSlice.hiddenCount} 个文件
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1.5 flex-wrap text-[10.5px] opacity-85 min-w-0">
                          <span>
                            共 {fileSlice.totalCount} 个
                            {fileSlice.totalBytes > 0 ? ` · ${formatBytes(fileSlice.totalBytes)}` : ""}
                          </span>
                          {hiddenFileProgress.downloadingCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-medium"
                              style={{
                                background: "rgba(var(--accent-rgb), 0.16)",
                                color: "var(--accent-strong)",
                              }}
                            >
                              <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                              <span>含 {hiddenFileProgress.downloadingCount} 项下载中</span>
                            </span>
                          )}
                          {hiddenFileProgress.errorCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full text-[10px] font-medium"
                              style={{
                                background: "rgba(220, 38, 38, 0.16)",
                                color: "var(--danger)",
                              }}
                            >
                              <AlertCircle className="w-2.5 h-2.5 shrink-0" />
                              <span>含 {hiddenFileProgress.errorCount} 项失败</span>
                            </span>
                          )}
                        </span>
                      </>
                    )}
                  </button>
                )}
              </div>
            );
          })()}

          {/* Footer meta: mid-turn interrupt badge + reply action + timestamp + delivery tick */}
          <div
            className={`mt-1.5 flex items-center gap-1.5 sm:gap-2 catlink-scaled-preview flex-wrap ${
              isPureSticker
                ? `glass-chrome px-2 py-0.5 rounded-2xl ${isOut ? "justify-end" : "justify-start"}`
                : "justify-end opacity-85"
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

            {!multiSelectMode && (
              <button
                type="button"
                onClick={() => onReply(message)}
                className="opacity-65 md:opacity-0 md:group-hover:opacity-95 focus:opacity-95 flex items-center gap-0.5 cursor-pointer text-[0.92em] whitespace-nowrap shrink-0"
                title="引用回复"
              >
                <Reply className="w-3 h-3 shrink-0" />
                <span>回复</span>
              </button>
            )}

            {onForwardMessage && !multiSelectMode && (
              <button
                type="button"
                onClick={() => onForwardMessage(message)}
                className="opacity-65 md:opacity-0 md:group-hover:opacity-95 focus:opacity-95 flex items-center gap-0.5 cursor-pointer text-[0.92em] whitespace-nowrap shrink-0"
                title="转发给其他对话或文件传输助手"
              >
                <Forward className="w-3 h-3 shrink-0" />
                <span>转发</span>
              </button>
            )}

            {onStartMultiSelect && !multiSelectMode && (
              <button
                type="button"
                onClick={() => onStartMultiSelect(message)}
                className="opacity-65 md:opacity-0 md:group-hover:opacity-95 focus:opacity-95 flex items-center gap-0.5 cursor-pointer text-[0.92em] whitespace-nowrap shrink-0"
                title="多选多条消息合并或逐条转发"
              >
                <CheckSquare className="w-3 h-3 shrink-0" />
                <span>多选</span>
              </button>
            )}

            <span
              className="opacity-80 text-[0.92em] whitespace-nowrap"
              title={displayTimestampTitle}
            >
              {formatMessageBubbleTime(displayCreatedAtMs)}
            </span>

            {isOut &&
              (isTransferMessage ? (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-flex items-center gap-0.5 font-medium text-[0.92em]"
                    title={
                      stageSummary.tone === "danger"
                        ? displayStageNote || stageSummary.note || "传输同步异常"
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
                  {canShowRetryAction && onRetryMessage && (
                    <button
                      type="button"
                      data-testid="retry-failed-message-btn"
                      disabled={retryingMessage}
                      aria-busy={retryingMessage}
                      onClick={() => onRetryMessage(message)}
                      className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[0.86em] font-semibold border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                      style={{
                        background: "rgba(229, 72, 77, 0.14)",
                        borderColor: "rgba(229, 72, 77, 0.42)",
                        color: "var(--danger)",
                      }}
                      title="重新同步发送（离线时自动入待发列）"
                    >
                      {retryingMessage ? (
                        <Loader2 className="w-2.5 h-2.5 shrink-0 animate-spin" />
                      ) : (
                        <RotateCcw className="w-2.5 h-2.5 shrink-0" />
                      )}
                      <span>{retryingMessage ? "重发中" : "重试"}</span>
                    </button>
                  )}
                </span>
              ) : isFriendMessage ? (
                <span className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                  <SocialReceiptIndicator receipt={socialReceipt} />
                  {socialReceipt === "sending" &&
                    typeof message.meta?.social_pending_note === "string" &&
                    message.meta.social_pending_note.trim() && (
                      <span className="text-[0.86em] opacity-75">
                        {message.meta.social_pending_note.trim()}
                      </span>
                    )}
                  {canShowRetryAction && onRetryMessage && (
                    <button
                      type="button"
                      data-testid="retry-failed-message-btn"
                      disabled={retryingMessage}
                      aria-busy={retryingMessage}
                      onClick={() => onRetryMessage(message)}
                      className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[0.86em] font-semibold border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                      style={{
                        background: "rgba(229, 72, 77, 0.14)",
                        borderColor: "rgba(229, 72, 77, 0.42)",
                        color: "var(--danger)",
                      }}
                      title="重新发送该消息"
                    >
                      {retryingMessage ? (
                        <Loader2 className="w-2.5 h-2.5 shrink-0 animate-spin" />
                      ) : (
                        <RotateCcw className="w-2.5 h-2.5 shrink-0" />
                      )}
                      <span>{retryingMessage ? "重发中" : "重试"}</span>
                    </button>
                  )}
                  {isSocialPendingMessageId(message.msg_id) && onCancelPendingMessage && (
                    <button
                      type="button"
                      onClick={() => onCancelPendingMessage(message)}
                      className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[0.86em] font-semibold border cursor-pointer whitespace-nowrap shrink-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.72)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-secondary)",
                      }}
                      title="取消发送"
                    >
                      <span>取消</span>
                    </button>
                  )}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                  <button
                    type="button"
                    aria-expanded={expandedTrack}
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
                    <span className="tabular-nums">
                      {displayStageLabel}
                      {displayElapsedLabel ? ` ${displayElapsedLabel}` : ""}
                    </span>
                    {Boolean(
                      stageSummary.note &&
                        stageSummary.note.trim() &&
                        stageSummary.note.trim() !== "对方已回复"
                    ) && (
                      <span className="text-[0.86em] opacity-85 ml-0.5">
                        {expandedTrack ? "· 收起 ▴" : "· 备注 ▾"}
                      </span>
                    )}
                  </button>
                  {canShowRetryAction && onRetryMessage && (
                    <button
                      type="button"
                      data-testid="retry-failed-message-btn"
                      disabled={retryingMessage}
                      aria-busy={retryingMessage}
                      onClick={() => onRetryMessage(message)}
                      className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[0.86em] font-semibold border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                      style={{
                        background: "rgba(229, 72, 77, 0.14)",
                        borderColor: "rgba(229, 72, 77, 0.42)",
                        color: "var(--danger)",
                      }}
                      title="重新发送该消息（电脑或网络离线时将自动加入待发队列）"
                    >
                      {retryingMessage ? (
                        <Loader2 className="w-2.5 h-2.5 shrink-0 animate-spin" />
                      ) : (
                        <RotateCcw className="w-2.5 h-2.5 shrink-0" />
                      )}
                      <span>{retryingMessage ? "重发中" : "重试"}</span>
                    </button>
                  )}
                </span>
              ))}
          </div>
        </div>

        {/* Expandable 5-stage progress pill with per-stage hover notes (strictly disabled in transfer & friend chats) */}
        {isOut && !isTransferMessage && !isFriendMessage && expandedTrack && (
          <div className="anim-pop mt-1 glass-panel px-3 py-1.5 rounded-2xl flex flex-col gap-1.5 catlink-scaled-preview max-w-full">
            <div className="flex items-center gap-1 flex-wrap justify-end">
              {([1, 2, 3, 4, 5] as const).map((step, i) => {
                const entry = stateByStage.get(step);
                const isSyntheticMutedTerminal =
                  stageSummary.stage === 5 && stageSummary.tone === "muted";
                const failed = failedStep !== null && step === failedStep;
                const reached =
                  failedStep !== null ? step < failedStep : stageSummary.stage >= step;
                const done = step === 5 && stageSummary.tone === "success";
                const stepLatencyMs = entry
                  ? sanitizeStageLatencyMs(step, message.created_at_ms, entry.updated_at_ms, {
                      isBackfill,
                    })
                  : null;
                const stepHover = failed
                  ? `${STAGE_LABELS[step]} 失败${displayStageNote ? `\n原因：${displayStageNote}` : ""}`
                  : entry && !(failedStep !== null && step > failedStep)
                    ? `${STAGE_LABELS[step]} · ${entry.stage_name || ""}${
                        entry.note ? `\n说明：${entry.note}` : ""
                      }${stepLatencyMs !== null ? `\n耗时：${formatHumanElapsed(stepLatencyMs)}` : ""}`
                    : isSyntheticMutedTerminal
                      ? `${STAGE_LABELS[step]}（${stageSummary.label} · 历史记录无分步明细）`
                      : reached
                        ? `${STAGE_LABELS[step]} 已完成`
                        : failedStep !== null
                          ? `${STAGE_LABELS[step]} 未到达`
                          : `${STAGE_LABELS[step]} 等待中`;

                return (
                  <span key={step} className="inline-flex items-center gap-1">
                    <span
                      title={stepHover}
                      data-stage-step={step}
                      data-stage-state={failed ? "failed" : done ? "done" : reached ? "reached" : "pending"}
                      className="px-1.5 py-0.5 rounded-full font-medium cursor-default"
                      style={{
                        background: failed
                          ? "rgba(229, 72, 77, 0.22)"
                          : done
                            ? "rgba(18, 184, 134, 0.20)"
                            : isSyntheticMutedTerminal && !entry
                              ? "rgba(128, 148, 178, 0.14)"
                              : reached
                                ? "var(--accent-soft)"
                                : "transparent",
                        color: failed
                          ? "var(--danger)"
                          : done
                            ? "var(--ok)"
                            : isSyntheticMutedTerminal && !entry
                              ? "var(--text-secondary)"
                              : reached
                                ? "var(--accent-strong)"
                                : "var(--text-muted)",
                      }}
                    >
                      {STAGE_LABELS[step]}
                      {failed ? " ✕" : entry?.note && !(failedStep !== null && step > failedStep) ? " ·" : ""}
                    </span>
                    {i < 4 && <span className="opacity-45">→</span>}
                  </span>
                );
              })}
            </div>

            {(displayStageNote || (stageSummary.tone === "danger" && canShowRetryAction)) && (
              <div
                className="text-[11px] leading-relaxed text-left whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-2.5 py-1.5 rounded-xl flex flex-col gap-1.5"
                style={{
                  background: "rgba(var(--surface-rgb), 0.52)",
                  color: "var(--text-primary)",
                }}
              >
                {displayStageNote && <div>{displayStageNote}</div>}
                {stageSummary.tone === "danger" && canShowRetryAction && onRetryMessage && (
                  <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t" style={{ borderColor: "var(--border-subtle)" }}>
                    <span className="text-[10.5px] opacity-75">
                      在线立即重发，离线自动入待发列
                    </span>
                    <button
                      type="button"
                      data-testid="retry-failed-message-panel-btn"
                      disabled={retryingMessage}
                      aria-busy={retryingMessage}
                      onClick={() => onRetryMessage(message)}
                      className="spring-btn ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                      style={{
                        background: "var(--danger)",
                        borderColor: "var(--danger)",
                        color: "#ffffff",
                      }}
                    >
                      {retryingMessage ? (
                        <Loader2 className="w-3 h-3 shrink-0 animate-spin" />
                      ) : (
                        <RotateCcw className="w-3 h-3 shrink-0" />
                      )}
                      <span>{retryingMessage ? "正在重新发送..." : "重新发送"}</span>
                    </button>
                  </div>
                )}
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

      {/* Image / Sticker Right-Click & Mobile Long-Press Action Menu */}
      {imageMenu && (
        <ImageActionMenu
          menu={imageMenu}
          onClose={() => setImageMenu(null)}
          onForwardImage={
            onForwardImage
              ? () => {
                  const target = imageMenu;
                  setImageMenu(null);
                  onForwardImage({
                    url: target.url,
                    rawUrl: target.rawUrl,
                    name: target.name,
                  });
                }
              : undefined
          }
          onShareExternal={
            onShareImageExternal
              ? () => {
                  const target = imageMenu;
                  setImageMenu(null);
                  onShareImageExternal({
                    url: target.url,
                    rawUrl: target.rawUrl,
                    name: target.name,
                  });
                }
              : undefined
          }
          onSaveAsSticker={
            onSaveImageAsSticker
              ? () => {
                  const target = imageMenu;
                  setImageMenu(null);
                  onSaveImageAsSticker({
                    url: target.url,
                    rawUrl: target.rawUrl,
                    name: target.name,
                  });
                }
              : undefined
          }
          onSaveToDevice={() => {
            const target = imageMenu;
            setImageMenu(null);
            if (onSaveImageToDevice) {
              onSaveImageToDevice({
                url: target.url,
                rawUrl: target.rawUrl,
                name: target.name,
              });
            } else {
              triggerFallbackImageDownload(target.rawUrl || target.url, target.name);
            }
          }}
          onCopyImage={async () => {
            const target = imageMenu;
            setImageMenu(null);
            const ok = await copyImageSourceToClipboard(target.url, target.rawUrl);
            if (ok) {
              onImageActionToast?.("已复制图片到剪贴板", "success");
            } else {
              onImageActionToast?.("当前环境不支持直接复制图片，请点击「另存图片」", "info");
            }
          }}
        />
      )}
    </div>
  );
}

function ImageActionMenu({
  menu,
  onClose,
  onForwardImage,
  onShareExternal,
  onSaveAsSticker,
  onSaveToDevice,
  onCopyImage,
}: {
  menu: ImageContextMenuState;
  onClose: () => void;
  onForwardImage?: () => void;
  onShareExternal?: () => void;
  onSaveAsSticker?: () => void;
  onSaveToDevice: () => void;
  onCopyImage: () => Promise<void>;
}): JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (menu.mode !== "desktop") return;
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    const onScroll = () => {
      if (menu.mode === "desktop") {
        onCloseRef.current();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 60);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      unregisterBack();
    };
  }, [menu.mode]);

  if (menu.mode === "mobile") {
    const mobileSheet = (
      <div
        className="fixed inset-0 z-[72] flex items-end justify-center"
        style={{ background: "rgba(9, 13, 24, 0.50)", backdropFilter: "blur(6px)" }}
        role="dialog"
        aria-modal="true"
        aria-label="图片快捷操作"
        onClick={onClose}
      >
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          className="anim-pop w-full max-w-[440px] rounded-t-[26px] shadow-2xl overflow-hidden box-border px-3.5 pt-2.5"
          style={{
            background: "rgba(var(--surface-elevated-rgb), 0.96)",
            backdropFilter: "blur(24px) saturate(1.45)",
            WebkitBackdropFilter: "blur(24px) saturate(1.45)",
            borderTop: "1px solid var(--border-color)",
            color: "var(--text-primary)",
            paddingBottom: "calc(14px + var(--safe-bottom))",
          }}
        >
          <div className="flex justify-center pb-2.5">
            <span
              className="w-10 h-1 rounded-full"
              style={{ background: "rgba(128, 148, 178, 0.38)" }}
            />
          </div>

          <div
            className="flex items-center justify-between gap-2 pb-2.5 mb-2"
            style={{ borderBottom: "1px solid var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src={menu.url}
                alt={menu.name}
                className="w-10 h-10 rounded-xl object-cover shrink-0 bg-black/10"
              />
              <span className="text-[13px] font-semibold truncate">{menu.name || "图片"}</span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭图片菜单"
              className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-1.5">
            {onForwardImage && (
              <button
                type="button"
                onClick={onForwardImage}
                className="spring-btn w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-left text-[13.5px] font-semibold cursor-pointer"
                style={{
                  background: "rgba(18, 184, 134, 0.16)",
                  color: "var(--ok)",
                }}
              >
                <Forward className="w-4 h-4 shrink-0" />
                <span>转发到其他对话</span>
              </button>
            )}
            {onShareExternal && (
              <button
                type="button"
                onClick={onShareExternal}
                className="spring-btn w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-left text-[13.5px] font-semibold cursor-pointer"
                style={{
                  background: "rgba(14, 165, 233, 0.16)",
                  color: "var(--accent-strong)",
                }}
              >
                <Share2 className="w-4 h-4 shrink-0" />
                <span>分享到 QQ / 微信等应用</span>
              </button>
            )}
            {onSaveAsSticker && (
              <button
                type="button"
                onClick={onSaveAsSticker}
                className="spring-btn w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-left text-[13.5px] font-semibold cursor-pointer"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent-strong)",
                }}
              >
                <SmilePlus className="w-4 h-4 shrink-0" />
                <span>加入我的表情包（带标记）</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onClose();
                menu.onViewLarge();
              }}
              className="spring-btn w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-left text-[13.5px] font-medium hover:bg-black/6 dark:hover:bg-white/8 cursor-pointer"
              style={{ background: "rgba(var(--surface-muted-rgb), 0.55)" }}
            >
              <Maximize2 className="w-4 h-4 shrink-0 opacity-80" />
              <span>查看大图</span>
            </button>
            {!(
              typeof window !== "undefined" &&
              Boolean(window.CatLinkAndroid) &&
              (menu.rawUrl || menu.url || "").startsWith("data:")
            ) && (
              <button
                type="button"
                onClick={onSaveToDevice}
                className="spring-btn w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-left text-[13.5px] font-medium hover:bg-black/6 dark:hover:bg-white/8 cursor-pointer"
                style={{ background: "rgba(var(--surface-muted-rgb), 0.55)" }}
              >
                <Download className="w-4 h-4 shrink-0 opacity-80" />
                <span>另存图片</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
    return typeof document !== "undefined" ? createPortal(mobileSheet, document.body) : mobileSheet;
  }

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const estW = 216;
  const estH =
    136 +
    (onSaveAsSticker ? 40 : 0) +
    (onForwardImage ? 40 : 0) +
    (onShareExternal ? 40 : 0);
  const left = clampMenuCoord(menu.x, 12, vw - estW - 12);
  const top = clampMenuCoord(menu.y, 12, vh - estH - 12);

  const desktopMenu = (
    <div
      ref={menuRef}
      role="menu"
      aria-label="图片右键操作菜单"
      onContextMenu={(e) => e.preventDefault()}
      className="anim-pop glass-panel fixed z-[72] w-[216px] rounded-[18px] p-1.5 shadow-2xl space-y-0.5 select-none"
      style={{
        left: `${left}px`,
        top: `${top}px`,
        background: "rgba(var(--surface-elevated-rgb), 0.95)",
        color: "var(--text-primary)",
      }}
    >
      {onForwardImage && (
        <button
          type="button"
          role="menuitem"
          onClick={onForwardImage}
          className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-semibold cursor-pointer hover:brightness-95"
          style={{
            background: "rgba(18, 184, 134, 0.16)",
            color: "var(--ok)",
          }}
        >
          <Forward className="w-4 h-4 shrink-0" />
          <span className="truncate">转发到其他对话</span>
        </button>
      )}
      {onShareExternal && (
        <button
          type="button"
          role="menuitem"
          onClick={onShareExternal}
          className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
        >
          <Share2 className="w-4 h-4 shrink-0 opacity-75" />
          <span className="truncate">分享 / 打开所在位置</span>
        </button>
      )}
      {onSaveAsSticker && (
        <button
          type="button"
          role="menuitem"
          onClick={onSaveAsSticker}
          className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-semibold cursor-pointer hover:brightness-95"
          style={{
            background: "var(--accent-soft)",
            color: "var(--accent-strong)",
          }}
        >
          <SmilePlus className="w-4 h-4 shrink-0" />
          <span className="truncate">加入我的表情包（带标记）</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          menu.onViewLarge();
        }}
        className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
      >
        <Maximize2 className="w-4 h-4 shrink-0 opacity-75" />
        <span>查看大图</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => void onCopyImage()}
        className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
      >
        <Copy className="w-4 h-4 shrink-0 opacity-75" />
        <span>复制图片</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onSaveToDevice}
        className="spring-btn w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
      >
        <Download className="w-4 h-4 shrink-0 opacity-75" />
        <span>另存图片</span>
      </button>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(desktopMenu, document.body) : desktopMenu;
}

function AdaptiveImageGrid({
  images,
  hasTopGap,
  autoDownloadMedia,
  sourceOfflineHint = null,
  recoveryEpoch = 0,
  cacheEpoch = 0,
  loadCachedImageUrl,
  onOpenLightbox,
  onOpenImageMenu,
}: {
  images: UnifiedAttachment[];
  hasTopGap: boolean;
  autoDownloadMedia: boolean;
  sourceOfflineHint?: string | null;
  recoveryEpoch?: number;
  cacheEpoch?: number;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  onOpenLightbox: (items: LightboxImageItem[], initialIndex: number) => void;
  onOpenImageMenu: (menu: ImageContextMenuState) => void;
}): JSX.Element {
  const [resolvedMap, setResolvedMap] = useState<Record<string, string>>({});
  const [manualLoadedMap, setManualLoadedMap] = useState<Record<string, boolean>>({});
  const [fallbackRawMap, setFallbackRawMap] = useState<Record<string, boolean>>({});
  const [loadFailedMap, setLoadFailedMap] = useState<Record<string, boolean>>({});
  const [offlineHintMap, setOfflineHintMap] = useState<Record<string, string>>({});
  const [retryEpoch, setRetryEpoch] = useState(0);
  const [gridExpanded, setGridExpanded] = useState(false);
  const imageSlice = useMemo(
    () => sliceAttachmentBatch(images, DEFAULT_VISIBLE_IMAGE_GRID_COUNT, gridExpanded),
    [images, gridExpanded]
  );
  useEffect(() => {
    if (!imageSlice.collapsible && gridExpanded) {
      setGridExpanded(false);
    }
  }, [imageSlice.collapsible, gridExpanded]);
  const visibleImages = imageSlice.visible;
  const mountedRef = useRef<boolean>(true);
  const requestedKeysRef = useRef<Set<string>>(new Set());
  const thumbRetryCountRef = useRef<Record<string, number>>({});
  const prevOfflineHintRef = useRef<string | null>(sourceOfflineHint);
  const prevRecoveryEpochRef = useRef<number>(recoveryEpoch);
  const prevCacheEpochRef = useRef<number>(cacheEpoch);
  const offlineHintMapRef = useRef(offlineHintMap);
  offlineHintMapRef.current = offlineHintMap;
  const loadFailedMapRef = useRef(loadFailedMap);
  loadFailedMapRef.current = loadFailedMap;
  const fallbackRawMapRef = useRef(fallbackRawMap);
  fallbackRawMapRef.current = fallbackRawMap;
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);

  // Auto-retry offline/failed images once the source machine comes back online
  useEffect(() => {
    const wasOffline = Boolean(prevOfflineHintRef.current);
    prevOfflineHintRef.current = sourceOfflineHint;
    if (wasOffline && !sourceOfflineHint) {
      requestedKeysRef.current.clear();
      thumbRetryCountRef.current = {};
      setOfflineHintMap({});
      setLoadFailedMap({});
      setFallbackRawMap({});
      setRetryEpoch((e) => e + 1);
    }
  }, [sourceOfflineHint]);

  // Targeted auto-recovery when ANY single machine comes online or network reconnects
  // (covers multi-machine owner:transfer where sourceOfflineHint stayed null while 1 of 2 PCs was offline)
  useEffect(() => {
    if (recoveryEpoch === prevRecoveryEpochRef.current) return;
    prevRecoveryEpochRef.current = recoveryEpoch;
    const staleKeys = new Set<string>([
      ...Object.keys(offlineHintMapRef.current),
      ...Object.keys(loadFailedMapRef.current),
      ...Object.keys(fallbackRawMapRef.current),
    ]);
    if (staleKeys.size === 0) return;
    for (const img of images) {
      if (!staleKeys.has(img.key)) continue;
      const bubbleUrl = (img.url || img.rawUrl || "").trim();
      requestedKeysRef.current.delete(`${img.key}|${bubbleUrl}`);
      delete thumbRetryCountRef.current[img.key];
    }
    setOfflineHintMap({});
    setLoadFailedMap({});
    setFallbackRawMap({});
    setRetryEpoch((e) => e + 1);
  }, [images, recoveryEpoch]);

  // Reload visible thumbnails after explicit "Clear All Caches" revoked old ObjectURLs
  useEffect(() => {
    if (cacheEpoch === prevCacheEpochRef.current) return;
    prevCacheEpochRef.current = cacheEpoch;
    requestedKeysRef.current.clear();
    thumbRetryCountRef.current = {};
    setResolvedMap({});
    setOfflineHintMap({});
    setLoadFailedMap({});
    setFallbackRawMap({});
    setRetryEpoch((e) => e + 1);
  }, [cacheEpoch]);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearLongPress();
    };
  }, [clearLongPress]);

  useEffect(() => {
    for (const img of visibleImages) {
      const bubbleUrl = (img.url || img.rawUrl || "").trim();
      if (!bubbleUrl) continue;
      if (!autoDownloadMedia && !manualLoadedMap[img.key]) continue;
      const reqSig = `${img.key}|${bubbleUrl}`;
      if (requestedKeysRef.current.has(reqSig)) continue;
      requestedKeysRef.current.add(reqSig);
      void loadCachedImageUrl(bubbleUrl)
        .then((resolved) => {
          if (!mountedRef.current) return;
          if (resolved && resolved.startsWith("__CATLINK_SOURCE_OFFLINE__:")) {
            const hint = resolved.slice("__CATLINK_SOURCE_OFFLINE__:".length).trim() || "来源电脑离线，上线后可查看";
            setOfflineHintMap((prev) => (prev[img.key] === hint ? prev : { ...prev, [img.key]: hint }));
            return;
          }
          if (resolved) {
            setResolvedMap((prev) =>
              prev[img.key] === resolved ? prev : { ...prev, [img.key]: resolved }
            );
            setOfflineHintMap((prev) => {
              if (!prev[img.key]) return prev;
              const copy = { ...prev };
              delete copy[img.key];
              return copy;
            });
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
  }, [autoDownloadMedia, loadCachedImageUrl, manualLoadedMap, retryEpoch, visibleImages]);

  const handleRequestLoad = (img: UnifiedAttachment) => {
    setManualLoadedMap((prev) => (prev[img.key] ? prev : { ...prev, [img.key]: true }));
  };

  const handleRetryFailedImg = (item: UnifiedAttachment) => {
    const bubbleUrl = (item.url || item.rawUrl || "").trim();
    if (!bubbleUrl) return;
    thumbRetryCountRef.current[item.key] = 0;
    requestedKeysRef.current.delete(`${item.key}|${bubbleUrl}`);
    setLoadFailedMap((prev) => {
      const copy = { ...prev };
      delete copy[item.key];
      return copy;
    });
    setOfflineHintMap((prev) => {
      if (!prev[item.key]) return prev;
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
    void loadCachedImageUrl(bubbleUrl)
      .then((resolved) => {
        if (!mountedRef.current) return;
        if (resolved && resolved.startsWith("__CATLINK_SOURCE_OFFLINE__:")) {
          const hint = resolved.slice("__CATLINK_SOURCE_OFFLINE__:".length).trim() || "来源电脑离线，上线后可查看";
          setOfflineHintMap((prev) => ({ ...prev, [item.key]: hint }));
          return;
        }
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
    const rawFallback = (item.url || item.rawUrl || "").trim();
    if (!rawFallback) return null;
    if (fallbackRawMap[item.key]) return rawFallback;
    return resolvedMap[item.key] || null;
  };

  const handleImgError = (item: UnifiedAttachment) => {
    const bubbleUrl = (item.url || item.rawUrl || "").trim();
    if (!bubbleUrl) {
      setLoadFailedMap((prev) => ({ ...prev, [item.key]: true }));
      return;
    }

    const prevCachedUrl = resolvedMap[item.key];
    // If a cached thumbnail blob: URL failed (e.g. LRU-evicted), try re-fetching a fresh thumbnail once
    // before falling back to direct URL so thumbnail memory optimization stays intact.
    if (!fallbackRawMap[item.key] && (thumbRetryCountRef.current[item.key] || 0) === 0) {
      thumbRetryCountRef.current[item.key] = 1;
      requestedKeysRef.current.delete(`${item.key}|${bubbleUrl}`);
      setResolvedMap((prev) => {
        if (!(item.key in prev)) return prev;
        const copy = { ...prev };
        delete copy[item.key];
        return copy;
      });
      void loadCachedImageUrl(bubbleUrl)
        .then((refreshed) => {
          if (!mountedRef.current) return;
          if (refreshed && refreshed.startsWith("__CATLINK_SOURCE_OFFLINE__:")) {
            const hint =
              refreshed.slice("__CATLINK_SOURCE_OFFLINE__:".length).trim() ||
              "来源电脑离线，上线后可查看";
            setOfflineHintMap((prev) => ({ ...prev, [item.key]: hint }));
            return;
          }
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
      const cachedThumbUrl = resolvedMap[img.key] || img.url || originalRawUrl;
      return {
        url: cachedThumbUrl,
        rawUrl: originalRawUrl,
        name: img.name,
      };
    });
    onOpenLightbox(items, nextIdx);
  };

  const openMenuForImage = (
    item: UnifiedAttachment,
    idx: number,
    src: string,
    mode: "desktop" | "mobile",
    x: number,
    y: number
  ) => {
    const rawUrl = (item.rawUrl || item.url || "").trim();
    onOpenImageMenu({
      mode,
      x,
      y,
      url: src,
      rawUrl: rawUrl || undefined,
      name: item.name,
      onViewLarge: () => handleOpen(idx),
    });
  };

  const handleImageTouchStart = (
    e: React.TouchEvent<HTMLButtonElement>,
    item: UnifiedAttachment,
    idx: number,
    src: string
  ) => {
    const touch = e.touches[0];
    if (!touch) return;
    longPressTriggeredRef.current = false;
    clearLongPress();
    longPressStartRef.current = { x: touch.clientX, y: touch.clientY };
    const startX = touch.clientX;
    const startY = touch.clientY;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true;
      longPressTimerRef.current = null;
      openMenuForImage(item, idx, src, "mobile", startX, startY);
    }, 420);
  };

  const handleImageTouchMove = (e: React.TouchEvent<HTMLButtonElement>) => {
    const start = longPressStartRef.current;
    const touch = e.touches[0];
    if (!start || !touch) return;
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
      clearLongPress();
    }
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

    const singleOfflineReason =
      offlineHintMap[item.key] || (loadFailedMap[item.key] && sourceOfflineHint ? sourceOfflineHint : "");
    if (singleOfflineReason) {
      return (
        <div className={hasTopGap ? "mt-2" : ""}>
          <button
            type="button"
            onClick={() => handleRetryFailedImg(item)}
            className="spring-btn flex items-center gap-2.5 px-3.5 py-3 rounded-2xl cursor-pointer max-w-[260px] w-full min-w-0 text-left"
            style={{
              background: "rgba(var(--surface-rgb), 0.44)",
              border: "1px dashed rgba(229, 153, 24, 0.46)",
              color: "var(--text-secondary)",
            }}
            title={`${singleOfflineReason}，点击重新尝试`}
          >
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: "rgba(229, 153, 24, 0.16)", color: "var(--warn)" }}
            >
              <ImageIcon className="w-4 h-4" />
            </span>
            <div className="min-w-0 flex-1 catlink-scaled-preview">
              <div className="font-medium truncate" style={{ color: "var(--warn)" }}>
                {singleOfflineReason}
              </div>
              <div className="text-[0.86em] opacity-70 truncate">
                {item.name} · 点击重试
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
          onClick={() => {
            if (longPressTriggeredRef.current) {
              longPressTriggeredRef.current = false;
              return;
            }
            handleOpen(0);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (
              longPressTriggeredRef.current ||
              (typeof window !== "undefined" && Boolean(window.CatLinkAndroid))
            ) {
              return;
            }
            openMenuForImage(item, 0, src, "desktop", e.clientX, e.clientY);
          }}
          onTouchStart={(e) => handleImageTouchStart(e, item, 0, src)}
          onTouchMove={handleImageTouchMove}
          onTouchEnd={clearLongPress}
          onTouchCancel={clearLongPress}
          className="block rounded-2xl overflow-hidden max-w-full cursor-pointer shadow-sm bg-black/5 select-none"
          title={`查看大图：${item.name}（右键或长按可加入表情包）`}
        >
          <img
            src={src}
            alt={item.name}
            loading="lazy"
            draggable={false}
            style={{ WebkitTouchCallout: "none" }}
            onError={() => handleImgError(item)}
            className="max-h-[300px] max-w-[260px] sm:max-w-[320px] w-auto h-auto object-contain rounded-2xl select-none"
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
    <div className={`${hasTopGap ? "mt-2" : ""} space-y-1.5 max-w-full min-w-0`}>
      <div className={`grid ${colClass} gap-1.5 ${widthClass} max-w-full`}>
        {visibleImages.map((item, idx) => {
          const isOverflowTile =
            !gridExpanded && imageSlice.hiddenCount > 0 && idx === visibleImages.length - 1;
          const overflowTitle = `展开其余 ${imageSlice.hiddenCount} 张图片（共 ${images.length} 张）`;
          const overflowOverlay = isOverflowTile ? (
            <span className="absolute inset-0 z-10 flex items-center justify-center bg-black/55 backdrop-blur-[2px] text-white font-semibold text-[16px] tracking-tight">
              +{imageSlice.hiddenCount}
            </span>
          ) : null;
          const rawUrl = (item.rawUrl || item.url || "").trim();
        if (!rawUrl) {
          if (isOverflowTile) {
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setGridExpanded(true)}
                title={overflowTitle}
                className="spring-btn relative aspect-square rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px dashed var(--border-color)",
                  color: "var(--text-secondary)",
                }}
              >
                <ImageIcon className="w-4 h-4 shrink-0 opacity-65" />
                <span className="text-[10px] leading-tight opacity-75">图片离线</span>
                {overflowOverlay}
              </button>
            );
          }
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
              onClick={() => (isOverflowTile ? setGridExpanded(true) : handleRequestLoad(item))}
              title={isOverflowTile ? overflowTitle : `点击加载图片 (${idx + 1}/${images.length})：${item.name}`}
              className="spring-btn relative aspect-square rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px dashed var(--border-color)",
                color: "var(--text-secondary)",
              }}
            >
              <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
              <span className="text-[10px] leading-tight font-medium">点击加载图片</span>
              {overflowOverlay}
            </button>
          );
        }

        const gridOfflineReason =
          offlineHintMap[item.key] || (loadFailedMap[item.key] && sourceOfflineHint ? sourceOfflineHint : "");
        if (gridOfflineReason) {
          const compactOfflineLabel = (() => {
            if (gridOfflineReason.includes("电脑均离线")) return "电脑均离线";
            if (gridOfflineReason.includes("没有在线电脑")) return "无在线电脑";
            if (gridOfflineReason.includes("未连接网络")) return "网络离线";
            if (gridOfflineReason.includes("开发机") || /development/i.test(gridOfflineReason)) return "开发机离线";
            if (gridOfflineReason.includes("训练机") || /training/i.test(gridOfflineReason)) return "训练机离线";
            return "来源机离线";
          })();
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => (isOverflowTile ? setGridExpanded(true) : handleRetryFailedImg(item))}
              title={isOverflowTile ? overflowTitle : `${gridOfflineReason}（${item.name}），点击重试`}
              className="spring-btn relative aspect-square w-full min-w-0 rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center box-border"
              style={{
                background: "rgba(var(--surface-rgb), 0.56)",
                border: "1px dashed rgba(229, 153, 24, 0.58)",
                color: "var(--text-primary)",
              }}
            >
              <span
                className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                style={{ background: "rgba(229, 153, 24, 0.18)", color: "var(--warn)" }}
              >
                <ImageIcon className="w-3.5 h-3.5" />
              </span>
              <span
                className="text-[10.5px] font-semibold leading-tight max-w-full line-clamp-2 break-words px-0.5"
                style={{ color: "var(--text-primary)" }}
              >
                {compactOfflineLabel}
              </span>
              <span
                className="text-[9px] opacity-75 leading-tight max-w-full truncate px-0.5"
                style={{ color: "var(--text-secondary)" }}
              >
                {item.name}
              </span>
              {overflowOverlay}
            </button>
          );
        }

        if (loadFailedMap[item.key]) {
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => (isOverflowTile ? setGridExpanded(true) : handleRetryFailedImg(item))}
              title={isOverflowTile ? overflowTitle : `图片加载失败，点击重试：${item.name}`}
              className="spring-btn relative aspect-square w-full min-w-0 rounded-xl overflow-hidden cursor-pointer flex flex-col items-center justify-center gap-1 p-1.5 text-center box-border"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                border: "1px dashed var(--border-color)",
                color: "var(--text-secondary)",
              }}
            >
              <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--danger)" }} />
              <span className="text-[10px] leading-tight">点此重试</span>
              <span className="text-[9px] opacity-65 max-w-full truncate px-0.5">{item.name}</span>
              {overflowOverlay}
            </button>
          );
        }

        const src = resolveImgSrc(item);
        if (!src) {
          if (isOverflowTile) {
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setGridExpanded(true)}
                title={overflowTitle}
                className="spring-btn relative aspect-square rounded-xl overflow-hidden cursor-pointer flex items-center justify-center"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <Loader2 className="w-4 h-4 animate-spin opacity-65" />
                {overflowOverlay}
              </button>
            );
          }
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
            onClick={() => {
              if (longPressTriggeredRef.current) {
                longPressTriggeredRef.current = false;
                return;
              }
              if (isOverflowTile) {
                setGridExpanded(true);
                return;
              }
              handleOpen(idx);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (
                isOverflowTile ||
                longPressTriggeredRef.current ||
                (typeof window !== "undefined" && Boolean(window.CatLinkAndroid))
              ) {
                return;
              }
              openMenuForImage(item, idx, src, "desktop", e.clientX, e.clientY);
            }}
            onTouchStart={(e) => {
              if (isOverflowTile) return;
              handleImageTouchStart(e, item, idx, src);
            }}
            onTouchMove={handleImageTouchMove}
            onTouchEnd={clearLongPress}
            onTouchCancel={clearLongPress}
            title={
              isOverflowTile
                ? overflowTitle
                : `查看大图 (${idx + 1}/${images.length})：${item.name}（右键或长按可加入表情包）`
            }
            className="relative aspect-square rounded-xl overflow-hidden cursor-pointer bg-black/10 group/img select-none"
          >
            <img
              src={src}
              alt={item.name}
              loading="lazy"
              draggable={false}
              style={{ WebkitTouchCallout: "none" }}
              onError={() => handleImgError(item)}
              className="w-full h-full object-cover transition-transform duration-200 group-hover/img:scale-[1.04] select-none"
            />
            {overflowOverlay}
          </button>
        );
      })}
      </div>
      {imageSlice.collapsible && (
        <button
          type="button"
          aria-expanded={gridExpanded}
          onClick={() => setGridExpanded((v) => !v)}
          className="spring-btn inline-flex items-center gap-1 max-w-full px-2.5 py-1 rounded-xl text-[11px] font-medium cursor-pointer text-left leading-snug break-words"
          style={{
            background: "rgba(var(--surface-rgb), 0.56)",
            border: "1px solid var(--border-subtle)",
            color: "var(--accent-strong)",
          }}
        >
          {gridExpanded ? (
            <>
              <ChevronUp className="w-3 h-3 shrink-0" />
              <span className="min-w-0 break-words">
                收起其余 {imageSlice.totalCount - DEFAULT_VISIBLE_IMAGE_GRID_COUNT} 张图片
              </span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3 shrink-0" />
              <span className="min-w-0 break-words">
                展开全部 {imageSlice.totalCount} 张图片
                {imageSlice.totalBytes > 0 ? ` · ${formatBytes(imageSlice.totalBytes)}` : ""}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

function VoiceMessageBar({
  msgId,
  senderTitle,
  file,
  url,
  durationMs,
  transcript,
  voiceToTextEnabled,
  autoDownloadMedia,
  isOut,
  isCached,
  progress: fileProgress,
  onOpenFile,
  onOpenFileMenu,
}: {
  msgId: string;
  senderTitle: string;
  file: FileAttachmentDescriptor;
  url: string;
  durationMs?: number;
  transcript?: string;
  voiceToTextEnabled: boolean;
  autoDownloadMedia: boolean;
  isOut: boolean;
  isCached?: boolean;
  progress?: { phase: string; percent: number; message?: string };
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
  onOpenFileMenu?: (file: FileAttachmentDescriptor) => void;
}): JSX.Element {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveformRef = useRef<HTMLDivElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [currentSec, setCurrentSec] = useState(0);
  const [draggingProgress, setDraggingProgress] = useState<number | null>(null);
  const [measuredMs, setMeasuredMs] = useState<number | undefined>(durationMs);
  const [playError, setPlayError] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState<boolean>(
    () => Boolean(voiceToTextEnabled && transcript && transcript.trim().length > 0)
  );
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const draggingPointerIdRef = useRef<number | null>(null);
  const draggingProgressRef = useRef<number | null>(null);
  const pendingSeekRatioRef = useRef<number | null>(null);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => () => clearLongPress(), []);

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

  const getEffectiveDurationSec = (el?: HTMLAudioElement | null): number => {
    const target = el ?? audioRef.current;
    if (target && Number.isFinite(target.duration) && target.duration > 0) {
      return target.duration;
    }
    if (measuredMs && measuredMs > 0) {
      return measuredMs / 1000;
    }
    if (target && target.seekable && target.seekable.length > 0) {
      try {
        const end = target.seekable.end(target.seekable.length - 1);
        if (Number.isFinite(end) && end > 0) return end;
      } catch {
        // ignore seekable range read errors
      }
    }
    return 0;
  };

  const applyPendingSeekIfReady = (el: HTMLAudioElement) => {
    const pendingRatio = pendingSeekRatioRef.current;
    if (pendingRatio === null) return;
    const dur = getEffectiveDurationSec(el);
    if (dur <= 0 || el.readyState < 1) return;
    pendingSeekRatioRef.current = null;
    const targetSec = Math.min(Math.max(0, pendingRatio * dur), Math.max(0, dur - 0.05));
    try {
      el.currentTime = targetSec;
      setCurrentSec(targetSec);
      setProgress(Math.min(1, Math.max(0, targetSec / dur)));
    } catch {
      // ignore seek errors on unbuffered streams
    }
  };

  const applySeekRatio = (ratioRaw: number) => {
    const ratio = Math.min(1, Math.max(0, ratioRaw));
    const audio = audioRef.current;
    const durSec = getEffectiveDurationSec(audio);
    setProgress(ratio);
    if (durSec > 0) {
      const targetSec = ratio * durSec;
      setCurrentSec(targetSec);
      if (audio) {
        if (audio.readyState >= 1) {
          pendingSeekRatioRef.current = null;
          try {
            const maxSeek = Math.max(0, durSec - 0.05);
            audio.currentTime = Math.min(Math.max(0, targetSec), maxSeek);
          } catch {
            pendingSeekRatioRef.current = ratio;
          }
          return;
        }
      }
    }
    pendingSeekRatioRef.current = ratio;
    if (audio && audio.readyState === 0) {
      try {
        audio.preload = "auto";
        audio.load();
      } catch {
        // ignore preload errors before playback starts
      }
    }
  };

  const computeWaveformRatioFromClientX = (clientX: number): number => {
    const el = waveformRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const handleWaveformPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    clearLongPress();
    longPressTriggeredRef.current = false;
    draggingPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer events without active capture
    }
    const ratio = computeWaveformRatioFromClientX(e.clientX);
    draggingProgressRef.current = ratio;
    setDraggingProgress(ratio);
  };

  const handleWaveformPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingPointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    const ratio = computeWaveformRatioFromClientX(e.clientX);
    draggingProgressRef.current = ratio;
    setDraggingProgress(ratio);
  };

  const finishWaveformScrub = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (draggingPointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    draggingPointerIdRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore release errors
    }
    const finalRatio =
      draggingProgressRef.current ?? computeWaveformRatioFromClientX(e.clientX);
    draggingProgressRef.current = null;
    setDraggingProgress(null);
    if (commit) {
      applySeekRatio(finalRatio);
    }
  };

  const handleWaveformKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const durSec = getEffectiveDurationSec();
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      void togglePlay();
      return;
    }
    if (durSec <= 0) return;
    const stepRatio = Math.min(0.25, 5 / durSec);
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      applySeekRatio(progress - stepRatio);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      applySeekRatio(progress + stepRatio);
    } else if (e.key === "Home") {
      e.preventDefault();
      applySeekRatio(0);
    } else if (e.key === "End") {
      e.preventDefault();
      applySeekRatio(1);
    }
  };

  const isDownloading = fileProgress?.phase === "downloading";
  const isDownloadError = fileProgress?.phase === "error";
  const isReady = Boolean(isCached || fileProgress?.phase === "ready" || fileProgress?.phase === "saved");
  const effectivePreload = resolveInlineAudioPreloadMode({
    autoDownloadMedia,
    isCached: isReady,
    bytes: file.bytes,
  });

  useEffect(() => {
    setPlayError(null);
    const audio = audioRef.current;
    if (!audio || playing) return;
    if (isReady && (audio.error !== null || !measuredMs || audio.readyState === 0)) {
      try {
        audio.preload = "metadata";
        audio.load();
      } catch {
        // ignore metadata reload errors
      }
    }
  }, [isReady, url]);

  const togglePlay = async () => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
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
    const startPlayback = async (forceReload: boolean) => {
      if (activePlayingAudio && activePlayingAudio !== audio) {
        try {
          activePlayingAudio.pause();
        } catch {
          // ignore pause errors on previous audio element
        }
      }
      if (forceReload) {
        audio.preload = "auto";
        audio.load();
      }
      activePlayingAudio = audio;
      await audio.play();
      setPlaying(true);
    };
    const needsReloadFirst = shouldReloadInlineAudioBeforePlay({
      hasError: Boolean(audio.error),
      readyState: audio.readyState,
      networkState: audio.networkState,
    });
    try {
      await startPlayback(needsReloadFirst);
    } catch (firstErr) {
      const errName = firstErr instanceof Error ? firstErr.name : "";
      if (errName === "AbortError") {
        if (activePlayingAudio === audio) {
          activePlayingAudio = null;
        }
        setPlaying(false);
        return;
      }
      if (!needsReloadFirst) {
        try {
          await startPlayback(true);
          return;
        } catch {
          // fall through to user-visible error message
        }
      }
      if (activePlayingAudio === audio) {
        activePlayingAudio = null;
      }
      setPlaying(false);
      setPlayError(
        isReady
          ? "音频暂无法内联播放，可重试或点文件名使用内置播放器打开"
          : "音频暂无法播放，请重试或点文件名下载打开"
      );
    }
  };
  const clampedPct = isDownloading
    ? Math.min(100, Math.max(2, Math.round(fileProgress?.percent ?? 0)))
    : 0;
  const showFileCaption = !isGeneratedVoiceRecordingName(file.name);
  const showMetaStrip = showFileCaption || isDownloading || isDownloadError || isReady;

  const isScrubbing = draggingProgress !== null;
  const effectiveProgress = draggingProgress ?? progress;
  const totalSecForLabel = getEffectiveDurationSec();
  const displayCurSec = isScrubbing
    ? effectiveProgress * totalSecForLabel
    : currentSec;
  const showCurrentTimeLabel =
    totalSecForLabel > 0 && (isScrubbing || playing || effectiveProgress > 0.005);
  const timeReadoutLabel = showCurrentTimeLabel
    ? `${formatVoiceElapsedSec(displayCurSec)}/${formatVoiceDuration(Math.round(totalSecForLabel * 1000))}`
    : formatVoiceDuration(measuredMs);

  const secCount = Math.max(1, Math.round((measuredMs || 3000) / 1000));
  const minActiveWidthPx = showCurrentTimeLabel ? 248 : showFileCaption ? 240 : 204;
  const baseWidthPx = showFileCaption ? 268 : 186 + secCount * 3;
  const barWidthPx = Math.min(296, Math.max(minActiveWidthPx, baseWidthPx));

  return (
    <div className="space-y-1.5 max-w-full min-w-0">
      <audio
        ref={audioRef}
        src={url}
        preload={effectivePreload}
        onLoadedMetadata={(e) => {
          setPlayError(null);
          const el = e.currentTarget;
          const dur = el.duration;
          if (Number.isFinite(dur) && dur > 0) {
            setMeasuredMs(Math.round(dur * 1000));
          }
          applyPendingSeekIfReady(el);
        }}
        onCanPlay={(e) => {
          applyPendingSeekIfReady(e.currentTarget);
        }}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          if (
            draggingProgressRef.current !== null ||
            el.seeking ||
            pendingSeekRatioRef.current !== null
          ) {
            return;
          }
          const durationSec = getEffectiveDurationSec(el);
          setCurrentSec(Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : 0);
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
          setCurrentSec(0);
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
        className="relative rounded-2xl overflow-hidden max-w-full min-w-0"
        style={{
          width: `min(100%, ${barWidthPx}px)`,
          background: isOut ? "rgba(var(--surface-rgb), 0.34)" : "rgba(var(--surface-muted-rgb), 0.62)",
          border: "1px solid var(--border-subtle)",
        }}
        onContextMenu={(e) => {
          if (!onOpenFileMenu) return;
          e.preventDefault();
          e.stopPropagation();
          onOpenFileMenu(file);
        }}
        onTouchStart={() => {
          if (!onOpenFileMenu) return;
          longPressTriggeredRef.current = false;
          clearLongPress();
          longPressTimerRef.current = window.setTimeout(() => {
            longPressTriggeredRef.current = true;
            onOpenFileMenu(file);
          }, 460);
        }}
        onTouchMove={clearLongPress}
        onTouchEnd={clearLongPress}
        onTouchCancel={clearLongPress}
      >
        <div className="flex items-stretch min-w-0 max-w-full">
          <div className="flex-1 min-w-0 px-2.5 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => void togglePlay()}
                aria-label={playing ? `暂停语音：${file.name}` : `播放语音：${file.name}`}
                className="spring-btn w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer shadow-sm"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
              </button>

              {/* Interactive scrubbable waveform slider (click or drag horizontally to seek) */}
              <div
                ref={waveformRef}
                role="slider"
                tabIndex={0}
                aria-label={`拖动调整音频进度：${file.name}`}
                aria-valuemin={0}
                aria-valuemax={Math.max(1, Math.round(totalSecForLabel))}
                aria-valuenow={Math.round(displayCurSec)}
                aria-valuetext={timeReadoutLabel}
                title="点击或左右滑动调整播放进度"
                onPointerDown={handleWaveformPointerDown}
                onPointerMove={handleWaveformPointerMove}
                onPointerUp={(e) => finishWaveformScrub(e, true)}
                onPointerCancel={(e) => finishWaveformScrub(e, false)}
                onLostPointerCapture={() => {
                  draggingPointerIdRef.current = null;
                  draggingProgressRef.current = null;
                  setDraggingProgress(null);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onTouchStart={(e) => {
                  e.stopPropagation();
                  clearLongPress();
                }}
                onTouchMove={(e) => {
                  e.stopPropagation();
                  clearLongPress();
                }}
                onKeyDown={handleWaveformKeyDown}
                className="relative flex-1 min-w-0 overflow-hidden flex items-center justify-between gap-[2px] h-7 cursor-pointer select-none px-1 py-1 touch-none rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400"
              >
                {WAVE_BAR_HEIGHTS.map((h, i) => {
                  const barCenterRatio = (i + 0.5) / WAVE_BAR_HEIGHTS.length;
                  const active =
                    effectiveProgress > 0 && barCenterRatio <= effectiveProgress;
                  return (
                    <span
                      key={i}
                      className="flex-1 min-w-[2px] max-w-[3px] rounded-full pointer-events-none transition-colors duration-100"
                      style={{
                        height: `${Math.max(24, h)}%`,
                        background: active
                          ? "var(--accent-strong)"
                          : playing || isScrubbing
                            ? "var(--accent)"
                            : "currentColor",
                        opacity: active ? 1 : playing || isScrubbing ? 0.34 : 0.38,
                      }}
                    />
                  );
                })}
                {(playing || isScrubbing || effectiveProgress > 0.005) && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full shadow-sm transition-transform duration-100"
                    style={{
                      left: `${Math.min(96, Math.max(4, effectiveProgress * 100))}%`,
                      width: isScrubbing ? "10px" : "6px",
                      height: isScrubbing ? "10px" : "18px",
                      background: "var(--accent-strong)",
                      boxShadow: isScrubbing
                        ? "0 0 0 3px rgba(56, 189, 248, 0.28)"
                        : "0 0 0 1.5px rgba(255,255,255,0.65)",
                    }}
                  />
                )}
              </div>

              <span className="text-[11px] font-mono font-medium shrink-0 opacity-85 tabular-nums whitespace-nowrap">
                {timeReadoutLabel}
              </span>
            </div>

            {showMetaStrip && (
              <div className="mt-1.5 pt-1 flex items-center justify-between gap-2 min-w-0 text-[10.5px] leading-tight border-t border-black/5 dark:border-white/10">
                {showFileCaption ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onOpenFile) {
                        onOpenFile(file);
                      } else if (onOpenFileMenu) {
                        onOpenFileMenu(file);
                      }
                    }}
                    title={`点击预览或转发：${file.name}`}
                    className="min-w-0 flex-1 text-left truncate opacity-85 hover:opacity-100 cursor-pointer bg-transparent border-0 p-0 font-medium"
                  >
                    {file.name}
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 truncate opacity-70">语音消息</span>
                )}
                <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                  {file.bytes > 0 && showFileCaption && (
                    <span className="opacity-70">{formatBytes(file.bytes)}</span>
                  )}
                  {isDownloading ? (
                    <span
                      className="inline-flex items-center gap-0.5 font-semibold"
                      style={{ color: "var(--accent-strong)" }}
                    >
                      <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                      <span>{clampedPct}%</span>
                    </span>
                  ) : isDownloadError ? (
                    <span
                      className="inline-flex items-center gap-0.5"
                      style={{ color: "var(--danger)" }}
                      title={fileProgress?.message || "下载失败"}
                    >
                      <AlertCircle className="w-2.5 h-2.5 shrink-0" />
                      <span>失败</span>
                    </span>
                  ) : isReady ? (
                    <span className="inline-flex items-center gap-0.5 font-semibold" style={{ color: "var(--ok)" }}>
                      <Check className="w-2.5 h-2.5 shrink-0" />
                      <span>已下载</span>
                    </span>
                  ) : null}
                </div>
              </div>
            )}
          </div>

          {/* Independent "..." more actions button matching FileAttachmentCard */}
          {onOpenFileMenu && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenFileMenu(file);
              }}
              aria-label={`更多语音操作：${file.name}`}
              title="更多操作（转发到外部 / 保存 / 用其他应用打开 / 单条转发）"
              className="spring-btn w-8 shrink-0 flex items-center justify-center cursor-pointer hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              style={{
                borderLeft: "1px solid var(--border-subtle)",
                color: "currentColor",
                opacity: 0.78,
              }}
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          )}
        </div>

        {isDownloading && (
          <div className="h-[3px] w-full bg-black/10 overflow-hidden">
            <div
              className="h-full transition-all duration-200"
              style={{
                width: `${clampedPct}%`,
                background: "linear-gradient(90deg, var(--accent) 0%, #38bdf8 100%)",
              }}
            />
          </div>
        )}
      </div>

      {((isDownloadError && fileProgress?.message) || playError) && (
        <div
          className="catlink-scaled-preview px-1 flex items-center gap-2 flex-wrap min-w-0 break-words"
          style={{
            color: "var(--danger)",
            maxWidth: `min(100%, ${barWidthPx}px)`,
          }}
        >
          <span className="min-w-0 break-words">
            {isDownloadError && fileProgress?.message ? fileProgress.message : playError}
          </span>
          {onOpenFile && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setPlayError(null);
                onOpenFile(file);
              }}
              className="underline font-medium cursor-pointer bg-transparent border-0 p-0 shrink-0"
              style={{ color: "var(--accent-strong)" }}
            >
              {isDownloadError && fileProgress?.message ? "点此重试" : "内置播放器打开"}
            </button>
          )}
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
              data-msg-quote-root="1"
              data-msg-id={msgId}
              data-msg-sender={senderTitle}
              data-msg-is-owner={isOut ? "1" : "0"}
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

function renderFileTypeEmblem(cls: FileAttachmentClassification): JSX.Element {
  switch (cls.kind) {
    case "html":
      return <span className="font-mono font-extrabold text-[13.5px] tracking-tight">&lt;/&gt;</span>;
    case "svg":
      return <span className="font-mono font-extrabold text-[12px] tracking-tight">SVG</span>;
    case "markdown":
      return <span className="font-mono font-extrabold text-[13px] tracking-tight">MD</span>;
    case "pdf":
      return <span className="font-mono font-extrabold text-[12px] tracking-tight">PDF</span>;
    case "word":
      return <span className="font-sans font-extrabold text-[18px] leading-none">W</span>;
    case "excel":
      return (
        <span className="font-sans font-extrabold text-[14px] leading-none">
          {cls.shortBadge === "CSV" ? "CSV" : "X"}
        </span>
      );
    case "ppt":
      return <span className="font-sans font-extrabold text-[18px] leading-none">P</span>;
    case "code":
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <FileCode2 className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight max-w-[38px] truncate">
            {cls.shortBadge}
          </span>
        </div>
      );
    case "archive":
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <Archive className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight">{cls.shortBadge}</span>
        </div>
      );
    case "model3d":
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <Box className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight">3D</span>
        </div>
      );
    case "audio":
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <Volume2 className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight max-w-[38px] truncate">
            {cls.shortBadge}
          </span>
        </div>
      );
    case "video":
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <Film className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight max-w-[38px] truncate">
            {cls.shortBadge}
          </span>
        </div>
      );
    default:
      return (
        <div className="flex flex-col items-center justify-center leading-none gap-0.5">
          <FileText className="w-4 h-4" />
          <span className="font-mono font-bold text-[8.5px] tracking-tight max-w-[38px] truncate">
            {cls.shortBadge}
          </span>
        </div>
      );
  }
}

function getFileIconBackground(cls: FileAttachmentClassification): string {
  switch (cls.kind) {
    case "html":
      return "linear-gradient(135deg, #0284c7 0%, #0ea5e9 100%)";
    case "svg":
      return "linear-gradient(135deg, #0d9488 0%, #14b8a6 100%)";
    case "markdown":
      return "linear-gradient(135deg, #6d28d9 0%, #8b5cf6 100%)";
    case "pdf":
      return "linear-gradient(135deg, #dc2626 0%, #ef4444 100%)";
    case "word":
      return "linear-gradient(135deg, #1d4ed8 0%, #3b82f6 100%)";
    case "excel":
      return "linear-gradient(135deg, #047857 0%, #10b981 100%)";
    case "ppt":
      return "linear-gradient(135deg, #c2410c 0%, #f97316 100%)";
    case "code":
      return "linear-gradient(135deg, #4338ca 0%, #6366f1 100%)";
    case "archive":
      return "linear-gradient(135deg, #b45309 0%, #f59e0b 100%)";
    case "model3d":
      return "linear-gradient(135deg, #0e7490 0%, #06b6d4 100%)";
    case "audio":
      return "linear-gradient(135deg, #0284c7 0%, #38bdf8 100%)";
    case "video":
      return "linear-gradient(135deg, #4f46e5 0%, #8b5cf6 100%)";
    default:
      return "linear-gradient(135deg, #475569 0%, #64748b 100%)";
  }
}

function FileAttachmentCard({
  file,
  isOut,
  isCached,
  progress,
  onOpenFile,
  onOpenFileMenu,
}: {
  file: FileAttachmentDescriptor;
  isOut: boolean;
  isCached: boolean;
  progress?: { phase: string; percent: number; message?: string };
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
  onOpenFileMenu?: (file: FileAttachmentDescriptor) => void;
}): JSX.Element {
  const cls = useMemo(() => classifyFileAttachment(file.name, file.mime), [file.name, file.mime]);
  const isDownloading = progress?.phase === "downloading";
  const isError = progress?.phase === "error";
  const isReady = isCached || progress?.phase === "ready" || progress?.phase === "saved";
  const clampedPct = isDownloading
    ? Math.min(100, Math.max(2, Math.round(progress?.percent ?? 0)))
    : 0;

  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => () => clearLongPress(), []);

  const handlePrimaryClick = () => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    if (onOpenFile) {
      onOpenFile(file);
      return;
    }
    if (file.url) {
      window.open(file.url, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div
      className="relative rounded-2xl overflow-hidden w-full max-w-full min-w-0 sm:min-w-[242px] sm:max-w-[308px] transition-shadow"
      style={{
        background: isOut
          ? "rgba(var(--surface-rgb), 0.80)"
          : "rgba(var(--surface-elevated-rgb), 0.90)",
        border: "1px solid var(--border-color)",
        boxShadow: "0 3px 12px rgba(10, 20, 38, 0.08)",
        color: "var(--text-primary)",
      }}
      onContextMenu={(e) => {
        if (!onOpenFileMenu) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenFileMenu(file);
      }}
    >
      <div className="flex items-stretch min-w-0 max-w-full">
        {/* Main clickable area -> open in app (long-press opens QQ-style menu) */}
        <button
          type="button"
          onClick={handlePrimaryClick}
          onTouchStart={() => {
            if (!onOpenFileMenu) return;
            longPressTriggeredRef.current = false;
            clearLongPress();
            longPressTimerRef.current = window.setTimeout(() => {
              longPressTriggeredRef.current = true;
              onOpenFileMenu(file);
            }, 460);
          }}
          onTouchMove={clearLongPress}
          onTouchEnd={clearLongPress}
          onTouchCancel={clearLongPress}
          title={`点击在应用内打开：${file.name}`}
          className="spring-btn flex-1 min-w-0 flex items-center gap-2 sm:gap-2.5 pl-2.5 pr-1.5 sm:pl-3 sm:pr-2 py-2.5 text-left cursor-pointer hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
        >
          {/* Left: 2-line full filename (with extension) + size + type pill + status */}
          <div className="min-w-0 flex-1">
            <div
              className="text-[13px] font-semibold leading-snug line-clamp-2 break-all"
              style={{ color: "var(--text-primary)" }}
            >
              {file.name}
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap text-[10.5px] leading-tight">
              {file.bytes > 0 && (
                <span
                  className="tabular-nums font-medium shrink-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {formatBytes(file.bytes)}
                </span>
              )}
              <span
                className="px-1.5 py-[1px] rounded-md font-semibold shrink-0"
                style={{
                  background: cls.bg,
                  color: cls.color,
                }}
              >
                {cls.label}
              </span>
              {isDownloading ? (
                <span
                  className="inline-flex items-center gap-0.5 font-semibold tabular-nums shrink-0"
                  style={{ color: "var(--accent-strong)" }}
                >
                  <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                  <span>下载中 {clampedPct}%</span>
                </span>
              ) : isError ? (
                <span
                  className="inline-flex items-center gap-0.5 font-medium shrink-0"
                  style={{ color: "var(--danger)" }}
                  title={progress?.message || "加载失败"}
                >
                  <AlertCircle className="w-2.5 h-2.5 shrink-0" />
                  <span>加载失败</span>
                </span>
              ) : isReady ? (
                <span
                  className="inline-flex items-center gap-0.5 font-semibold shrink-0"
                  style={{ color: "var(--ok)" }}
                >
                  <Check className="w-2.5 h-2.5 shrink-0" />
                  <span>已下载</span>
                </span>
              ) : null}
            </div>
          </div>

          {/* Right: distinctive colored file type badge icon */}
          <div
            className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl shrink-0 flex items-center justify-center text-white shadow-sm select-none"
            style={{ background: getFileIconBackground(cls) }}
            aria-hidden="true"
          >
            {renderFileTypeEmblem(cls)}
          </div>
        </button>

        {/* Independent "..." more actions menu button */}
        {onOpenFileMenu && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenFileMenu(file);
            }}
            aria-label={`更多文件操作：${file.name}`}
            title="更多操作（打开 / 保存 / 转发）"
            className="spring-btn w-8 shrink-0 flex items-center justify-center cursor-pointer hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            style={{
              borderLeft: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Concise failure reason banner when download/rehydration fails */}
      {isError && progress?.message && (
        <div
          className="px-3 py-1.5 text-[10.5px] leading-snug break-words border-t"
          style={{
            borderColor: "var(--border-subtle)",
            background: "rgba(239, 68, 68, 0.08)",
            color: "var(--danger)",
          }}
        >
          {progress.message}
        </div>
      )}

      {/* Live bottom progress bar while downloading */}
      {isDownloading && (
        <div className="h-[3px] w-full bg-black/10 overflow-hidden">
          <div
            className="h-full transition-all duration-200"
            style={{
              width: `${clampedPct}%`,
              background: "linear-gradient(90deg, var(--accent) 0%, #38bdf8 100%)",
            }}
          />
        </div>
      )}
    </div>
  );
}

function SocialReceiptIndicator({
  receipt,
}: {
  receipt: "sending" | "sent" | "delivered" | "read" | "failed";
}): JSX.Element {
  switch (receipt) {
    case "sending":
      return (
        <span
          className="inline-flex items-center gap-0.5 text-[0.9em] opacity-70"
          title="发送中"
          aria-label="发送中"
        >
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
        </span>
      );
    case "sent":
      return (
        <span
          className="inline-flex items-center gap-0.5 text-[0.9em] opacity-70"
          title="已发至云"
          aria-label="已发至云"
        >
          <Check className="w-3.5 h-3.5 shrink-0" />
        </span>
      );
    case "delivered":
      return (
        <span
          className="inline-flex items-center gap-0.5 text-[0.9em] opacity-75"
          title="对方已收"
          aria-label="对方已收"
        >
          <CheckCheck className="w-3.5 h-3.5 shrink-0" />
        </span>
      );
    case "read":
      return (
        <span
          className="inline-flex items-center gap-0.5 text-[0.9em]"
          style={{ color: "#0ea5e9" }}
          title="对方已读"
          aria-label="对方已读"
        >
          <CheckCheck className="w-3.5 h-3.5 shrink-0" />
        </span>
      );
    case "failed":
      return (
        <span
          className="inline-flex items-center gap-0.5 font-medium text-[0.9em]"
          style={{ color: "var(--danger)" }}
          title="发送失败"
          aria-label="发送失败"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>发送失败</span>
        </span>
      );
  }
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
  if (summary.stage === 5 && summary.tone === "muted") {
    return <CheckCheck className="w-3.5 h-3.5 shrink-0 opacity-70" />;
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
