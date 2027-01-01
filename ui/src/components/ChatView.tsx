import {
  ArrowDown,
  ArrowLeft,
  AtSign,
  Ban,
  Bell,
  BellMinus,
  BellOff,
  Camera,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Eye,
  FileText,
  Film,
  FolderSync,
  Forward,
  Hash,
  Image as ImageIcon,
  Inbox,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  Mic,
  Paperclip,
  Pencil,
  Plus,
  Quote,
  RefreshCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  Sparkles,
  Square,
  Trash2,
  User,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from "react";
import type {
  BoardMemberInfo,
  BundleRef,
  CleanMessageView,
  ContextReference,
  CustomSticker,
  DirectoryEntity,
  EntityPresenceState,
  NotifyMode,
  QuoteExcerptItem,
  SafeAttachmentMeta,
  TransferItem,
  UiPersonalization,
  UploadProgressSnapshot,
} from "../api/types";
import {
  cancelAndroidNativeVoiceRecording,
  copyTextToClipboard,
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  openAttachmentInApp,
  openAttachmentWithExternalApp,
  queryAndroidCachedAttachments,
  registerCatLinkBackHandler,
  saveAttachmentToDevice,
  shareAttachmentToApps,
  startAndroidNativeVoiceRecording,
  stopAndroidNativeVoiceRecording,
  subscribeAndroidAttachmentCached,
  subscribeAndroidAttachmentProgress,
  supportsNativeAndroidAttachmentViewer,
  supportsNativeAndroidVoiceRecorder,
} from "../api/platform";
import { appendDiagLog } from "../utils/diagLog";
import {
  INITIAL_MACHINE_PRESENCE_STATE,
  evaluateTargetAvailability,
  isEntityMachineOffline,
  type MachinePresenceState,
} from "../utils/machinePresence";
import type { OutboxItem } from "../utils/outboxStore";
import {
  buildRetryPayloadFromFailedMessage,
  extractMessageDedupeKeyForRetry,
  filterSupersededFailedMessages,
  findRetriableOutboxMatch,
  loadSuppressedRetriedMsgIds,
  rememberSuppressedRetriedMsgId,
} from "../utils/retryFailedMessage";
import { OutboxBubbleList } from "./OutboxBubbleList";
import {
  NOTIFY_MODE_META,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  isFriendEntity,
  isFriendEntityId,
  isOwnerMessage,
  isRoomEntity,
  resolveSafeMessageSenderTitle,
} from "../utils/entityHelpers";
import { normalizeWorkspaceLabel } from "../utils/conversationFolders";
import {
  stripAuthTokenFromUrl,
  type FileAttachmentDescriptor,
} from "../utils/fileAttachment";
import {
  buildInAppForwardPayloadFromFile,
  buildInAppForwardPayloadFromMessage,
  type IncomingSharePayload,
} from "../utils/incomingShare";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  FRIEND_MAX_UPLOAD_BYTES,
  MAX_CHUNK_TOTAL_BYTES,
  formatUploadSpeed,
  formatUploadTransportBadge,
} from "../utils/chunkedUpload";
import {
  MAX_MULTI_SELECT_MESSAGES,
  buildBatchCopyText,
  buildCombinedForwardPayload,
  buildIndividualForwardPayloads,
  sortSelectedMessagesChronologically,
} from "../utils/multiSelectForward";
import {
  deriveLastMessagePreview,
  resolveValidClientCreatedAtMs,
  stripContextRefPreviewItems,
} from "../utils/messagePreview";
import {
  buildClientReplyPreview,
  extractReplyPreviewMeta,
} from "../utils/messageMerge";
import type { HistoryLoadStatus } from "../utils/messageHistoryCache";
import {
  MAX_CUSTOM_STICKERS,
  compressStickerFileToDataUrl,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import { updateDraftMapEntry } from "../utils/drafts";
import {
  deriveTrailingDoneBanner,
  deriveTrailingProcessingNote,
  isGenericPresenceText,
  isLatestMessageFromAgent,
} from "../utils/presence";
import {
  isOwnerSubscribedToBoard,
  resolveBoardMemberDisplay,
  resolveBoardPostAuthor,
  type ResolvedBoardActor,
} from "../utils/boardHelpers";
import {
  DEFAULT_QUOTE_EXCERPT_MAX_ITEMS,
  addQuoteExcerptItem,
  formatQuoteExcerptPreview,
  formatQuoteExcerptsPrefix,
  normalizeQuoteCommentText,
  normalizeQuoteExcerptText,
  updateQuoteExcerptComment,
} from "../utils/quoteExcerpt";
import {
  findQuoteFallbackMessageId,
  measureQuoteHighlightInBubble,
  type ActiveQuoteHighlight,
} from "../utils/quoteHighlight";
import { formatBytes } from "../utils/themeSchedule";
import { formatChatDateDivider, formatFullTimestamp, getLocalDayKey } from "../utils/dateFormat";
import { AvatarCropModal } from "./AvatarCropModal";
import { BoardMemberProfileModal } from "./BoardMemberProfileModal";
import {
  ContextRefPreviewModal,
  type ContextRefPreviewTarget,
} from "./ContextRefPreviewModal";
import { FileActionSheet } from "./FileActionSheet";
import { FileAttachmentModal } from "./FileAttachmentModal";
import { ImageLightboxModal, type LightboxImageItem } from "./ImageLightboxModal";
import { MentionContextPicker } from "./MentionContextPicker";
import { MessageBubble } from "./MessageBubble";
import { SlashCommandPicker } from "./SlashCommandPicker";
import {
  isRunStateActive,
  mergeAndFilterSlashCommands,
  type ConversationRunStateEvent,
  type GatewayCapabilities,
  type InteractivePromptSpec,
  type MessageDeliveryMode,
  type SlashCommandItem,
} from "../utils/agentProtocol";
import type { AgentApprovalBlock } from "../utils/agentBlocks";
import {
  SelectionQuoteBar,
  resolveCurrentQuoteSelection,
  type SelectionQuoteCandidate,
} from "./SelectionQuoteBar";
import {
  readOfflineFileBlob,
  readOfflineOriginalImage,
} from "../utils/offlineMediaCache";
import { readThumbFromDiskCache } from "../utils/thumbDiskCache";
import {
  canonicalImageUrlKey,
  resolveImageOriginalActionPlan,
  resolveImageSourceOfflineHint,
  type ImageOriginalActionPlan,
  type ImageShareActionSource,
} from "../utils/imageSharePolicy";
import type { OutboxRemoteForwardSource } from "../utils/outboxStore";
import { isSocialPendingMessageId } from "../utils/socialPendingQueue";
import { StickerSaveModal } from "./StickerSaveModal";

export interface ChatViewProps {
  entity: DirectoryEntity | null;
  displayTitle: string;
  messages: CleanMessageView[];
  ownerPeerId: string;
  selfUid?: string | null;
  onOpenFriendSafetyInfo?: () => void;
  ownerDisplayName: string;
  compactBubbles: boolean;
  autoDownloadMedia?: boolean;
  voiceToTextEnabled?: boolean;
  sendError?: string | null;
  draftByEntity?: Record<string, string>;
  onUpdateDraft?: (entityId: string, updater: string | ((prev: string) => string)) => void;
  collapsedDoneBanners?: Record<string, string>;
  onToggleDoneBannerCollapse?: (entityId: string, bannerKey: string, collapsed: boolean) => void;
  onClearSendError?: (entityId?: string) => void;
  notifyMode: NotifyMode;
  sendOnEnter: boolean;
  burstMergeMs: number;
  queuedBurstCount: number;
  queuedBurstDeadlineMs?: number | null;
  queuedBurstPreview?: string;
  onFlushBurstQueue?: () => void;
  onCancelBurstQueue?: () => void;
  onDisableBurstAndFlush?: () => void;
  mobileVisibleKey?: string;
  isActiveChatVisible?: boolean;
  imeNonce?: number;
  appResumeNonce?: number;
  uploadsByEntity?: Record<string, PendingUpload[]>;
  uploadingCountByEntity?: Record<string, number>;
  uploadProgressByEntity?: Record<string, UploadProgressSnapshot>;
  uploadProgressByItemId?: Record<string, UploadProgressSnapshot>;
  maxChunkedUploadBytes?: number;
  replyTargetByEntity?: Record<string, CleanMessageView>;
  mentionsByEntity?: Record<string, SelectedMention[]>;
  contextRefsByEntity?: Record<string, ContextReference[]>;
  quoteExcerptsByEntity?: Record<string, QuoteExcerptItem[]>;
  onQueueUploadFiles?: (
    entityId: string,
    files: File[],
    options?: { scope?: "uploads" | "transfer" }
  ) => Promise<void>;
  onRemovePendingUpload?: (entityId: string, uploadId: string) => void;
  onConsumePendingUploads?: (entityId: string, uploadIds: string[]) => void;
  onSetReplyTarget?: (
    entityId: string,
    updater: CleanMessageView | null | ((prev: CleanMessageView | null) => CleanMessageView | null)
  ) => void;
  onUpdateMentions?: (
    entityId: string,
    updater: (prev: SelectedMention[]) => SelectedMention[]
  ) => void;
  onUpdateContextRefs?: (
    entityId: string,
    updater: (prev: ContextReference[]) => ContextReference[]
  ) => void;
  onUpdateQuoteExcerpts?: (
    entityId: string,
    updater: (prev: QuoteExcerptItem[]) => QuoteExcerptItem[]
  ) => void;
  presence: EntityPresenceState | null;
  customStickers: CustomSticker[];
  loadingMore: boolean;
  hasMoreHistory: boolean;
  historyLoadState?: HistoryLoadStatus;
  historyLoadError?: string | null;
  onRetryLoadHistory?: () => void;
  onSwitchCloudReconnect?: () => void;
  sending: boolean;
  entityWallpaperDataUrl: string | null;
  entityAvatarDataUrl: string | null;
  ownerAvatarDataUrl: string | null;
  allEntities?: DirectoryEntity[];
  personalization?: Pick<
    UiPersonalization,
    "entity_aliases" | "resolved_titles" | "entity_avatars" | "owner_display_name" | "owner_avatar_data_url"
  >;
  jumpTarget?: { entityId: string; msgId: string; cursorSeq?: number; nonce: number } | null;
  onClearJumpTarget?: () => void;
  onSubscribeBoard?: () => Promise<void> | void;
  onToggleMyContact?: (entityId: string, add: boolean) => void;
  onRenameAlias?: (entityId: string, alias: string) => void;
  myContactEntityIds?: Set<string>;
  buildFileUrl: (fileId: string, variant?: "original" | "thumb", sourceMachine?: string) => string;
  buildEntryUrl: (bundleId: string, entryName: string) => string;
  resolveSocialMediaUrl?: (fileId: string) => string;
  cacheEpoch?: number;
  cacheScope?: string | null;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  loadOriginalImageUrl?: (rawUrl: string) => Promise<string>;
  onFetchTransferItems?: () => Promise<TransferItem[]>;
  transferSyncVersion?: number;
  onFetchBoardMembers?: (machineId: string, boardId: string) => Promise<BoardMemberInfo[]>;
  onFetchConversationMessages?: (entityId: string) => Promise<CleanMessageView[]>;
  onJumpToEntity?: (entityId: string, ref?: ContextReference) => void;
  onOpenInAppForward?: (payload: IncomingSharePayload) => void;
  onUpdateEntityAvatar: (entityId: string, dataUrl: string | null) => void;
  onChangeNotifyMode: (entityId: string, mode: NotifyMode) => void;
  onAddCustomSticker: (sticker: CustomSticker) => void;
  onRemoveCustomSticker: (stickerId: string) => void;
  onRenameCustomSticker?: (stickerId: string, newLabel: string) => void;
  onBackMobile: () => void;
  onToggleRightDrawer: () => void;
  onLoadMore: () => void;
  onUploadFile: (
    file: File | Blob,
    explicitName?: string,
    options?: {
      scope?: "uploads" | "transfer";
      targetEntityId?: string;
      targetMachine?: string;
      onProgress?: (progress: UploadProgressSnapshot) => void;
    }
  ) => Promise<{
    file_id: string;
    name: string;
    bytes: number;
    mime_type?: string;
    sha256?: string;
    handled_by_machine?: string;
  }>;
  onSendMessage: (
    payload: {
      target_entity_id: string;
      body: string;
      in_reply_to: string | null;
      reply_target?: CleanMessageView | null;
      file_ids: string[];
      pending_uploads?: PendingUpload[];
      bundle_ref: BundleRef | null;
      context_refs?: ContextReference[];
      mentions?: string[];
      delivery_mode?: "interrupt" | "queue";
      meta?: Record<string, unknown>;
    },
    options?: {
      immediate?: boolean;
      skipBurstFlush?: boolean;
      suppressEntityError?: boolean;
      allowOutbox?: boolean;
    }
  ) => Promise<"sent" | "queued_outbox" | "queued_social" | "failed_in_stream" | "skipped" | void>;
  connected?: boolean;
  socialConnected?: boolean;
  machinePresence?: MachinePresenceState;
  machineNames?: Record<string, string>;
  outboxItems?: OutboxItem[];
  suppressedOutboxDedupeKeys?: Set<string>;
  onRetryOutboxItem?: (
    id: string,
    options?: { forceRotateDedupe?: boolean; retryOfMsgId?: string }
  ) => void;
  onRetryOutboxByDedupeKey?: (
    entityId: string,
    dedupeKey?: string | null,
    retryOfMsgId?: string | null
  ) => Promise<boolean>;
  onCancelOutboxItem?: (id: string) => void;
  onDismissOutboxByDedupeKey?: (entityId: string, dedupeKey?: string | null) => void;
  getOutboxBlobForPreview?: (blobKey: string) => Promise<Blob | null>;
  onRetryPendingSocialMessage?: (msgId: string) => boolean;
  onCancelPendingSocialMessage?: (msgId: string) => void;
  onEnqueueOfflineVoice?: (params: {
    targetEntityId: string;
    isTransfer: boolean;
    replyTargetSnapshot: CleanMessageView | null;
    replyMsgId: string | null;
    boardReplyPrefix?: string;
    blob: Blob;
    fileName: string;
    mimeType: string;
    durationMs: number;
  }) => Promise<void>;
  capabilities?: GatewayCapabilities;
  runState?: ConversationRunStateEvent | null;
  slashCommands?: SlashCommandItem[];
  loadingSlashCommands?: boolean;
  customSlashCommands?: SlashCommandItem[];
  onStopGeneration?: (entityId: string) => Promise<void> | void;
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
  pureSocialMode?: boolean;
  onOpenAddFriend?: () => void;
  onOpenFriendCard?: () => void;
}

export interface PendingUpload {
  id: string;
  name: string;
  bytes: number;
  file_id: string;
  mime_type?: string;
  previewUrl?: string;
  localFile?: Blob | File;
  deferredLocalFile?: File;
  localVaultId?: string;
  remoteForwardSource?: OutboxRemoteForwardSource;
  uploadedByMachine?: string;
}

interface DraftStickerState {
  dataUrl: string;
  approxBytes: number;
  label: string;
}

export interface SelectedMention {
  alias: string;
  label: string;
}

interface ActiveMentionTrigger {
  mode: "inline" | "button";
  triggerChar: "@" | "#";
  query: string;
  startIndex: number;
  endIndex: number;
}

interface ActiveSlashTrigger {
  query: string;
  startIndex: number;
  endIndex: number;
}

function normalizeHostTagForSlash(host?: string | null): string | undefined {
  const raw = (host || "").trim().toLowerCase();
  if (!raw) return undefined;
  if (raw.includes("codex")) return "Codex";
  if (raw.includes("antigravity") || raw === "ag" || raw === "agy") return "AG";
  if (raw.includes("claude") || raw === "cc") return "CC";
  if (raw.includes("windsurf") || raw === "wsf" || raw.includes("devin")) return "WSF";
  return undefined;
}

function detectSlashTrigger(
  text: string,
  cursorPos: number
): ActiveSlashTrigger | null {
  if (cursorPos <= 0 || cursorPos > text.length) return null;
  const lineStart = text.lastIndexOf("\n", cursorPos - 1) + 1;
  const prefix = text.slice(lineStart, cursorPos);
  if (!prefix.startsWith("/")) return null;
  // Require contiguous token without whitespace so normal paths or already-completed commands don't reopen picker
  if (/\s/.test(prefix)) return null;
  const query = prefix.slice(1);
  if (query.length > 40) return null;
  return {
    query,
    startIndex: lineStart,
    endIndex: cursorPos,
  };
}

const NOTIFY_MODES_ORDER: NotifyMode[] = ["notify", "quiet", "assistant", "mute"];

const QUICK_EMOJIS = [
  "😺", "😸", "😻", "😽", "🐱", "🐾", "✨", "🎉",
  "❤️", "👍", "👏", "🙌", "🔥", "⚡", "💡", "🚀",
  "😊", "😄", "🥰", "😌", "🤔", "😉", "😎", "🥳",
  "😅", "🥺", "😭", "😴", "☕", "🍵", "🌸", "🌙",
];

const KAOMOJI_LIST = [
  "(=^･ω･^=)",
  "ฅ^•ﻌ•^ฅ",
  "(◍•ᴗ•◍)",
  "(｡•̀ᴗ-)✧",
  "(つ✧ω✧)つ",
  "(๑•̀ㅂ•́)و✧",
  "(｡･ω･｡)ﾉ♡",
  "(*/ω＼*)",
  "(ノ∀´)",
  "(っ´▽`)っ",
  "(￣▽￣)ノ",
  "(•́ω•̀)",
  "(；′⌒`)",
  "✧*｡٩(ˊᗜˋ*)و✧*｡",
];

const RECORDER_WAVE_BARS = [40, 75, 100, 62, 88, 52, 70];
const MAX_RECORD_DURATION_MS = 120_000;
const CHAT_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const CHAT_AUDIO_EXT_RE = /\.(webm|ogg|wav|mp3|m4a|opus|aac|flac)$/i;

interface TrackedMessageFileItem {
  key: string;
  url: string;
  cleanUrl: string;
  name: string;
  bytes: number;
}

function collectMessageFileItems(
  messages: CleanMessageView[],
  buildFileUrl: (fileId: string, variant?: "original" | "thumb") => string,
  buildEntryUrl: (bundleId: string, entryName: string) => string
): TrackedMessageFileItem[] {
  const out: TrackedMessageFileItem[] = [];
  const seenKeys = new Set<string>();

  for (const msg of messages) {
    const rawMeta = msg.meta as {
      attachments?: SafeAttachmentMeta[];
      voice?: { file_id?: string; name?: string };
    } | null;
    const voiceFileId =
      rawMeta?.voice && typeof rawMeta.voice === "object" && typeof rawMeta.voice.file_id === "string"
        ? rawMeta.voice.file_id
        : undefined;
    const seenNameSizes = new Set<string>();

    const atts = Array.isArray(rawMeta?.attachments) ? rawMeta.attachments : [];
    for (const att of atts) {
      if (!att || !att.file_id) continue;
      const key = `f_${att.file_id}`;
      const attBytes = typeof att.bytes === "number" && att.bytes > 0 ? att.bytes : 0;
      if (att.name && attBytes > 0) {
        seenNameSizes.add(`${att.name}|${attBytes}`);
      }
      if (seenKeys.has(key)) continue;
      const mime = (att.mime_type || "").toLowerCase();
      const rawName = att.name || "";
      const isVoice =
        att.kind === "voice" ||
        (Boolean(voiceFileId) && att.file_id === voiceFileId) ||
        mime.includes("audio/") ||
        CHAT_AUDIO_EXT_RE.test(rawName);
      const name = rawName || (isVoice ? "语音消息.webm" : "附件");
      const isImage =
        att.kind === "image" ||
        (!isVoice &&
          att.kind !== "file" &&
          ((mime.startsWith("image/") && !mime.includes("svg")) || CHAT_IMAGE_EXT_RE.test(name)));
      if (isImage) continue;
      const attDirectUrl =
        typeof (att as unknown as { url?: string }).url === "string" &&
        ((att as unknown as { url: string }).url.startsWith("https://appassets.androidplatform.net/social-media/") ||
          (att as unknown as { url: string }).url.startsWith("http://catlink-social-media.localhost/") ||
          (att as unknown as { url: string }).url.startsWith("/social-media/") ||
          (att as unknown as { url: string }).url.includes("/api/v1/social/media/"))
          ? (att as unknown as { url: string }).url
          : "";
      const rawUrl = attDirectUrl || buildFileUrl(att.file_id, "original");
      if (!rawUrl) continue;
      seenKeys.add(key);
      out.push({
        key,
        url: rawUrl,
        cleanUrl: stripAuthTokenFromUrl(rawUrl),
        name,
        bytes: attBytes,
      });
    }

    if (voiceFileId && !seenKeys.has(`f_${voiceFileId}`) && !seenKeys.has(`v_${voiceFileId}`)) {
      const voiceDirect =
        typeof (rawMeta?.voice as unknown as { url?: string } | undefined)?.url === "string" &&
        ((rawMeta?.voice as unknown as { url: string }).url.startsWith("https://appassets.androidplatform.net/social-media/") ||
          (rawMeta?.voice as unknown as { url: string }).url.startsWith("http://catlink-social-media.localhost/") ||
          (rawMeta?.voice as unknown as { url: string }).url.startsWith("/social-media/") ||
          (rawMeta?.voice as unknown as { url: string }).url.includes("/api/v1/social/media/"))
          ? (rawMeta?.voice as unknown as { url: string }).url
          : "";
      const rawUrl = voiceDirect || buildFileUrl(voiceFileId, "original");
      if (rawUrl) {
        const vKey = `v_${voiceFileId}`;
        seenKeys.add(vKey);
        out.push({
          key: vKey,
          url: rawUrl,
          cleanUrl: stripAuthTokenFromUrl(rawUrl),
          name: rawMeta?.voice?.name || "语音消息.webm",
          bytes: 0,
        });
      }
    }

    if (msg.bundle_ref && Array.isArray(msg.bundle_ref.entries)) {
      for (const entry of msg.bundle_ref.entries) {
        if (!entry || !entry.name) continue;
        const entryBytes = typeof entry.raw_bytes === "number" && entry.raw_bytes > 0 ? entry.raw_bytes : 0;
        if (entryBytes > 0 && seenNameSizes.has(`${entry.name}|${entryBytes}`)) continue;
        const key = `b_${msg.bundle_ref.bundle_id}_${entry.name}`;
        if (seenKeys.has(key)) continue;
        const mime = (entry.mime || "").toLowerCase();
        const isImage =
          (mime.startsWith("image/") && !mime.includes("svg")) || CHAT_IMAGE_EXT_RE.test(entry.name);
        if (isImage) continue;
        const rawUrl = buildEntryUrl(msg.bundle_ref.bundle_id, entry.name);
        if (!rawUrl) continue;
        seenKeys.add(key);
        out.push({
          key,
          url: rawUrl,
          cleanUrl: stripAuthTokenFromUrl(rawUrl),
          name: entry.name,
          bytes: entryBytes,
        });
      }
    }
  }

  return out;
}

function getNotifyStyle(mode: NotifyMode): {
  color: string;
  bg: string;
  icon: (className: string) => JSX.Element;
} {
  switch (mode) {
    case "notify":
      return {
        color: "var(--accent-strong)",
        bg: "var(--accent-soft)",
        icon: (cls) => <Bell className={cls} />,
      };
    case "quiet":
      return {
        color: "var(--warn)",
        bg: "rgba(229, 153, 24, 0.18)",
        icon: (cls) => <BellMinus className={cls} />,
      };
    case "assistant":
      return {
        color: "#8b5cf6",
        bg: "rgba(139, 92, 246, 0.18)",
        icon: (cls) => <Inbox className={cls} />,
      };
    case "mute":
      return {
        color: "var(--danger)",
        bg: "rgba(229, 72, 77, 0.18)",
        icon: (cls) => <BellOff className={cls} />,
      };
  }
}

function pickSupportedAudioMime(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return { mimeType: "audio/webm", ext: "webm" };
  }
  const candidates = [
    { mimeType: "audio/webm;codecs=opus", ext: "webm" },
    { mimeType: "audio/webm", ext: "webm" },
    { mimeType: "audio/ogg;codecs=opus", ext: "ogg" },
    { mimeType: "audio/mp4", ext: "m4a" },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
  }
  return { mimeType: "", ext: "webm" };
}

function formatRecordTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function detectMentionTrigger(
  text: string,
  cursorPos: number
): { triggerChar: "@" | "#"; query: string; startIndex: number; endIndex: number } | null {
  if (cursorPos <= 0 || cursorPos > text.length) return null;
  let idx = cursorPos - 1;
  while (idx >= 0 && !/\s/.test(text[idx])) {
    if (text[idx] === "@" || text[idx] === "#") {
      const charBefore = idx > 0 ? text[idx - 1] : "";
      // Allow line start, whitespace, CJK text or punctuation before @/#, while blocking email prefixes like user@example.com
      if (!charBefore || !/[A-Za-z0-9._+-]/.test(charBefore)) {
        const query = text.slice(idx + 1, cursorPos);
        if (query.length <= 40) {
          return {
            triggerChar: text[idx] as "@" | "#",
            query,
            startIndex: idx,
            endIndex: cursorPos,
          };
        }
      }
      return null;
    }
    idx -= 1;
  }
  return null;
}

function parseBoardCoords(
  ent: DirectoryEntity | null
): { machineId: string; boardId: string } | null {
  if (!ent || ent.kind !== "board") return null;
  if (ent.board_id) {
    return { machineId: ent.machine_id || "development", boardId: ent.board_id };
  }
  const match = /^board:([^:]+):(.+)$/.exec(ent.entity_id);
  if (match) {
    return { machineId: ent.machine_id || match[1], boardId: match[2] };
  }
  return null;
}

function computeContextRefSignature(ref: ContextReference): string {
  return JSON.stringify({
    kind: ref.kind,
    entity_id: ref.entity_id || "",
    file_ids: ref.file_ids ? [...ref.file_ids].sort() : [],
    message_ids: ref.message_ids ? [...ref.message_ids].sort() : [],
    recent_rounds: ref.recent_rounds ?? null,
  });
}

function ComposerRefMiniThumb({
  fileId,
  rawThumbUrl,
  alt,
  extraCount = 0,
  buildFileUrl,
  resolveSocialMediaUrl,
  loadCachedImageUrl,
}: {
  fileId?: string;
  rawThumbUrl?: string;
  alt: string;
  extraCount?: number;
  buildFileUrl: (fileId: string, variant?: "original" | "thumb", sourceMachine?: string) => string;
  resolveSocialMediaUrl?: (fileId: string) => string;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
}): JSX.Element | null {
  const [src, setSrc] = useState("");
  const reqUrl = useMemo(() => {
    if (fileId) return buildFileUrl(fileId, "thumb");
    if (rawThumbUrl) {
      if (
        rawThumbUrl.startsWith("blob:") ||
        rawThumbUrl.startsWith("data:") ||
        /^https?:\/\//i.test(rawThumbUrl)
      ) {
        return rawThumbUrl;
      }
      const sm = /^\/api\/v1\/social\/media\/([^/?#]+)/.exec(rawThumbUrl);
      if (sm && sm[1] && resolveSocialMediaUrl) {
        return resolveSocialMediaUrl(decodeURIComponent(sm[1]));
      }
      const m = /^\/api\/v1\/files\/([^/?#]+)/.exec(rawThumbUrl);
      if (m && m[1]) return buildFileUrl(decodeURIComponent(m[1]), "thumb");
      return rawThumbUrl;
    }
    return "";
  }, [buildFileUrl, fileId, rawThumbUrl, resolveSocialMediaUrl]);

  useEffect(() => {
    let cancelled = false;
    if (!reqUrl) {
      setSrc("");
      return;
    }
    if (reqUrl.startsWith("blob:") || reqUrl.startsWith("data:")) {
      setSrc(reqUrl);
      return;
    }
    void loadCachedImageUrl(reqUrl)
      .then((res) => {
        if (!cancelled && res && !res.startsWith("__CATLINK_")) {
          setSrc(res);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loadCachedImageUrl, reqUrl]);

  if (!src) return null;
  return (
    <span className="relative w-6 h-6 rounded-md overflow-hidden shrink-0 ring-1 ring-black/15 bg-black/10">
      <img src={src} alt={alt} className="w-full h-full object-cover" />
      {extraCount > 0 && (
        <span className="absolute inset-0 bg-black/50 text-white text-[9px] font-bold flex items-center justify-center">
          +{extraCount}
        </span>
      )}
    </span>
  );
}

function formatContextChipCaption(ref: ContextReference): string {
  if (ref.kind === "transfer") {
    return ref.label || ref.title || "已选文件";
  }
  if (ref.kind === "friend" || ref.kind === "room") {
    const title = ref.title || ref.label || (ref.kind === "friend" ? "好友对话" : "混合群聊");
    const depth =
      ref.message_ids && ref.message_ids.length > 0
        ? `${ref.message_ids.length}条消息`
        : typeof ref.recent_rounds === "number" && ref.recent_rounds > 0
          ? `近${ref.recent_rounds}轮`
          : "仅名片";
    return [title, depth].filter(Boolean).join(" · ");
  }
  const title = ref.title || ref.label || ref.conversation_id || "对话引用";
  const envParts = [
    ref.machine_id ? formatMachineName(ref.machine_id) : "",
    ref.host ? formatHostName(ref.host) : "",
  ].filter(Boolean);
  const depth =
    ref.message_ids && ref.message_ids.length > 0
      ? `${ref.message_ids.length}条消息`
      : typeof ref.recent_rounds === "number" && ref.recent_rounds > 0
        ? `近${ref.recent_rounds}轮`
        : "0轮坐标";
  return [title, envParts.join("/"), depth].filter(Boolean).join(" · ");
}

export function ChatView({
  entity,
  displayTitle,
  messages,
  ownerPeerId,
  selfUid = null,
  onOpenFriendSafetyInfo,
  ownerDisplayName,
  compactBubbles,
  autoDownloadMedia = true,
  voiceToTextEnabled = false,
  sendError = null,
  draftByEntity: controlledDraftByEntity,
  onUpdateDraft,
  collapsedDoneBanners,
  onToggleDoneBannerCollapse,
  onClearSendError,
  notifyMode,
  sendOnEnter,
  burstMergeMs,
  queuedBurstCount,
  queuedBurstDeadlineMs = null,
  queuedBurstPreview = "",
  onFlushBurstQueue,
  onCancelBurstQueue,
  onDisableBurstAndFlush,
  mobileVisibleKey = "",
  isActiveChatVisible = true,
  imeNonce = 0,
  appResumeNonce = 0,
  uploadsByEntity: controlledUploadsByEntity,
  uploadingCountByEntity: controlledUploadingCountByEntity,
  uploadProgressByEntity: controlledUploadProgressByEntity,
  uploadProgressByItemId,
  maxChunkedUploadBytes = MAX_CHUNK_TOTAL_BYTES,
  replyTargetByEntity: controlledReplyTargetByEntity,
  mentionsByEntity: controlledMentionsByEntity,
  contextRefsByEntity: controlledContextRefsByEntity,
  quoteExcerptsByEntity: controlledQuoteExcerptsByEntity,
  onQueueUploadFiles,
  onRemovePendingUpload,
  onConsumePendingUploads,
  onSetReplyTarget,
  onUpdateMentions,
  onUpdateContextRefs,
  onUpdateQuoteExcerpts,
  presence,
  customStickers,
  loadingMore,
  hasMoreHistory,
  historyLoadState = "loaded",
  historyLoadError = null,
  onRetryLoadHistory,
  onSwitchCloudReconnect,
  sending,
  entityWallpaperDataUrl,
  entityAvatarDataUrl,
  ownerAvatarDataUrl,
  allEntities = [],
  personalization,
  jumpTarget = null,
  onClearJumpTarget,
  onSubscribeBoard,
  onToggleMyContact,
  onRenameAlias,
  myContactEntityIds,
  buildFileUrl,
  buildEntryUrl,
  resolveSocialMediaUrl,
  cacheEpoch = 0,
  cacheScope = null,
  loadCachedImageUrl,
  loadOriginalImageUrl,
  onFetchTransferItems,
  transferSyncVersion = 0,
  onFetchBoardMembers,
  onFetchConversationMessages,
  onJumpToEntity,
  onOpenInAppForward,
  onUpdateEntityAvatar,
  onChangeNotifyMode,
  onAddCustomSticker,
  onRemoveCustomSticker,
  onRenameCustomSticker,
  onBackMobile,
  onToggleRightDrawer,
  onLoadMore,
  onUploadFile,
  onSendMessage,
  connected = true,
  socialConnected = false,
  machinePresence,
  machineNames,
  outboxItems,
  suppressedOutboxDedupeKeys,
  onRetryOutboxItem,
  onRetryOutboxByDedupeKey,
  onCancelOutboxItem,
  onDismissOutboxByDedupeKey,
  getOutboxBlobForPreview,
  onRetryPendingSocialMessage,
  onCancelPendingSocialMessage,
  onEnqueueOfflineVoice,
  capabilities,
  runState = null,
  slashCommands,
  loadingSlashCommands = false,
  customSlashCommands,
  onStopGeneration,
  onSubmitInteractivePrompt,
  submittingPromptId = null,
  onSubmitApproval,
  submittingApprovalId = null,
  pureSocialMode = false,
  onOpenAddFriend,
  onOpenFriendCard,
}: ChatViewProps): JSX.Element {
  const activeEntityId = entity?.entity_id ?? null;
  const isTransferEntity = Boolean(
    entity && (entity.entity_id === TRANSFER_ENTITY_ID || entity.kind === "transfer")
  );
  const isBoardEntity = Boolean(entity && entity.kind === "board");
  const isFriendChat = isFriendEntity(entity);
  const isRoomChat = isRoomEntity(entity);
  const isSocialChat = isFriendChat || isRoomChat;
  const isFriendBlocked = Boolean(isFriendChat && entity?.blocked);
  const effectiveEntityAvatarUrl =
    entityAvatarDataUrl || (isFriendChat ? sanitizeRasterImageDataUrl(entity?.avatar_url) : null);

  // Per-conversation isolated draft, uploads, reply target, @mentions & context refs (lifted to App when controlled)
  const [localDraftByEntity, setLocalDraftByEntity] = useState<Record<string, string>>({});
  const draftByEntity = controlledDraftByEntity ?? localDraftByEntity;
  const [localUploadsByEntity, setLocalUploadsByEntity] = useState<Record<string, PendingUpload[]>>({});
  const [localUploadingCountByEntity] = useState<Record<string, number>>({});
  const [localUploadProgressByEntity] = useState<Record<string, UploadProgressSnapshot>>({});
  const [localReplyTargetByEntity, setLocalReplyTargetByEntity] = useState<Record<string, CleanMessageView>>({});
  const [localMentionsByEntity, setLocalMentionsByEntity] = useState<Record<string, SelectedMention[]>>({});
  const [localContextRefsByEntity, setLocalContextRefsByEntity] = useState<Record<string, ContextReference[]>>({});
  const [localQuoteExcerptsByEntity, setLocalQuoteExcerptsByEntity] = useState<Record<string, QuoteExcerptItem[]>>({});

  const isUploadsControlled = controlledUploadsByEntity !== undefined;
  const uploadsByEntity = controlledUploadsByEntity ?? localUploadsByEntity;
  const uploadingCountByEntity = controlledUploadingCountByEntity ?? localUploadingCountByEntity;
  const uploadProgressByEntity = controlledUploadProgressByEntity ?? localUploadProgressByEntity;
  const replyTargetByEntity = controlledReplyTargetByEntity ?? localReplyTargetByEntity;
  const mentionsByEntity = controlledMentionsByEntity ?? localMentionsByEntity;
  const contextRefsByEntity = controlledContextRefsByEntity ?? localContextRefsByEntity;
  const quoteExcerptsByEntity = controlledQuoteExcerptsByEntity ?? localQuoteExcerptsByEntity;

  const draft = activeEntityId ? draftByEntity[activeEntityId] || "" : "";
  const uploads = activeEntityId ? uploadsByEntity[activeEntityId] || [] : [];
  const uploading = activeEntityId ? (uploadingCountByEntity[activeEntityId] || 0) > 0 : false;
  const activeUploadProgress = activeEntityId ? uploadProgressByEntity[activeEntityId] || null : null;
  const replyTarget = activeEntityId ? replyTargetByEntity[activeEntityId] || null : null;
  const activeMentions = activeEntityId ? mentionsByEntity[activeEntityId] || [] : [];
  const activeContextRefs = activeEntityId ? contextRefsByEntity[activeEntityId] || [] : [];
  const activeQuoteExcerpts = activeEntityId ? quoteExcerptsByEntity[activeEntityId] || [] : [];

  // Mention / context picker & slash command state
  const [mentionTrigger, setMentionTrigger] = useState<ActiveMentionTrigger | null>(null);
  const [slashTrigger, setSlashTrigger] = useState<ActiveSlashTrigger | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<MessageDeliveryMode>("interrupt");
  const [stoppingGeneration, setStoppingGeneration] = useState(false);
  const [transferItems, setTransferItems] = useState<TransferItem[]>([]);
  const [loadingTransfer, setLoadingTransfer] = useState(false);
  const [boardMembersByEntity, setBoardMembersByEntity] = useState<Record<string, BoardMemberInfo[]>>({});
  const [loadingBoardMembers, setLoadingBoardMembers] = useState(false);
  const dismissedTriggerKeyRef = useRef<string | null>(null);
  const dismissedSlashKeyRef = useRef<string | null>(null);

  const [errorTipByEntity, setErrorTipByEntity] = useState<Record<string, string>>({});
  const [expandedTrackMsgId, setExpandedTrackMsgId] = useState<string | null>(null);
  const [retryingMsgIds, setRetryingMsgIds] = useState<Set<string>>(() => new Set());
  const retryingMsgIdsRef = useRef<Set<string>>(new Set());
  const [suppressedRetriedMsgIds, setSuppressedRetriedMsgIds] = useState<Set<string>>(() =>
    loadSuppressedRetriedMsgIds(cacheScope)
  );
  useEffect(() => {
    setSuppressedRetriedMsgIds(loadSuppressedRetriedMsgIds(cacheScope));
  }, [cacheScope]);
  const markRetriedMsgSuppressed = useCallback(
    (msgId: string) => {
      const cleanId = msgId.trim();
      if (!cleanId) return;
      const next = rememberSuppressedRetriedMsgId(cacheScope, cleanId);
      setSuppressedRetriedMsgIds(next);
    },
    [cacheScope]
  );
  const [localDoneBannerCollapsed, setLocalDoneBannerCollapsed] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isCompactComposer, setIsCompactComposer] = useState(true);

  // Modals & Popovers (avatar crop locks targetEntityId at open time)
  const [pendingAvatarCrop, setPendingAvatarCrop] = useState<{
    file: File;
    targetEntityId: string;
    targetTitle: string;
  } | null>(null);
  const [lightboxState, setLightboxState] = useState<{
    images: LightboxImageItem[];
    initialIndex: number;
  } | null>(null);
  const [contextRefPreviewTarget, setContextRefPreviewTarget] =
    useState<ContextRefPreviewTarget | null>(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedMsgIds, setSelectedMsgIds] = useState<string[]>([]);
  const multiSelectModeRef = useRef(multiSelectMode);
  multiSelectModeRef.current = multiSelectMode;
  const [recoveryEpoch, setRecoveryEpoch] = useState(0);
  const prevRecoverySnapRef = useRef<{ connected: boolean; machines: Set<string> }>({
    connected,
    machines: new Set(machinePresence?.onlineMachines ?? []),
  });
  const [activeFileMenu, setActiveFileMenu] = useState<FileAttachmentDescriptor | null>(null);
  const [previewFile, setPreviewFile] = useState<FileAttachmentDescriptor | null>(null);
  const [cachedFileKeys, setCachedFileKeys] = useState<Record<string, boolean>>({});
  const [fileProgressByKey, setFileProgressByKey] = useState<
    Record<string, { phase: string; percent: number; message?: string }>
  >({});
  const [busyFileActionKeys, setBusyFileActionKeys] = useState<Set<string>>(() => new Set());
  const [fileToast, setFileToast] = useState<{
    id: number;
    text: string;
    tone: "info" | "success" | "error";
  } | null>(null);
  const [notifyMenuOpen, setNotifyMenuOpen] = useState(false);
  const [stickerPanelOpen, setStickerPanelOpen] = useState(false);
  const [composerMoreOpen, setComposerMoreOpen] = useState(false);
  const [editingQuoteExcerptId, setEditingQuoteExcerptId] = useState<string | null>(null);
  const [boardMemberProfileActor, setBoardMemberProfileActor] = useState<ResolvedBoardActor | null>(
    null
  );
  const [stickerTab, setStickerTab] = useState<"emoji" | "stickers">("emoji");
  const [draftSticker, setDraftSticker] = useState<DraftStickerState | null>(null);
  const [compressingSticker, setCompressingSticker] = useState(false);
  const [stickerSaveModalState, setStickerSaveModalState] = useState<
    | { mode: "add"; sourceUrl: string; rawUrl?: string; defaultLabel?: string }
    | { mode: "rename"; sticker: CustomSticker }
    | null
  >(null);
  const [isMobileSelectionMode, setIsMobileSelectionMode] = useState<boolean>(() => {
    if (typeof window === "undefined") return detectPlatform() === "android";
    return (
      detectPlatform() === "android" ||
      window.innerWidth < 768 ||
      Boolean(window.matchMedia?.("(pointer: coarse)")?.matches)
    );
  });

  // Voice recording & per-entity async send state
  const [recording, setRecording] = useState(false);
  const [recordElapsedMs, setRecordElapsedMs] = useState(0);
  const [sendingVoiceByEntity, setSendingVoiceByEntity] = useState<Record<string, boolean>>({});
  const [submittingByEntity, setSubmittingByEntity] = useState<Record<string, boolean>>({});
  const sendingVoice = activeEntityId ? Boolean(sendingVoiceByEntity[activeEntityId]) : false;
  const isSubmitting = activeEntityId ? Boolean(submittingByEntity[activeEntityId]) : false;

  // Scroll-to-bottom floating helper & burst live countdown
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);
  const [burstCountdownMs, setBurstCountdownMs] = useState(0);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [highlightedExcerpt, setHighlightedExcerpt] = useState<ActiveQuoteHighlight | null>(null);
  const [localJumpTarget, setLocalJumpTarget] = useState<{
    entityId: string;
    msgId: string;
    highlightText?: string;
    nonce: number;
  } | null>(null);
  const [subscribingBoard, setSubscribingBoard] = useState(false);
  const jumpLoadAttemptsRef = useRef<{ nonce: number; count: number }>({ nonce: -1, count: 0 });
  const highlightClearTimerRef = useRef<number | null>(null);
  const excerptHighlightClearTimerRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const jumpSettleTimerRef = useRef<number | null>(null);
  const bubblePulseNonceRef = useRef<number>(0);
  const localJumpSeqRef = useRef<number>(1);

  const chatMainRef = useRef<HTMLElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messageFlowRef = useRef<HTMLDivElement | null>(null);
  const composerBarRef = useRef<HTMLDivElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const userScrolledUpRef = useRef<boolean>(false);
  const stickyBottomUntilRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const stickerInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const notifyMenuRef = useRef<HTMLDivElement | null>(null);
  const stickerPanelRef = useRef<HTMLDivElement | null>(null);
  const stickerButtonRef = useRef<HTMLButtonElement | null>(null);
  const composerMoreRef = useRef<HTMLDivElement | null>(null);
  const composerMoreButtonRef = useRef<HTMLButtonElement | null>(null);

  const mountedRef = useRef<boolean>(true);
  const activeEntityIdRef = useRef<string | null>(activeEntityId);
  activeEntityIdRef.current = activeEntityId;
  const isComposingRef = useRef<boolean>(false);
  const submittingEntitiesRef = useRef<Set<string>>(new Set());
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<BlobPart[]>([]);
  const nativeVoiceActiveRef = useRef(false);
  const nativeVoiceContextRef = useRef<{
    targetEntityId: string;
    isTransferAtRecord: boolean;
    replyTargetSnapshot: CleanMessageView | null;
    replyMsgId: string | null;
    sessionSeq: number;
  } | null>(null);
  const recordStartMsRef = useRef<number>(0);
  const recordTimerRef = useRef<number | null>(null);
  const recordCanceledRef = useRef<boolean>(false);
  const recordSessionSeqRef = useRef<number>(0);
  const requestingMicRef = useRef<boolean>(false);
  const fileToastTimerRef = useRef<number | null>(null);
  const fileProgressTimersRef = useRef<Map<string, number>>(new Map());
  const messageFileItemsRef = useRef<TrackedMessageFileItem[]>([]);
  const uploadsByEntityRef = useRef<Record<string, PendingUpload[]>>(uploadsByEntity);
  uploadsByEntityRef.current = uploadsByEntity;
  const localUploadsByEntityRef = useRef<Record<string, PendingUpload[]>>(localUploadsByEntity);
  localUploadsByEntityRef.current = localUploadsByEntity;
  const isUploadsControlledRef = useRef<boolean>(isUploadsControlled);
  isUploadsControlledRef.current = isUploadsControlled;
  const replyTargetByEntityRef = useRef<Record<string, CleanMessageView>>(replyTargetByEntity);
  replyTargetByEntityRef.current = replyTargetByEntity;
  const mentionsByEntityRef = useRef<Record<string, SelectedMention[]>>(mentionsByEntity);
  mentionsByEntityRef.current = mentionsByEntity;
  const contextRefsByEntityRef = useRef<Record<string, ContextReference[]>>(contextRefsByEntity);
  contextRefsByEntityRef.current = contextRefsByEntity;
  const quoteExcerptsByEntityRef = useRef<Record<string, QuoteExcerptItem[]>>(quoteExcerptsByEntity);
  quoteExcerptsByEntityRef.current = quoteExcerptsByEntity;

  const prevScrollAnchorRef = useRef<{
    entityId: string | null;
    lastMsgId: string | null;
    msgCount: number;
    visibleKey: string;
  }>({
    entityId: null,
    lastMsgId: null,
    msgCount: 0,
    visibleKey: "",
  });

  const scrollToBottom = useCallback((behavior: "auto" | "smooth" = "auto") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    isNearBottomRef.current = true;
    userScrolledUpRef.current = false;
    setShowScrollBottomBtn(false);
    if (behavior === "auto") {
      container.scrollTop = container.scrollHeight;
      window.requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
    } else {
      listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, []);

  const handleScrollCheck = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const near = distance <= 140;
    isNearBottomRef.current = near;
    if (near) {
      userScrolledUpRef.current = false;
    }
    setShowScrollBottomBtn(distance > 220 && messages.length > 0);
  }, [messages.length]);

  // Track deliberate user upward scroll (wheel / touch) so viewport shrink (IME open) or async image decode never breaks sticky bottom
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        userScrolledUpRef.current = true;
        stickyBottomUntilRef.current = 0;
      }
    };
    let touchStartY = 0;
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchStartY;
      // Dragging finger downward scrolls toward older messages above
      if (y - touchStartY > 18) {
        userScrolledUpRef.current = true;
        stickyBottomUntilRef.current = 0;
      }
    };
    container.addEventListener("wheel", onWheel, { passive: true });
    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: true });
    return () => {
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
    };
  }, [entity?.entity_id]);

  const updateDraftForEntity = useCallback(
    (targetId: string, updater: string | ((prev: string) => string)) => {
      if (onUpdateDraft) {
        onUpdateDraft(targetId, updater);
        return;
      }
      setLocalDraftByEntity((prev) => updateDraftMapEntry(prev, targetId, updater));
    },
    [onUpdateDraft]
  );

  const setReplyTargetForEntity = useCallback(
    (
      targetId: string,
      updater: CleanMessageView | null | ((prev: CleanMessageView | null) => CleanMessageView | null)
    ) => {
      if (!targetId) return;
      if (onSetReplyTarget) {
        onSetReplyTarget(targetId, updater);
        return;
      }
      setLocalReplyTargetByEntity((prev) => {
        const cur = prev[targetId] || null;
        const nextVal = typeof updater === "function" ? updater(cur) : updater;
        if (nextVal === cur) return prev;
        if (!nextVal) {
          if (!(targetId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetId];
          return copy;
        }
        return { ...prev, [targetId]: nextVal };
      });
    },
    [onSetReplyTarget]
  );

  const updateMentionsForEntity = useCallback(
    (targetId: string, updater: (prev: SelectedMention[]) => SelectedMention[]) => {
      if (!targetId) return;
      if (onUpdateMentions) {
        onUpdateMentions(targetId, updater);
        return;
      }
      setLocalMentionsByEntity((prev) => {
        const cur = prev[targetId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetId];
          return copy;
        }
        return { ...prev, [targetId]: nextList };
      });
    },
    [onUpdateMentions]
  );

  const updateContextRefsForEntity = useCallback(
    (targetId: string, updater: (prev: ContextReference[]) => ContextReference[]) => {
      if (!targetId) return;
      if (onUpdateContextRefs) {
        onUpdateContextRefs(targetId, updater);
        return;
      }
      setLocalContextRefsByEntity((prev) => {
        const cur = prev[targetId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetId];
          return copy;
        }
        return { ...prev, [targetId]: nextList };
      });
    },
    [onUpdateContextRefs]
  );

  const updateQuoteExcerptsForEntity = useCallback(
    (targetId: string, updater: (prev: QuoteExcerptItem[]) => QuoteExcerptItem[]) => {
      if (!targetId) return;
      if (onUpdateQuoteExcerpts) {
        onUpdateQuoteExcerpts(targetId, updater);
        return;
      }
      setLocalQuoteExcerptsByEntity((prev) => {
        const cur = prev[targetId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetId];
          return copy;
        }
        return { ...prev, [targetId]: nextList };
      });
    },
    []
  );

  const setEntityErrorTip = useCallback(
    (targetEid: string | null | undefined, msg: string | null) => {
      const eid = targetEid || activeEntityIdRef.current;
      if (!eid) return;
      setErrorTipByEntity((prev) => {
        if (!msg) {
          if (!(eid in prev)) return prev;
          const copy = { ...prev };
          delete copy[eid];
          return copy;
        }
        if (prev[eid] === msg) return prev;
        return { ...prev, [eid]: msg };
      });
    },
    []
  );

  // Hydrate bottom done banner from either live presence or the trailing persisted done message (disabled in transfer & friend chats)
  const trailingDoneBanner = useMemo(
    () => (isTransferEntity || isFriendChat ? null : deriveTrailingDoneBanner(messages, ownerPeerId)),
    [isFriendChat, isTransferEntity, messages, ownerPeerId]
  );

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    // Skip measurement while container is hidden (e.g. switched away to Devices/Settings tab)
    // so scrollHeight=0 never collapses a multi-line draft back to 36px.
    if (el.clientWidth === 0 && el.offsetWidth === 0) return;
    el.style.height = "auto";
    if (!draft) {
      el.style.height = `${Math.max(36, el.scrollHeight)}px`;
      return;
    }
    el.style.height = `${Math.min(120, Math.max(36, el.scrollHeight))}px`;
  }, [draft]);

  const syncTextareaHeightRef = useRef(syncTextareaHeight);
  syncTextareaHeightRef.current = syncTextareaHeight;

  // ResizeObserver for clean single-line placeholder & re-measuring multi-line drafts when returning
  // from hidden tabs (Devices / Remote / Settings) or viewport width changes.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastObservedWidth = el.clientWidth;
    let rafId: number | null = null;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) {
        setIsCompactComposer(w < 260);
        if (Math.abs(w - lastObservedWidth) >= 1) {
          lastObservedWidth = w;
          if (rafId !== null) window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            syncTextareaHeightRef.current();
          });
        }
      } else {
        lastObservedWidth = 0;
      }
    });
    ro.observe(el);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [entity?.entity_id]);

  // Auto-grow textarea smoothly (respects scaled font height & multi-line draft on remount/tab return)
  useLayoutEffect(() => {
    syncTextareaHeight();
    const rafId = window.requestAnimationFrame(() => {
      syncTextareaHeightRef.current();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [syncTextareaHeight, activeEntityId, isCompactComposer]);

  // Re-sync height when returning to the WebView from native Android RemoteSessionActivity or background
  useEffect(() => {
    const handleReturnVisible = () => {
      if (document.visibilityState === "hidden") return;
      window.requestAnimationFrame(() => {
        syncTextareaHeightRef.current();
      });
    };
    document.addEventListener("visibilitychange", handleReturnVisible);
    window.addEventListener("focus", handleReturnVisible);
    return () => {
      document.removeEventListener("visibilitychange", handleReturnVisible);
      window.removeEventListener("focus", handleReturnVisible);
    };
  }, []);

  const stopRecordingResources = useCallback(() => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (nativeVoiceActiveRef.current) {
      nativeVoiceActiveRef.current = false;
      nativeVoiceContextRef.current = null;
      cancelAndroidNativeVoiceRecording();
    }
    const stream = mediaStreamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }, []);

  const cancelVoiceRecording = useCallback(() => {
    recordSessionSeqRef.current += 1;
    recordCanceledRef.current = true;
    requestingMicRef.current = false;
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // ignore stop errors
      }
    }
    stopRecordingResources();
    setRecording(false);
    setRecordElapsedMs(0);
  }, [stopRecordingResources]);

  const isActiveChatVisibleRef = useRef<boolean>(isActiveChatVisible);
  isActiveChatVisibleRef.current = isActiveChatVisible;
  const recordingRef = useRef<boolean>(recording);
  recordingRef.current = recording;
  const draftStickerRef = useRef<DraftStickerState | null>(draftSticker);
  draftStickerRef.current = draftSticker;
  const stickerPanelOpenRef = useRef<boolean>(stickerPanelOpen);
  stickerPanelOpenRef.current = stickerPanelOpen;
  const composerMoreOpenRef = useRef<boolean>(composerMoreOpen);
  composerMoreOpenRef.current = composerMoreOpen;
  const notifyMenuOpenRef = useRef<boolean>(notifyMenuOpen);
  notifyMenuOpenRef.current = notifyMenuOpen;
  const editingQuoteExcerptIdRef = useRef<string | null>(editingQuoteExcerptId);
  editingQuoteExcerptIdRef.current = editingQuoteExcerptId;
  const cancelVoiceRecordingRef = useRef(cancelVoiceRecording);
  cancelVoiceRecordingRef.current = cancelVoiceRecording;

  // Dismiss active recording / popovers / quote excerpt editor on outside pointer down or Esc
  useEffect(() => {
    if (
      !notifyMenuOpen &&
      !stickerPanelOpen &&
      !composerMoreOpen &&
      !recording &&
      !draftSticker &&
      !editingQuoteExcerptId
    ) {
      return;
    }
    if (stickerSaveModalState && !recording) return;
    const hasPopover = notifyMenuOpen || stickerPanelOpen || composerMoreOpen;
    const onPointerDown = (e: PointerEvent) => {
      if (!hasPopover) return;
      const target = e.target as Node | null;
      if (notifyMenuOpen && notifyMenuRef.current && target && !notifyMenuRef.current.contains(target)) {
        setNotifyMenuOpen(false);
      }
      if (
        stickerPanelOpen &&
        stickerPanelRef.current &&
        target &&
        !stickerPanelRef.current.contains(target) &&
        !(stickerButtonRef.current && stickerButtonRef.current.contains(target)) &&
        !(composerMoreRef.current && composerMoreRef.current.contains(target))
      ) {
        setStickerPanelOpen(false);
      }
      if (
        composerMoreOpen &&
        composerMoreRef.current &&
        target &&
        !composerMoreRef.current.contains(target) &&
        !(composerMoreButtonRef.current && composerMoreButtonRef.current.contains(target))
      ) {
        setComposerMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!isActiveChatVisible || e.defaultPrevented) return;
        if (recording || requestingMicRef.current) {
          if (hasCatLinkBackHandlerAbove(42)) return;
          e.preventDefault();
          e.stopPropagation();
          cancelVoiceRecording();
          return;
        }
        if (hasCatLinkBackHandlerAbove(18)) return;
        if (draftSticker) {
          e.preventDefault();
          e.stopPropagation();
          setDraftSticker(null);
          return;
        }
        if (hasPopover) {
          e.preventDefault();
          e.stopPropagation();
          setNotifyMenuOpen(false);
          setStickerPanelOpen(false);
          setComposerMoreOpen(false);
          return;
        }
        if (editingQuoteExcerptId) {
          e.preventDefault();
          e.stopPropagation();
          setEditingQuoteExcerptId(null);
        }
      }
    };
    if (hasPopover) {
      window.addEventListener("pointerdown", onPointerDown);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      if (hasPopover) {
        window.removeEventListener("pointerdown", onPointerDown);
      }
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    notifyMenuOpen,
    stickerPanelOpen,
    composerMoreOpen,
    recording,
    draftSticker,
    editingQuoteExcerptId,
    stickerSaveModalState,
    isActiveChatVisible,
    cancelVoiceRecording,
  ]);

  // High-priority back handler: cancel in-progress voice recording or pending mic request before leaving chat
  useEffect(() => {
    return registerCatLinkBackHandler(
      () => {
        if (!isActiveChatVisibleRef.current) return false;
        if (recordingRef.current || requestingMicRef.current) {
          cancelVoiceRecordingRef.current();
          return true;
        }
        return false;
      },
      42,
      () =>
        Boolean(
          isActiveChatVisibleRef.current && (recordingRef.current || requestingMicRef.current)
        )
    );
  }, []);

  // Exit multi-select automatically when switching conversations
  useEffect(() => {
    setMultiSelectMode(false);
    setSelectedMsgIds([]);
    setContextRefPreviewTarget(null);
  }, [activeEntityId]);

  // Increment recoveryEpoch whenever network reconnects or ANY desktop machine transitions offline -> online
  const onlineMachinesListKey = (machinePresence?.onlineMachines ?? []).join(",");
  useEffect(() => {
    const prev = prevRecoverySnapRef.current;
    const curMachines = new Set(machinePresence?.onlineMachines ?? []);
    let anyNewOnline = !prev.connected && connected;
    if (!anyNewOnline) {
      for (const m of curMachines) {
        if (!prev.machines.has(m)) {
          anyNewOnline = true;
          break;
        }
      }
    }
    prevRecoverySnapRef.current = { connected, machines: curMachines };
    if (anyNewOnline) {
      setRecoveryEpoch((e) => e + 1);
    }
  }, [connected, onlineMachinesListKey, machinePresence?.onlineMachines]);

  // Prune stale ghost msg_ids from multi-select when optimistic messages are replaced or evicted
  useEffect(() => {
    if (!multiSelectMode) return;
    setSelectedMsgIds((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(messages.map((m) => m.msg_id));
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [multiSelectMode, messages]);

  // Register Android back button & desktop Escape to exit multi-select before leaving chat
  useEffect(() => {
    return registerCatLinkBackHandler(
      () => {
        if (!isActiveChatVisibleRef.current || !multiSelectModeRef.current) return false;
        setMultiSelectMode(false);
        setSelectedMsgIds([]);
        return true;
      },
      24,
      () => Boolean(isActiveChatVisibleRef.current && multiSelectModeRef.current)
    );
  }, []);

  useEffect(() => {
    if (!multiSelectMode || !isActiveChatVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(24)) return;
      e.preventDefault();
      e.stopPropagation();
      setMultiSelectMode(false);
      setSelectedMsgIds([]);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [multiSelectMode, isActiveChatVisible]);

  // Layered back handler for in-chat transient overlays & quote excerpt editor
  useEffect(() => {
    return registerCatLinkBackHandler(
      () => {
        if (!isActiveChatVisibleRef.current) return false;
        if (draftStickerRef.current) {
          setDraftSticker(null);
          return true;
        }
        if (stickerPanelOpenRef.current) {
          setStickerPanelOpen(false);
          return true;
        }
        if (composerMoreOpenRef.current) {
          setComposerMoreOpen(false);
          return true;
        }
        if (notifyMenuOpenRef.current) {
          setNotifyMenuOpen(false);
          return true;
        }
        if (editingQuoteExcerptIdRef.current) {
          setEditingQuoteExcerptId(null);
          return true;
        }
        return false;
      },
      18,
      () =>
        Boolean(
          isActiveChatVisibleRef.current &&
            (draftStickerRef.current ||
              stickerPanelOpenRef.current ||
              composerMoreOpenRef.current ||
              notifyMenuOpenRef.current ||
              editingQuoteExcerptIdRef.current)
        )
    );
  }, []);

  // Cleanup on unmount: only revoke uncontrolled local previews (lifted App uploads survive tab switches)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!isUploadsControlledRef.current) {
        for (const list of Object.values(localUploadsByEntityRef.current)) {
          for (const u of list) {
            if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
          }
        }
      }
      recordSessionSeqRef.current += 1;
      recordCanceledRef.current = true;
      const rec = mediaRecorderRef.current;
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      stopRecordingResources();
      if (fileToastTimerRef.current !== null) {
        window.clearTimeout(fileToastTimerRef.current);
        fileToastTimerRef.current = null;
      }
      for (const timer of fileProgressTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      fileProgressTimersRef.current.clear();
    };
  }, [stopRecordingResources]);

  const msgMap = useMemo(() => {
    const m = new Map<string, CleanMessageView>();
    for (const msg of messages) m.set(msg.msg_id, msg);
    return m;
  }, [messages]);

  const { hasSubsequentReplyByMsgId, hasDirectReplyByMsgId } = useMemo(() => {
    const subsequentIds = new Set<string>();
    const directIds = new Set<string>();
    const isAggregatedInbox =
      activeEntityId === "owner:inbox" || entity?.kind === "inbox";
    if (isBoardEntity || isTransferEntity || isFriendChat || isAggregatedInbox) {
      return { hasSubsequentReplyByMsgId: subsequentIds, hasDirectReplyByMsgId: directIds };
    }
    let seenNonOwnerReply = false;
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const m = messages[idx];
      if (isOwnerMessage(m, ownerPeerId, selfUid)) {
        if (seenNonOwnerReply) {
          subsequentIds.add(m.msg_id);
        }
      } else {
        const isSystemEvent =
          m.origin_kind === "external_event" ||
          m.op === "system_control" ||
          m.op === "control";
        if (!isSystemEvent) {
          seenNonOwnerReply = true;
          if (typeof m.in_reply_to === "string" && m.in_reply_to.trim()) {
            directIds.add(m.in_reply_to.trim());
          }
        }
      }
    }
    return { hasSubsequentReplyByMsgId: subsequentIds, hasDirectReplyByMsgId: directIds };
  }, [activeEntityId, entity?.kind, isBoardEntity, isFriendChat, isTransferEntity, messages, ownerPeerId, selfUid]);

  // Measure floating bottom composer height dynamically so attachment strips / banners never cover messages
  useEffect(() => {
    const barEl = composerBarRef.current;
    const mainEl = chatMainRef.current;
    if (!barEl || !mainEl || typeof ResizeObserver === "undefined") return;
    const syncHeight = () => {
      const h = Math.max(88, Math.ceil(barEl.getBoundingClientRect().height + 12));
      mainEl.style.setProperty("--composer-h", `${h}px`);
      if (!userScrolledUpRef.current && (isNearBottomRef.current || Date.now() < stickyBottomUntilRef.current)) {
        const container = scrollContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      }
    };
    syncHeight();
    const ro = new ResizeObserver(() => syncHeight());
    ro.observe(barEl);
    return () => ro.disconnect();
  }, [entity?.entity_id]);

  // Follow async image decode / height expansion while anchored to bottom (unless user manually scrolled up)
  useEffect(() => {
    const flowEl = messageFlowRef.current;
    if (!flowEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!userScrolledUpRef.current && (isNearBottomRef.current || Date.now() < stickyBottomUntilRef.current)) {
        const container = scrollContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
          setShowScrollBottomBtn(false);
        }
      }
    });
    ro.observe(flowEl);
    return () => ro.disconnect();
  }, [entity?.entity_id]);

  // Live countdown ticker for burst-merge queue banner
  useEffect(() => {
    if (queuedBurstCount <= 0 || !queuedBurstDeadlineMs) {
      setBurstCountdownMs(0);
      return;
    }
    const update = () => {
      setBurstCountdownMs(Math.max(0, queuedBurstDeadlineMs - Date.now()));
    };
    update();
    const timer = window.setInterval(update, 200);
    return () => window.clearInterval(timer);
  }, [queuedBurstCount, queuedBurstDeadlineMs]);

  // Auto-snap to bottom on conversation enter, mobile re-entry, initial hydration, or newly appended message
  useEffect(() => {
    const curEntity = entity?.entity_id ?? null;
    const curLastId = messages.length > 0 ? messages[messages.length - 1].msg_id : null;
    const curCount = messages.length;
    const prev = prevScrollAnchorRef.current;

    const switchedEntity = curEntity !== prev.entityId;
    const becameVisible = Boolean(mobileVisibleKey && mobileVisibleKey !== prev.visibleKey);
    const initialHydrated = prev.msgCount === 0 && curCount > 0;
    const appendedNewMsg = Boolean(curLastId && curLastId !== prev.lastMsgId);

    const hasPendingJump = Boolean(
      (localJumpTarget && curEntity && localJumpTarget.entityId === curEntity) ||
        (jumpTarget && curEntity && jumpTarget.entityId === curEntity)
    );
    if (switchedEntity || becameVisible || initialHydrated) {
      if (hasPendingJump) {
        userScrolledUpRef.current = true;
        isNearBottomRef.current = false;
        stickyBottomUntilRef.current = 0;
        prevScrollAnchorRef.current = {
          entityId: curEntity,
          lastMsgId: curLastId,
          msgCount: curCount,
          visibleKey: mobileVisibleKey,
        };
        return;
      }
      userScrolledUpRef.current = false;
      stickyBottomUntilRef.current = Date.now() + 4500;
      scrollToBottom("auto");
      const t = window.setTimeout(() => {
        if (!userScrolledUpRef.current) scrollToBottom("auto");
      }, 80);
      prevScrollAnchorRef.current = {
        entityId: curEntity,
        lastMsgId: curLastId,
        msgCount: curCount,
        visibleKey: mobileVisibleKey,
      };
      return () => window.clearTimeout(t);
    }

    if (appendedNewMsg) {
      const lastMsg = messages[messages.length - 1];
      const isSelfSent = isOwnerMessage(lastMsg, ownerPeerId, selfUid);
      if (isNearBottomRef.current || isSelfSent) {
        scrollToBottom("smooth");
      }
    }

    prevScrollAnchorRef.current = {
      entityId: curEntity,
      lastMsgId: curLastId,
      msgCount: curCount,
      visibleKey: mobileVisibleKey,
    };
  }, [entity?.entity_id, jumpTarget, localJumpTarget, messages, mobileVisibleKey, ownerPeerId, scrollToBottom, selfUid]);

  // Keep latest message visible when Android IME keyboard opens (immune to transient layout height shrink race)
  useEffect(() => {
    if (!imeNonce) return;
    if (!userScrolledUpRef.current) {
      stickyBottomUntilRef.current = Math.max(stickyBottomUntilRef.current, Date.now() + 600);
      const t = window.setTimeout(() => {
        if (!userScrolledUpRef.current) scrollToBottom("smooth");
      }, 45);
      return () => window.clearTimeout(t);
    }
  }, [imeNonce, scrollToBottom]);

  // Smoothly scroll to bottom when live "thinking / typing / queued" bubble appears while already near bottom
  useEffect(() => {
    if (isTransferEntity || isFriendChat) return;
    const phase = presence?.phase;
    if (phase !== "thinking" && phase !== "typing" && phase !== "queued") return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceToBottom <= 180) {
      listEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [isFriendChat, isTransferEntity, presence?.phase, presence?.text, entity?.entity_id]);

  // Reset transient overlays when switching conversations (per-entity drafts/uploads/reply/refs/mentions/errors remain intact)
  useEffect(() => {
    setExpandedTrackMsgId(null);
    setLocalDoneBannerCollapsed(false);
    setNotifyMenuOpen(false);
    setStickerPanelOpen(false);
    setComposerMoreOpen(false);
    setActiveFileMenu(null);
    setPreviewFile(null);
    setLightboxState(null);
    setDraftSticker(null);
    setEditingQuoteExcerptId(null);
    setStickerSaveModalState(null);
    setBoardMemberProfileActor(null);
    setMentionTrigger(null);
    dismissedTriggerKeyRef.current = null;
    isComposingRef.current = false;
    cancelVoiceRecording();
  }, [entity?.entity_id, cancelVoiceRecording]);

  // Clear all transient overlays & modal back-stack hooks whenever off-screen ChatView leaves viewport
  useEffect(() => {
    if (!isActiveChatVisible) {
      if (recordingRef.current || requestingMicRef.current || nativeVoiceActiveRef.current) {
        cancelVoiceRecording();
      }
      setLightboxState(null);
      setActiveFileMenu(null);
      setPreviewFile(null);
      setMentionTrigger(null);
      setSlashTrigger(null);
      setEditingQuoteExcerptId(null);
      setDraftSticker(null);
      setNotifyMenuOpen(false);
      setStickerPanelOpen(false);
      setComposerMoreOpen(false);
      setPendingAvatarCrop(null);
      setStickerSaveModalState(null);
      setBoardMemberProfileActor(null);
    }
  }, [isActiveChatVisible, cancelVoiceRecording]);

  const showFileToast = useCallback(
    (text: string, tone: "info" | "success" | "error" = "info") => {
      const clean = text.trim();
      if (!clean || !mountedRef.current) return;
      setFileToast({ id: Date.now(), text: clean, tone });
      if (fileToastTimerRef.current !== null) {
        window.clearTimeout(fileToastTimerRef.current);
      }
      fileToastTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setFileToast(null);
        }
        fileToastTimerRef.current = null;
      }, 3000);
    },
    []
  );

  // Clear in-conversation quote jump & text highlight overlays when switching entities
  useEffect(() => {
    setLocalJumpTarget(null);
    setHighlightedExcerpt(null);
    setHighlightedMsgId(null);
    if (jumpRafRef.current !== null) {
      window.cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    if (jumpSettleTimerRef.current !== null) {
      window.clearTimeout(jumpSettleTimerRef.current);
      jumpSettleTimerRef.current = null;
    }
    if (highlightClearTimerRef.current !== null) {
      window.clearTimeout(highlightClearTimerRef.current);
      highlightClearTimerRef.current = null;
    }
    if (excerptHighlightClearTimerRef.current !== null) {
      window.clearTimeout(excerptHighlightClearTimerRef.current);
      excerptHighlightClearTimerRef.current = null;
    }
  }, [activeEntityId]);

  const handleJumpToQuoteTarget = useCallback(
    (req: { msgId?: string; quoteText?: string; sourceMsgId: string }) => {
      if (!activeEntityId) return;
      let targetMsgId = typeof req.msgId === "string" ? req.msgId.trim() : "";
      const cleanQuoteText = typeof req.quoteText === "string" ? req.quoteText.trim() : "";
      if (!targetMsgId && cleanQuoteText) {
        targetMsgId = findQuoteFallbackMessageId(messages, req.sourceMsgId, cleanQuoteText) || "";
      }
      if (!targetMsgId) {
        showFileToast("未在当前记录中找到对应原文", "info");
        return;
      }
      localJumpSeqRef.current += 1;
      setLocalJumpTarget({
        entityId: activeEntityId,
        msgId: targetMsgId,
        ...(cleanQuoteText ? { highlightText: cleanQuoteText } : {}),
        nonce: Date.now() * 1000 + (localJumpSeqRef.current % 1000),
      });
    },
    [activeEntityId, messages, showFileToast]
  );

  // Locate & highlight message (or exact quoted text band) when jumping from search or quote cards
  useEffect(() => {
    const activeTarget: {
      entityId: string;
      msgId: string;
      highlightText?: string;
      nonce: number;
      source: "local" | "external";
    } | null =
      localJumpTarget && activeEntityId && localJumpTarget.entityId === activeEntityId
        ? { ...localJumpTarget, source: "local" }
        : jumpTarget && activeEntityId && jumpTarget.entityId === activeEntityId
          ? { ...jumpTarget, source: "external" }
          : null;

    if (!activeTarget) return;
    const clearActiveTarget = () => {
      if (activeTarget.source === "local") {
        setLocalJumpTarget((cur) => (cur && cur.nonce === activeTarget.nonce ? null : cur));
      } else {
        onClearJumpTarget?.();
      }
    };

    const found = messages.some((m) => m.msg_id === activeTarget.msgId);
    if (found) {
      userScrolledUpRef.current = true;
      isNearBottomRef.current = false;
      stickyBottomUntilRef.current = 0;

      const targetMsgId = activeTarget.msgId;
      const targetNonce = activeTarget.nonce;
      const targetQuoteText = activeTarget.highlightText?.trim() || "";

      const findBubbleEl = (): HTMLElement | null => {
        const container = scrollContainerRef.current;
        if (!container) return null;
        const nodes = container.querySelectorAll<HTMLElement>("[data-msg-id]");
        for (const el of nodes) {
          if (el.getAttribute("data-msg-id") === targetMsgId && el.hasAttribute("data-msg-quote-root") === false) {
            return el;
          }
        }
        for (const el of nodes) {
          if (el.getAttribute("data-msg-id") === targetMsgId) {
            return el;
          }
        }
        return null;
      };

      const triggerBubblePulse = () => {
        bubblePulseNonceRef.current += 1;
        const pulseNonce = bubblePulseNonceRef.current;
        setHighlightedExcerpt(null);
        setHighlightedMsgId(null);
        window.requestAnimationFrame(() => {
          if (bubblePulseNonceRef.current !== pulseNonce) return;
          setHighlightedMsgId(targetMsgId);
        });
        if (highlightClearTimerRef.current !== null) {
          window.clearTimeout(highlightClearTimerRef.current);
        }
        highlightClearTimerRef.current = window.setTimeout(() => {
          if (bubblePulseNonceRef.current === pulseNonce) {
            setHighlightedMsgId((cur) => (cur === targetMsgId ? null : cur));
          }
          highlightClearTimerRef.current = null;
        }, 2400);
      };

      if (jumpRafRef.current !== null) {
        window.cancelAnimationFrame(jumpRafRef.current);
        jumpRafRef.current = null;
      }
      if (jumpSettleTimerRef.current !== null) {
        window.clearTimeout(jumpSettleTimerRef.current);
        jumpSettleTimerRef.current = null;
      }

      jumpRafRef.current = window.requestAnimationFrame(() => {
        jumpRafRef.current = null;
        const container = scrollContainerRef.current;
        const bubbleEl = findBubbleEl();
        if (!container || !bubbleEl) return;

        if (targetQuoteText) {
          const measured = measureQuoteHighlightInBubble(bubbleEl, targetQuoteText, container);
          if (measured && measured.rects.length > 0) {
            container.scrollTo({ top: measured.targetScrollTop, behavior: "smooth" });
            setHighlightedMsgId(null);
            setHighlightedExcerpt({
              msgId: targetMsgId,
              nonce: targetNonce,
              rects: measured.rects,
            });
            if (excerptHighlightClearTimerRef.current !== null) {
              window.clearTimeout(excerptHighlightClearTimerRef.current);
            }
            excerptHighlightClearTimerRef.current = window.setTimeout(() => {
              setHighlightedExcerpt((cur) => (cur && cur.nonce === targetNonce ? null : cur));
              excerptHighlightClearTimerRef.current = null;
            }, 2300);

            jumpSettleTimerRef.current = window.setTimeout(() => {
              jumpSettleTimerRef.current = null;
              const latestContainer = scrollContainerRef.current;
              const latestBubble = findBubbleEl();
              if (!latestContainer || !latestBubble) return;
              const remeasured = measureQuoteHighlightInBubble(
                latestBubble,
                targetQuoteText,
                latestContainer
              );
              if (remeasured && remeasured.rects.length > 0) {
                setHighlightedExcerpt((cur) =>
                  cur && cur.nonce === targetNonce
                    ? { ...cur, rects: remeasured.rects }
                    : cur
                );
              }
            }, 150);
            return;
          }
        }

        // Whole-message jump (or fallback when quoted snippet is inside collapsed/non-text content)
        bubbleEl.scrollIntoView({ behavior: "smooth", block: "center" });
        jumpSettleTimerRef.current = window.setTimeout(() => {
          jumpSettleTimerRef.current = null;
          const latestBubble = findBubbleEl();
          latestBubble?.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 120);
        triggerBubblePulse();
      });

      clearActiveTarget();
      return;
    }

    if (hasMoreHistory && !loadingMore) {
      if (jumpLoadAttemptsRef.current.nonce !== activeTarget.nonce) {
        jumpLoadAttemptsRef.current = { nonce: activeTarget.nonce, count: 0 };
      }
      if (jumpLoadAttemptsRef.current.count < 4) {
        jumpLoadAttemptsRef.current.count += 1;
        onLoadMore();
      } else {
        clearActiveTarget();
        showFileToast("该条历史记录较早，可继续向上翻页查看", "info");
      }
    } else if (!hasMoreHistory && !loadingMore && messages.length > 0) {
      // Target message not present even after loading available history: clear stale target cleanly
      clearActiveTarget();
      if (activeTarget.source === "local") {
        showFileToast("未在当前记录中找到对应原文", "info");
      }
    }
  }, [activeEntityId, hasMoreHistory, jumpTarget, loadingMore, localJumpTarget, messages, onClearJumpTarget, onLoadMore, showFileToast]);

  useEffect(() => {
    return () => {
      if (jumpRafRef.current !== null) {
        window.cancelAnimationFrame(jumpRafRef.current);
      }
      if (jumpSettleTimerRef.current !== null) {
        window.clearTimeout(jumpSettleTimerRef.current);
      }
      if (highlightClearTimerRef.current !== null) {
        window.clearTimeout(highlightClearTimerRef.current);
      }
      if (excerptHighlightClearTimerRef.current !== null) {
        window.clearTimeout(excerptHighlightClearTimerRef.current);
      }
    };
  }, []);

  // Re-expand local fallback done banner whenever a fresh done_no_reply event arrives
  useEffect(() => {
    if (!isTransferEntity && !isFriendChat && presence?.phase === "done_no_reply") {
      setLocalDoneBannerCollapsed(false);
    }
  }, [isFriendChat, isTransferEntity, presence?.phase, presence?.updated_at_ms, presence?.text]);

  const refreshTransferItems = useCallback(async () => {
    if (!onFetchTransferItems) return;
    setLoadingTransfer(true);
    try {
      const items = await onFetchTransferItems();
      if (mountedRef.current) {
        setTransferItems(Array.isArray(items) ? items : []);
      }
    } catch {
      // keep existing cached list on transient error
    } finally {
      if (mountedRef.current) {
        setLoadingTransfer(false);
      }
    }
  }, [onFetchTransferItems]);

  const mentionPickerOpen = mentionTrigger !== null;
  const mentionPickerOpenRef = useRef(mentionPickerOpen);
  mentionPickerOpenRef.current = mentionPickerOpen;
  const transferItemsCountRef = useRef(transferItems.length);
  transferItemsCountRef.current = transferItems.length;
  const lastHandledTransferSyncRef = useRef(transferSyncVersion);

  // Refresh cached transfer items ONLY when transferSyncVersion actually increments
  useEffect(() => {
    if (transferSyncVersion <= lastHandledTransferSyncRef.current) return;
    lastHandledTransferSyncRef.current = transferSyncVersion;
    if (!mentionPickerOpenRef.current && transferItemsCountRef.current === 0) return;
    void refreshTransferItems();
  }, [transferSyncVersion, refreshTransferItems]);

  // Lazily fetch transfer items & board members whenever mention/context picker opens
  useEffect(() => {
    if (!mentionPickerOpen) return;
    void refreshTransferItems();

    const coords = parseBoardCoords(entity);
    if (!coords || !entity || !onFetchBoardMembers) return;
    const targetId = entity.entity_id;
    let cancelled = false;
    setLoadingBoardMembers(true);
    void onFetchBoardMembers(coords.machineId, coords.boardId)
      .then((members) => {
        if (cancelled || !mountedRef.current) return;
        setBoardMembersByEntity((prev) => ({
          ...prev,
          [targetId]: Array.isArray(members) ? members : [],
        }));
      })
      .catch(() => {
        // fallback handled smoothly inside MentionContextPicker
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setLoadingBoardMembers(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [entity, mentionPickerOpen, onFetchBoardMembers, refreshTransferItems]);

  const activeBoardMembers = useMemo(() => {
    if (!entity || entity.kind !== "board") return [];
    const fetched = boardMembersByEntity[entity.entity_id] || [];
    const staticMembers = entity.members || [];
    if (fetched.length === 0) return staticMembers;
    if (staticMembers.length === 0) return fetched;
    const merged: BoardMemberInfo[] = [...fetched];
    const seen = new Set(
      fetched.map((m) => (m.alias || m.member_id || m.title).trim().toLowerCase())
    );
    for (const sm of staticMembers) {
      const key = (sm.alias || sm.member_id || sm.title).trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(sm);
      }
    }
    return merged;
  }, [boardMembersByEntity, entity]);

  const closeMentionPicker = useCallback(() => {
    setMentionTrigger((prev) => {
      if (prev && prev.mode === "inline" && activeEntityId) {
        dismissedTriggerKeyRef.current = `${activeEntityId}:${prev.startIndex}:${prev.triggerChar}`;
      }
      return null;
    });
  }, [activeEntityId]);

  const closeSlashPicker = useCallback(() => {
    setSlashTrigger((prev) => {
      if (prev && activeEntityId) {
        dismissedSlashKeyRef.current = `${activeEntityId}:${prev.startIndex}`;
      }
      return null;
    });
  }, [activeEntityId]);

  useEffect(() => {
    setSlashTrigger(null);
    setStoppingGeneration(false);
    setDeliveryMode("interrupt");
    dismissedSlashKeyRef.current = null;
  }, [activeEntityId]);

  const filteredSlashCommands = useMemo(() => {
    if (!slashTrigger || isTransferEntity || isFriendChat) return [];
    const hostTag = normalizeHostTagForSlash(entity?.host);
    return mergeAndFilterSlashCommands({
      remoteCommands: slashCommands,
      hostTag,
      customCommands: customSlashCommands,
      query: slashTrigger.query,
    });
  }, [customSlashCommands, entity?.host, isFriendChat, isTransferEntity, slashCommands, slashTrigger]);

  const slashPickerOpen = Boolean(
    slashTrigger &&
      !isTransferEntity &&
      !isFriendChat &&
      (!isBoardEntity || (slashCommands && slashCommands.length > 0)) &&
      (filteredSlashCommands.length > 0 || loadingSlashCommands || slashTrigger.query.length > 0)
  );

  const handleSelectSlashCommand = useCallback(
    (item: SlashCommandItem) => {
      if (!activeEntityId) return;
      const trig = slashTrigger;
      const currentDraft = draftByEntity[activeEntityId] || "";
      const hasPendingExtras =
        (uploadsByEntityRef.current[activeEntityId]?.length || 0) > 0 ||
        (contextRefsByEntityRef.current[activeEntityId]?.length || 0) > 0 ||
        (mentionsByEntityRef.current[activeEntityId]?.length || 0) > 0 ||
        (quoteExcerptsByEntityRef.current[activeEntityId]?.length || 0) > 0;
      const remainingOutsideTrigger = trig
        ? `${currentDraft.slice(0, Math.max(0, trig.startIndex))}${currentDraft.slice(Math.min(currentDraft.length, trig.endIndex))}`.trim()
        : currentDraft.trim();

      dismissedSlashKeyRef.current = null;
      setSlashTrigger(null);

      // Honor `submit_immediately` only when no extra draft prose/attachments are pending
      if (item.submit_immediately && !remainingOutsideTrigger && !hasPendingExtras && !submittingEntitiesRef.current.has(activeEntityId)) {
        updateDraftForEntity(activeEntityId, "");
        void onSendMessage({
          target_entity_id: activeEntityId,
          body: item.command,
          in_reply_to: null,
          file_ids: [],
          bundle_ref: null,
        }).catch((err) => {
          if (mountedRef.current) {
            updateDraftForEntity(activeEntityId, `${item.command} `);
            setEntityErrorTip(
              activeEntityId,
              err instanceof Error ? err.message : "指令发送失败"
            );
          }
        });
        return;
      }

      const replacement = `${item.command} `;
      if (trig) {
        updateDraftForEntity(activeEntityId, (prev) => {
          if (trig.startIndex < 0 || trig.endIndex > prev.length) return replacement;
          return `${prev.slice(0, trig.startIndex)}${replacement}${prev.slice(trig.endIndex)}`;
        });
        const nextPos = trig.startIndex + replacement.length;
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextPos, nextPos);
          }
        });
      } else {
        updateDraftForEntity(activeEntityId, (prev) => `${prev}${replacement}`);
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      }
    },
    [activeEntityId, draftByEntity, onSendMessage, setEntityErrorTip, slashTrigger, updateDraftForEntity]
  );

  const syncInlineMentionFromTextarea = useCallback(
    (value: string, cursorPos: number) => {
      if (!activeEntityId) return;
      // Never pop AI slash command picker or cross-conversation @/# context picker inside a human friend chat
      if (isFriendChat) {
        dismissedSlashKeyRef.current = null;
        dismissedTriggerKeyRef.current = null;
        setSlashTrigger(null);
        setMentionTrigger(null);
        return;
      }
      const detectedSlash = !isTransferEntity ? detectSlashTrigger(value, cursorPos) : null;
      if (detectedSlash) {
        const slashAnchor = `${activeEntityId}:${detectedSlash.startIndex}`;
        if (dismissedSlashKeyRef.current !== slashAnchor) {
          setMentionTrigger(null);
          setStickerPanelOpen(false);
          setComposerMoreOpen(false);
          setSlashTrigger(detectedSlash);
          return;
        }
      } else {
        dismissedSlashKeyRef.current = null;
        setSlashTrigger(null);
      }

      const detected = detectMentionTrigger(value, cursorPos);
      if (!detected) {
        dismissedTriggerKeyRef.current = null;
        setMentionTrigger((prev) => (prev?.mode === "inline" ? null : prev));
        return;
      }
      const anchorKey = `${activeEntityId}:${detected.startIndex}:${detected.triggerChar}`;
      if (dismissedTriggerKeyRef.current === anchorKey) return;
      setStickerPanelOpen(false);
      setComposerMoreOpen(false);
      setSlashTrigger(null);
      setMentionTrigger({
        mode: "inline",
        triggerChar: detected.triggerChar,
        query: detected.query,
        startIndex: detected.startIndex,
        endIndex: detected.endIndex,
      });
    },
    [activeEntityId, isFriendChat, isTransferEntity]
  );

  const handleAddMention = useCallback(
    (alias: string, label: string) => {
      if (!activeEntityId) return;
      const cleanAlias = alias.trim().replace(/^@+/, "");
      const cleanLabel = (label || cleanAlias).trim();
      if (!cleanAlias) return;

      updateMentionsForEntity(activeEntityId, (list) => {
        if (list.some((m) => m.alias.toLowerCase() === cleanAlias.toLowerCase())) {
          return list;
        }
        return [...list, { alias: cleanAlias, label: cleanLabel }];
      });

      if (mentionTrigger && mentionTrigger.mode === "inline") {
        const { startIndex, endIndex } = mentionTrigger;
        const displayHandle =
          cleanAlias.toLowerCase() === "all"
            ? "全体成员"
            : cleanLabel && !cleanLabel.startsWith("[") && !cleanLabel.startsWith("conv:")
              ? cleanLabel
              : cleanAlias;
        const replacement = `@${displayHandle} `;
        updateDraftForEntity(activeEntityId, (prev) => {
          if (startIndex < 0 || endIndex > prev.length) return prev;
          return `${prev.slice(0, startIndex)}${replacement}${prev.slice(endIndex)}`;
        });
        const nextPos = startIndex + replacement.length;
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextPos, nextPos);
          }
        });
      } else {
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      }
      dismissedTriggerKeyRef.current = null;
      setMentionTrigger(null);
    },
    [activeEntityId, mentionTrigger, updateDraftForEntity, updateMentionsForEntity]
  );

  const handleAddContextRef = useCallback(
    (ref: ContextReference) => {
      if (!activeEntityId || isFriendChat) return;
      const withId: ContextReference = ref.id
        ? ref
        : { ...ref, id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
      const sig = computeContextRefSignature(withId);

      updateContextRefsForEntity(activeEntityId, (list) => {
        if (list.some((item) => computeContextRefSignature(item) === sig)) {
          return list;
        }
        return [...list, withId];
      });

      // Remove temporary inline "@query" or "#query" token once converted into structured chip
      if (mentionTrigger && mentionTrigger.mode === "inline") {
        const { startIndex, endIndex } = mentionTrigger;
        updateDraftForEntity(activeEntityId, (prev) => {
          if (startIndex < 0 || endIndex > prev.length) return prev;
          return `${prev.slice(0, startIndex)}${prev.slice(endIndex)}`;
        });
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(startIndex, startIndex);
          }
        });
      } else {
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      }
      dismissedTriggerKeyRef.current = null;
      setMentionTrigger(null);
    },
    [activeEntityId, isFriendChat, mentionTrigger, updateContextRefsForEntity, updateDraftForEntity]
  );

  const removeSelectedMention = (targetEntityId: string, alias: string) => {
    updateMentionsForEntity(targetEntityId, (list) => list.filter((m) => m.alias !== alias));
  };

  const removeSelectedContextRef = (targetEntityId: string, refIdOrIdx: string) => {
    updateContextRefsForEntity(targetEntityId, (list) =>
      list.filter((r, i) => (r.id || String(i)) !== refIdOrIdx)
    );
  };

  const removeItemFromSelectedContextRef = useCallback(
    (
      targetEntityId: string,
      refIdOrIdx: string,
      itemId: string,
      fallbackItemHint?: ContextRefPreviewTarget["items"][number]
    ) => {
      let nextModalTitle: string | null = null;
      updateContextRefsForEntity(targetEntityId, (list) => {
        const next: ContextReference[] = [];
        list.forEach((r, idx) => {
          const key = r.id || String(idx);
          if (key !== refIdOrIdx) {
            next.push(r);
            return;
          }
          const curItems = Array.isArray(r.preview_items) ? r.preview_items : [];
          const removed =
            curItems.find((it) => it.id === itemId) ?? fallbackItemHint;
          const removedFileId = removed?.file_id?.trim() || undefined;
          const removedMsgId = removed?.msg_id?.trim() || undefined;

          // Diff against existing protocol ID arrays first so hydrated/legacy refs without preview_items
          // never wipe unrelated IDs when removing one item.
          const nextFileIdsRaw = Array.isArray(r.file_ids)
            ? removedFileId
              ? r.file_ids.filter((fid) => fid !== removedFileId)
              : [...r.file_ids]
            : [];
          const nextMsgIdsRaw = Array.isArray(r.message_ids)
            ? removedMsgId
              ? r.message_ids.filter((mid) => mid !== removedMsgId)
              : [...r.message_ids]
            : [];

          // If removing a message card in conv/friend ref, atomically remove all preview items of that msg_id
          const remainingPreviewItems = curItems.filter((it) => {
            if (it.id === itemId) return false;
            if (r.kind !== "transfer" && removedMsgId && it.msg_id === removedMsgId) {
              return false;
            }
            return true;
          });

          const totalRemainingProtocolCount =
            nextFileIdsRaw.length + nextMsgIdsRaw.length;
          const hasAnyRemaining =
            totalRemainingProtocolCount > 0 || remainingPreviewItems.length > 0;
          if (!hasAnyRemaining) {
            return; // drop the whole ref when last item is removed
          }

          const firstRem = remainingPreviewItems[0];
          const remainingTransferCount = Math.max(
            remainingPreviewItems.length,
            totalRemainingProtocolCount
          );
          const updatedLabel =
            r.kind === "transfer"
              ? remainingTransferCount === 1
                ? firstRem
                  ? firstRem.kind === "text"
                    ? firstRem.text?.slice(0, 28) || firstRem.name || "文本备忘"
                    : firstRem.name || "传输助手条目"
                  : "已选 1 项"
                : firstRem
                  ? `${firstRem.kind === "text" ? firstRem.text?.slice(0, 16) || "备忘" : firstRem.name || "文件"} 等 ${remainingTransferCount} 项`
                  : `已选 ${remainingTransferCount} 项`
              : nextMsgIdsRaw.length > 0
                ? `${r.title || "对话"} · 指定 ${nextMsgIdsRaw.length} 条消息`
                : r.label;
          const updatedPreview = remainingPreviewItems
            .map(
              (it) =>
                (it.kind === "text" || it.kind === "message"
                  ? it.text?.slice(0, 24)
                  : it.name) || "条目"
            )
            .slice(0, 4)
            .join("、");

          const updatedRef: ContextReference = {
            ...r,
            file_ids: nextFileIdsRaw.length > 0 ? nextFileIdsRaw : undefined,
            message_ids: nextMsgIdsRaw.length > 0 ? nextMsgIdsRaw : undefined,
            label: updatedLabel,
            preview: updatedPreview || r.preview,
            ...(remainingPreviewItems.length > 0
              ? { preview_items: remainingPreviewItems }
              : { preview_items: undefined }),
          };
          const newCaption = formatContextChipCaption(updatedRef);
          nextModalTitle =
            r.kind === "transfer" ? newCaption : updatedRef.title || newCaption;
          next.push(updatedRef);
        });
        return next;
      });

      setContextRefPreviewTarget((prev) => {
        if (!prev || prev.refId !== refIdOrIdx) return prev;
        const removedInModal = prev.items.find((it) => it.id === itemId);
        const remaining = prev.items.filter((it) => {
          if (it.id === itemId) return false;
          if (prev.kind !== "transfer" && removedInModal?.msg_id && it.msg_id === removedInModal.msg_id) {
            return false;
          }
          return true;
        });
        if (remaining.length === 0) return null;
        return {
          ...prev,
          ...(nextModalTitle ? { title: nextModalTitle } : {}),
          items: remaining,
        };
      });
    },
    [updateContextRefsForEntity]
  );

  const openContextRefPreview = useCallback(
    (ref: ContextReference, refKey: string) => {
      const caption = formatContextChipCaption(ref);
      const isRoundBasedRef =
        typeof ref.recent_rounds === "number" &&
        (!ref.file_ids || ref.file_ids.length === 0) &&
        (!ref.message_ids || ref.message_ids.length === 0);
      let items = Array.isArray(ref.preview_items) ? [...ref.preview_items] : [];
      // Backfill preview items from live transferItems if an older/hydrated transfer ref lacks preview_items
      if (items.length === 0 && ref.kind === "transfer" && transferItems.length > 0) {
        const fidSet = new Set(ref.file_ids || []);
        const midSet = new Set(ref.message_ids || []);
        const matched = transferItems.filter(
          (it) => (it.file_id && fidSet.has(it.file_id)) || (it.msg_id && midSet.has(it.msg_id))
        );
        items = matched.map((it) => ({
          id: it.item_id,
          kind: it.kind,
          name: it.name || (it.kind === "text" ? "备忘文本" : "传输助手条目"),
          text: it.body_preview?.trim() || undefined,
          bytes: it.bytes,
          file_id: it.file_id,
          msg_id: it.msg_id,
          thumb_url:
            it.kind === "image"
              ? it.thumb_url || (it.file_id ? `/api/v1/files/${encodeURIComponent(it.file_id)}?variant=thumb` : undefined)
              : undefined,
          full_url:
            it.kind === "image" && it.file_id
              ? `/api/v1/files/${encodeURIComponent(it.file_id)}`
              : undefined,
          created_at_ms: it.created_at_ms,
        }));
      }
      // Never synthesize a removable fake summary card for round-based refs (recent_rounds)
      // so the clean emptyHint explaining round count is shown instead of hijacking it with last_preview.
      if (items.length === 0 && !isRoundBasedRef && ref.preview) {
        items = [
          {
            id: `summary_${refKey}`,
            kind: ref.kind === "transfer" ? "text" : "message",
            name: ref.title || caption,
            text: ref.preview,
          },
        ];
      }
      const badge =
        ref.kind === "transfer"
          ? "文件传输助手"
          : ref.kind === "friend"
            ? "仅 AI 只读参考"
            : "跨窗口引用";
      const emptyHint =
        typeof ref.recent_rounds === "number"
          ? ref.recent_rounds === 0
            ? `仅附带「${ref.title || caption}」的坐标名片（不含聊天正文），便于对方跨机检索。`
            : `发送时将自动附带「${ref.title || caption}」最近 ${ref.recent_rounds} 轮纯净对话上下文。`
          : "已选中该引用条目，发送时将一并附带。";

      setContextRefPreviewTarget({
        refId: refKey,
        kind: ref.kind,
        title: ref.kind === "transfer" ? caption : ref.title || caption,
        subtitle:
          ref.kind === "conversation"
            ? [
                ref.machine_id ? formatMachineName(ref.machine_id) : "",
                ref.host ? formatHostName(ref.host) : "",
                ref.workspace || "",
              ]
                .filter(Boolean)
                .join(" · ") || undefined
            : undefined,
        badge,
        items,
        emptyHint,
      });
    },
    [transferItems]
  );

  const handleStartMultiSelect = useCallback((msg: CleanMessageView) => {
    setStickerPanelOpen(false);
    setComposerMoreOpen(false);
    setNotifyMenuOpen(false);
    setMentionTrigger(null);
    setSlashTrigger(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
    setMultiSelectMode(true);
    setSelectedMsgIds([msg.msg_id]);
  }, []);

  const handleToggleMultiSelect = useCallback(
    (msg: CleanMessageView) => {
      setSelectedMsgIds((prev) => {
        if (prev.includes(msg.msg_id)) {
          return prev.filter((id) => id !== msg.msg_id);
        }
        if (prev.length >= MAX_MULTI_SELECT_MESSAGES) {
          showFileToast(`单次最多选择 ${MAX_MULTI_SELECT_MESSAGES} 条消息`, "info");
          return prev;
        }
        return [...prev, msg.msg_id];
      });
    },
    [showFileToast]
  );

  const handleExitMultiSelect = useCallback(() => {
    setMultiSelectMode(false);
    setSelectedMsgIds([]);
  }, []);

  const handleAvatarPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entity) return;
    const titleAtPick = displayTitle.trim() || entity.title;
    setPendingAvatarCrop({
      file,
      targetEntityId: entity.entity_id,
      targetTitle: titleAtPick,
    });
  };

  const handleFilesSelected = async (files: FileList | File[] | null) => {
    const targetEntityId = entity?.entity_id;
    if (!targetEntityId || !files || files.length === 0) return;
    const isTransferTarget =
      targetEntityId === TRANSFER_ENTITY_ID || entity?.kind === "transfer";
    const isTargetFriend = isFriendEntity(entity) || isRoomEntity(entity);
    const effectiveMaxBytes = isTargetFriend
      ? FRIEND_MAX_UPLOAD_BYTES
      : Math.max(FRIEND_MAX_UPLOAD_BYTES, maxChunkedUploadBytes);
    const uploadOptions = isTransferTarget ? { scope: "transfer" as const } : undefined;
    const fileList = Array.from(files);

    const oversized = fileList.filter((f) => f.size > effectiveMaxBytes);
    const sizeValidFiles = fileList.filter((f) => f.size <= effectiveMaxBytes);
    const MAX_ATTACHMENTS_PER_MESSAGE = 32;
    const existingUploadCount = (uploadsByEntityRef.current[targetEntityId] || []).length;
    const remainingSlots = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - existingUploadCount);
    const overflowCount = Math.max(0, sizeValidFiles.length - remainingSlots);
    const validFiles = overflowCount > 0 ? sizeValidFiles.slice(0, remainingSlots) : sizeValidFiles;

    const tipParts: string[] = [];
    if (oversized.length > 0) {
      const previewNames = oversized
        .slice(0, 2)
        .map((f) => `${f.name} (${formatBytes(f.size)})`)
        .join("、");
      tipParts.push(
        isTargetFriend
          ? `好友端到端加密单文件上限 32 MiB，已跳过超大文件：${previewNames}${
              oversized.length > 2 ? ` 等 ${oversized.length} 个` : ""
            }`
          : `单个文件上限 ${formatBytes(effectiveMaxBytes)}，已跳过超大文件：${previewNames}${
              oversized.length > 2 ? ` 等 ${oversized.length} 个` : ""
            }`
      );
    }
    if (overflowCount > 0) {
      tipParts.push(
        remainingSlots <= 0
          ? `单条消息最多发送 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，已达上限`
          : `单条消息最多发送 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，已自动保留前 ${remainingSlots} 个`
      );
    }
    setEntityErrorTip(targetEntityId, tipParts.length > 0 ? tipParts.join("；") : null);
    if (validFiles.length === 0) return;

    if (onQueueUploadFiles) {
      try {
        await onQueueUploadFiles(targetEntityId, validFiles, uploadOptions);
      } catch (err) {
        if (mountedRef.current) {
          setEntityErrorTip(targetEntityId, err instanceof Error ? err.message : "附件上传失败");
        }
      }
      return;
    }

    const deferredLargeFiles = !isTargetFriend
      ? validFiles.filter((f) => f.size > CHUNKED_UPLOAD_THRESHOLD_BYTES)
      : [];
    const localDraftItems: PendingUpload[] = validFiles.map((file) => {
      const isPreviewableImage =
        (file.type.toLowerCase().startsWith("image/") && !file.type.toLowerCase().includes("svg")) ||
        CHAT_IMAGE_EXT_RE.test(file.name || "");
      const previewUrl = isPreviewableImage ? URL.createObjectURL(file) : undefined;
      return {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || "attachment.bin",
        bytes: file.size,
        file_id: "",
        mime_type: file.type || "application/octet-stream",
        previewUrl,
        localFile: file,
        ...(deferredLargeFiles.includes(file) ? { deferredLocalFile: file } : {}),
      };
    });
    setLocalUploadsByEntity((prev) => ({
      ...prev,
      [targetEntityId]: [...(prev[targetEntityId] || []), ...localDraftItems],
    }));
  };

  const removePendingUpload = (targetEntityId: string, id: string) => {
    if (onRemovePendingUpload) {
      onRemovePendingUpload(targetEntityId, id);
      return;
    }
    const target = (localUploadsByEntityRef.current[targetEntityId] || []).find((u) => u.id === id);
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    setLocalUploadsByEntity((prev) => {
      const list = prev[targetEntityId] || [];
      const remaining = list.filter((u) => u.id !== id);
      if (remaining.length === 0) {
        const copy = { ...prev };
        delete copy[targetEntityId];
        return copy;
      }
      return { ...prev, [targetEntityId]: remaining };
    });
  };

  const handleSubmit = async () => {
    if (!entity) return;
    const targetEntityId = entity.entity_id;
    const isTargetFriend = isFriendEntity(entity) || isRoomEntity(entity);
    if (isFriendEntity(entity) && entity.blocked) {
      setEntityErrorTip(targetEntityId, "你已拉黑该好友，解除拉黑后可恢复聊天");
      return;
    }
    if (submittingEntitiesRef.current.has(targetEntityId)) return;
    const currentDraft = draftByEntity[targetEntityId] || "";
    const text = currentDraft.trim();
    const submittedUploads = [...(uploadsByEntityRef.current[targetEntityId] || [])];
    // Security boundary: never attach internal AI conversation context_refs or board mentions to external human friend messages
    const submittedMentions = isTargetFriend
      ? []
      : [...(mentionsByEntityRef.current[targetEntityId] || [])];
    const submittedContextRefs = isTargetFriend
      ? []
      : [...(contextRefsByEntityRef.current[targetEntityId] || [])];
    const submittedQuoteExcerpts = (quoteExcerptsByEntityRef.current[targetEntityId] || []).map(
      (q) => {
        const cleanComment = normalizeQuoteCommentText(q.comment);
        if (cleanComment) {
          return { ...q, comment: cleanComment };
        }
        const copy = { ...q };
        delete copy.comment;
        return copy;
      }
    );
    if (
      !text &&
      submittedUploads.length === 0 &&
      submittedContextRefs.length === 0 &&
      submittedMentions.length === 0 &&
      submittedQuoteExcerpts.length === 0
    ) {
      return;
    }

    submittingEntitiesRef.current.add(targetEntityId);
    setSubmittingByEntity((prev) =>
      prev[targetEntityId] ? prev : { ...prev, [targetEntityId]: true }
    );
    const submittedReplyTarget = replyTargetByEntityRef.current[targetEntityId] ?? null;
    const submittedReplyId = submittedReplyTarget?.msg_id ?? null;
    const effectiveReplyId = submittedReplyId ?? submittedQuoteExcerpts[0]?.msg_id ?? null;
    const submittedUploadIds = new Set(submittedUploads.map((u) => u.id));
    const submittedMentionAliases = new Set(submittedMentions.map((m) => m.alias));
    const submittedRefIds = new Set(submittedContextRefs.map((r, i) => r.id || String(i)));
    const submittedQuoteExcerptIds = new Set(submittedQuoteExcerpts.map((q) => q.id));
    const fileIds = submittedUploads.map((u) => u.file_id).filter(Boolean);
    const mentionAliases = submittedMentions.map((m) => m.alias);

    const resolveReplyTargetSenderLabel = (target: CleanMessageView): string => {
      if (isOwnerMessage(target, ownerPeerId, selfUid)) {
        return ownerDisplayName;
      }
      if (isBoardEntity) {
        return (
          resolveBoardPostAuthor(target, activeBoardMembers, {
            entities: allEntities,
            personalization: personalization || {
              entity_aliases: {},
              resolved_titles: {},
              entity_avatars: {},
              owner_display_name: ownerDisplayName,
              owner_avatar_data_url: ownerAvatarDataUrl,
            },
            ownerPeerId,
          }).displayName ||
          resolveSafeMessageSenderTitle(target, resolvedTitle, entity.conversation_id)
        );
      }
      return resolveSafeMessageSenderTitle(target, resolvedTitle, entity.conversation_id);
    };

    const quotePrefix = formatQuoteExcerptsPrefix(submittedQuoteExcerpts);
    // Prepend explicit full-message summary when:
    // 1. Both a full-message replyTarget and partial excerpts from another message are attached
    //    (backend skips auto-prepending when body already starts with "> "), OR
    // 2. Posting to a collaboration board (board posts carry quote context inside body markdown).
    let fullReplyPrefix = "";
    const replyTargetIsOwner = submittedReplyTarget
      ? isOwnerMessage(submittedReplyTarget, ownerPeerId, selfUid)
      : false;
    const replyTargetSenderLabel = submittedReplyTarget
      ? resolveReplyTargetSenderLabel(submittedReplyTarget)
      : "";
    if (
      submittedReplyTarget &&
      (submittedQuoteExcerpts.length > 0 || isBoardEntity) &&
      !submittedQuoteExcerpts.some((q) => q.msg_id === submittedReplyTarget.msg_id)
    ) {
      const safeTargetBody =
        typeof submittedReplyTarget.body === "string" ? submittedReplyTarget.body.trim() : "";
      const replySnippet = (
        safeTargetBody ||
        deriveLastMessagePreview(submittedReplyTarget) ||
        "[附件]"
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 140);
      const floorTag =
        isBoardEntity &&
        typeof submittedReplyTarget.floor_number === "number" &&
        submittedReplyTarget.floor_number > 0
          ? ` #${submittedReplyTarget.floor_number}`
          : "";
      fullReplyPrefix = `> 回复 ${replyTargetSenderLabel}${floorTag}：${replySnippet}`;
    }
    const combinedPrefix = [fullReplyPrefix, quotePrefix].filter(Boolean).join("\n");
    const finalBody = combinedPrefix
      ? text
        ? `${combinedPrefix}\n\n${text}`
        : combinedPrefix
      : text;

    const payloadMeta: Record<string, unknown> = {};
    const sanitizedContextRefsForMeta = stripContextRefPreviewItems(
      submittedContextRefs as unknown as Array<Record<string, unknown>>
    );
    if (sanitizedContextRefsForMeta && sanitizedContextRefsForMeta.length > 0) {
      payloadMeta.context_refs = sanitizedContextRefsForMeta;
    }
    if (mentionAliases.length > 0) {
      payloadMeta.mentions = mentionAliases;
    }
    if (submittedQuoteExcerpts.length > 0) {
      payloadMeta.quote_excerpts = submittedQuoteExcerpts;
    }
    if (!isTargetFriend && !isBoardEntity && submittedReplyTarget) {
      const clientReplyPreview = buildClientReplyPreview(submittedReplyTarget, {
        isOwnerTarget: replyTargetIsOwner,
        senderLabel: replyTargetSenderLabel,
      });
      if (clientReplyPreview) {
        payloadMeta.reply_preview = clientReplyPreview;
      }
    }

    setEntityErrorTip(targetEntityId, null);
    setMentionTrigger(null);
    setSlashTrigger(null);
    setComposerMoreOpen(false);
    onClearSendError?.(targetEntityId);
    const isCurrentlyRunning =
      !isTransferEntity &&
      !isTargetFriend &&
      (isRunStateActive(runState) ||
        (presence !== null &&
          (presence.phase === "thinking" || presence.phase === "typing" || presence.phase === "queued")));
    const shouldAttachDeliveryMode = Boolean(
      !isTransferEntity &&
        !isBoardEntity &&
        !isTargetFriend &&
        capabilities?.explicit_interrupt &&
        isCurrentlyRunning &&
        (deliveryMode === "interrupt" || deliveryMode === "queue")
    );
    try {
      await onSendMessage({
        target_entity_id: targetEntityId,
        body: finalBody,
        in_reply_to: effectiveReplyId,
        reply_target: submittedReplyTarget,
        file_ids: fileIds,
        ...(submittedUploads.length > 0 ? { pending_uploads: submittedUploads } : {}),
        bundle_ref: null,
        ...(submittedContextRefs.length > 0 ? { context_refs: submittedContextRefs } : {}),
        ...(mentionAliases.length > 0 ? { mentions: mentionAliases } : {}),
        ...(shouldAttachDeliveryMode
          ? { delivery_mode: deliveryMode === "queue" ? "queue" : "interrupt" }
          : {}),
        ...(Object.keys(payloadMeta).length > 0 ? { meta: payloadMeta } : {}),
      });

      updateDraftForEntity(targetEntityId, (existing) =>
        existing === currentDraft ? "" : existing
      );
      if (submittedReplyId) {
        setReplyTargetForEntity(targetEntityId, (prev) =>
          prev && prev.msg_id === submittedReplyId ? null : prev
        );
      }
      if (submittedQuoteExcerptIds.size > 0) {
        updateQuoteExcerptsForEntity(targetEntityId, (list) =>
          list.filter((q) => !submittedQuoteExcerptIds.has(q.id))
        );
        setEditingQuoteExcerptId((prev) => (prev && submittedQuoteExcerptIds.has(prev) ? null : prev));
      }
      if (submittedMentionAliases.size > 0) {
        updateMentionsForEntity(targetEntityId, (list) =>
          list.filter((m) => !submittedMentionAliases.has(m.alias))
        );
      }
      if (submittedRefIds.size > 0) {
        updateContextRefsForEntity(targetEntityId, (list) =>
          list.filter((r, i) => !submittedRefIds.has(r.id || String(i)))
        );
      }
      if (submittedUploadIds.size > 0) {
        if (onConsumePendingUploads) {
          onConsumePendingUploads(targetEntityId, Array.from(submittedUploadIds));
        } else {
          for (const u of submittedUploads) {
            if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
          }
          setLocalUploadsByEntity((prev) => {
            const list = prev[targetEntityId] || [];
            const remaining = list.filter((u) => !submittedUploadIds.has(u.id));
            if (remaining.length === 0) {
              const copy = { ...prev };
              delete copy[targetEntityId];
              return copy;
            }
            return { ...prev, [targetEntityId]: remaining };
          });
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        const rawErr = err instanceof Error ? err.message : "发送失败，请检查链路状态";
        const friendlyErr = /UPLOADED_FILE_NOT_FOUND|Unknown(?: or evicted)? file_id/i.test(rawErr)
          ? "部分待发附件已从缓存清理，请先移除该附件再重新选择或转发"
          : rawErr;
        setEntityErrorTip(targetEntityId, friendlyErr);
      }
    } finally {
      submittingEntitiesRef.current.delete(targetEntityId);
      if (mountedRef.current) {
        setSubmittingByEntity((prev) => {
          if (!prev[targetEntityId]) return prev;
          const copy = { ...prev };
          delete copy[targetEntityId];
          return copy;
        });
      }
    }
  };

  const handleInsertTextAtCursor = (token: string) => {
    if (!activeEntityId) return;
    const el = textareaRef.current;
    if (!el) {
      updateDraftForEntity(activeEntityId, (prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    const next = `${draft.slice(0, start)}${token}${draft.slice(end)}`;
    updateDraftForEntity(activeEntityId, next);
    window.requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleStickerFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const targetEntityId = activeEntityIdRef.current;
    setCompressingSticker(true);
    setEntityErrorTip(targetEntityId, null);
    try {
      if (customStickers.length >= MAX_CUSTOM_STICKERS) {
        throw new Error(`我的表情包已达 ${MAX_CUSTOM_STICKERS} 个同步上限，请先删除旧表情再添加`);
      }
      const compressed = await compressStickerFileToDataUrl(file, 180, 0.82);
      const baseName = Array.from(file.name.replace(/\.[^.]+$/, "").trim()).slice(0, 32).join("") || "我的表情";
      setDraftSticker({
        dataUrl: compressed.dataUrl,
        approxBytes: compressed.approxBytes,
        label: baseName,
      });
    } catch (err) {
      setEntityErrorTip(targetEntityId, err instanceof Error ? err.message : "表情包图片压缩失败");
    } finally {
      setCompressingSticker(false);
    }
  };

  const handleSaveCustomSticker = () => {
    if (!draftSticker) return;
    if (customStickers.length >= MAX_CUSTOM_STICKERS) {
      setEntityErrorTip(
        activeEntityIdRef.current,
        `我的表情包已达 ${MAX_CUSTOM_STICKERS} 个同步上限，请先删除旧表情再添加`
      );
      return;
    }
    if (customStickers.some((s) => s.data_url === draftSticker.dataUrl)) {
      setEntityErrorTip(activeEntityIdRef.current, "这张图片已经在我的表情包里啦");
      setDraftSticker(null);
      return;
    }
    const cleanLabel = Array.from(draftSticker.label.trim()).slice(0, 32).join("").trim() || "自定义表情";
    onAddCustomSticker({
      id: `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: cleanLabel,
      data_url: draftSticker.dataUrl,
      approx_bytes: draftSticker.approxBytes,
      created_at_ms: Date.now(),
    });
    setDraftSticker(null);
  };

  const handleSendSticker = async (sticker: CustomSticker) => {
    if (!entity) return;
    const targetEntityId = entity.entity_id;
    if (isFriendEntity(entity) && entity.blocked) {
      setEntityErrorTip(targetEntityId, "你已拉黑该好友，解除拉黑后可恢复聊天");
      return;
    }
    const submittedReplyTarget = replyTargetByEntityRef.current[targetEntityId] ?? null;
    const submittedReplyId = submittedReplyTarget?.msg_id ?? null;
    const stickerReplyIsOwner = submittedReplyTarget
      ? isOwnerMessage(submittedReplyTarget, ownerPeerId, selfUid)
      : false;
    const stickerReplySender = submittedReplyTarget
      ? stickerReplyIsOwner
        ? ownerDisplayName
        : isBoardEntity
          ? resolveBoardPostAuthor(submittedReplyTarget, activeBoardMembers, {
              entities: allEntities,
              personalization: personalization || {
                entity_aliases: {},
                resolved_titles: {},
                entity_avatars: {},
                owner_display_name: ownerDisplayName,
                owner_avatar_data_url: ownerAvatarDataUrl,
              },
              ownerPeerId,
            }).displayName ||
            resolveSafeMessageSenderTitle(submittedReplyTarget, resolvedTitle, entity.conversation_id)
          : resolveSafeMessageSenderTitle(submittedReplyTarget, resolvedTitle, entity.conversation_id)
      : "";
    const stickerReplyPreview =
      !isFriendEntity(entity) && !isBoardEntity && submittedReplyTarget
        ? buildClientReplyPreview(submittedReplyTarget, {
            isOwnerTarget: stickerReplyIsOwner,
            senderLabel: stickerReplySender,
          })
        : null;
    const stickerBoardReplyPrefix =
      isBoardEntity && submittedReplyTarget
        ? (() => {
            const safeBody =
              typeof submittedReplyTarget.body === "string" ? submittedReplyTarget.body.trim() : "";
            const snippet = (safeBody || deriveLastMessagePreview(submittedReplyTarget) || "[附件]")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 140);
            const floorTag =
              typeof submittedReplyTarget.floor_number === "number" &&
              submittedReplyTarget.floor_number > 0
                ? ` #${submittedReplyTarget.floor_number}`
                : "";
            return `> 回复 ${stickerReplySender}${floorTag}：${snippet}`;
          })()
        : "";
    setEntityErrorTip(targetEntityId, null);
    onClearSendError?.(targetEntityId);
    setStickerPanelOpen(false);
    try {
      await onSendMessage({
        target_entity_id: targetEntityId,
        body: stickerBoardReplyPrefix
          ? `${stickerBoardReplyPrefix}\n\n[表情包: ${sticker.label}]`
          : `[表情包: ${sticker.label}]`,
        in_reply_to: submittedReplyId,
        reply_target: submittedReplyTarget,
        file_ids: [],
        bundle_ref: null,
        meta: {
          sticker: {
            id: sticker.id,
            label: sticker.label,
            data_url: sticker.data_url,
          },
          ...(stickerReplyPreview ? { reply_preview: stickerReplyPreview } : {}),
        },
      });
      if (submittedReplyId) {
        setReplyTargetForEntity(targetEntityId, (prev) =>
          prev && prev.msg_id === submittedReplyId ? null : prev
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setEntityErrorTip(targetEntityId, err instanceof Error ? err.message : "表情包发送失败");
      }
    }
  };

  const uploadAndSendRecordedVoice = (params: {
    targetEntityId: string;
    isTransferAtRecord: boolean;
    replyTargetSnapshot: CleanMessageView | null;
    replyMsgId: string | null;
    blob: Blob;
    fileName: string;
    mimeType: string;
    durationMs: number;
  }) => {
    const {
      targetEntityId,
      isTransferAtRecord,
      replyTargetSnapshot,
      replyMsgId,
      blob,
      fileName,
      mimeType,
      durationMs,
    } = params;
    const isVoiceTargetBoard = targetEntityId.startsWith("board:");
    const voiceReplyIsOwner = replyTargetSnapshot
      ? isOwnerMessage(replyTargetSnapshot, ownerPeerId, selfUid)
      : false;
    const voiceReplySender = replyTargetSnapshot
      ? voiceReplyIsOwner
        ? ownerDisplayName
        : isVoiceTargetBoard
          ? resolveBoardPostAuthor(replyTargetSnapshot, activeBoardMembers, {
              entities: allEntities,
              personalization: personalization || {
                entity_aliases: {},
                resolved_titles: {},
                entity_avatars: {},
                owner_display_name: ownerDisplayName,
                owner_avatar_data_url: ownerAvatarDataUrl,
              },
              ownerPeerId,
            }).displayName ||
            resolveSafeMessageSenderTitle(replyTargetSnapshot, resolvedTitle, entity?.conversation_id)
          : resolveSafeMessageSenderTitle(replyTargetSnapshot, resolvedTitle, entity?.conversation_id)
      : "";
    const voiceReplyPreview =
      !isSocialChat && !isVoiceTargetBoard && replyTargetSnapshot
        ? buildClientReplyPreview(replyTargetSnapshot, {
            isOwnerTarget: voiceReplyIsOwner,
            senderLabel: voiceReplySender,
          })
        : null;
    const voiceBoardReplyPrefix =
      isVoiceTargetBoard && replyTargetSnapshot
        ? (() => {
            const safeBody =
              typeof replyTargetSnapshot.body === "string"
                ? replyTargetSnapshot.body.trim()
                : "";
            const snippet = (
              safeBody ||
              deriveLastMessagePreview(replyTargetSnapshot) ||
              "[附件]"
            )
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 140);
            const floorTag =
              typeof replyTargetSnapshot.floor_number === "number" &&
              replyTargetSnapshot.floor_number > 0
                ? ` #${replyTargetSnapshot.floor_number}`
                : "";
            return `> 回复 ${voiceReplySender}${floorTag}：${snippet}`;
          })()
        : "";

    // Non-blocking fast path: non-friend voice always enters durable Outbox immediately (online & offline),
    // and friend E2EE voice enters the in-memory social pending queue via onSendMessage without locking UI.
    if (!isSocialChat && onEnqueueOfflineVoice) {
      if (replyMsgId) {
        setReplyTargetForEntity(targetEntityId, (prev) =>
          prev && prev.msg_id === replyMsgId ? null : prev
        );
      }
      void onEnqueueOfflineVoice({
        targetEntityId,
        isTransfer: isTransferAtRecord,
        replyTargetSnapshot,
        replyMsgId,
        ...(voiceBoardReplyPrefix ? { boardReplyPrefix: voiceBoardReplyPrefix } : {}),
        blob,
        fileName,
        mimeType,
        durationMs,
      }).catch((err) => {
        if (mountedRef.current) {
          setEntityErrorTip(
            targetEntityId,
            err instanceof Error ? err.message : "语音发送失败，请稍后重试"
          );
        }
      });
      return;
    }

    if (isSocialChat) {
      if (replyMsgId) {
        setReplyTargetForEntity(targetEntityId, (prev) =>
          prev && prev.msg_id === replyMsgId ? null : prev
        );
      }
      void onSendMessage({
        target_entity_id: targetEntityId,
        body: "[语音消息]",
        in_reply_to: replyMsgId,
        reply_target: replyTargetSnapshot,
        file_ids: [],
        pending_uploads: [
          {
            id: `voice_${Date.now()}`,
            name: fileName,
            bytes: blob.size,
            file_id: "",
            mime_type: mimeType,
            localFile: blob,
          },
        ],
        bundle_ref: null,
        meta: {
          voice: {
            duration_ms: durationMs,
            mime_type: mimeType,
            name: fileName,
          },
        },
      }).catch((err) => {
        if (mountedRef.current) {
          setEntityErrorTip(
            targetEntityId,
            err instanceof Error ? err.message : "语音发送失败，请稍后重试"
          );
        }
      });
      return;
    }

    if (mountedRef.current) {
      setSendingVoiceByEntity((prev) => ({ ...prev, [targetEntityId]: true }));
    }
    void (async () => {
      try {
        const uploaded = await onUploadFile(
          blob,
          fileName,
          isTransferAtRecord
            ? { scope: "transfer", targetEntityId }
            : { targetEntityId }
        );
        await onSendMessage({
          target_entity_id: targetEntityId,
          body: voiceBoardReplyPrefix
            ? `${voiceBoardReplyPrefix}\n\n[语音消息]`
            : "[语音消息]",
          in_reply_to: replyMsgId,
          reply_target: replyTargetSnapshot,
          file_ids: [uploaded.file_id],
          pending_uploads: [
            {
              id: `voice_${Date.now()}`,
              name: uploaded.name || fileName,
              bytes: uploaded.bytes || blob.size,
              file_id: uploaded.file_id,
              mime_type: uploaded.mime_type || mimeType,
              localFile: blob,
              uploadedByMachine: uploaded.handled_by_machine,
            },
          ],
          bundle_ref: null,
          meta: {
            voice: {
              duration_ms: durationMs,
              file_id: uploaded.file_id,
              mime_type: uploaded.mime_type || mimeType,
              name: uploaded.name || fileName,
            },
            ...(voiceReplyPreview ? { reply_preview: voiceReplyPreview } : {}),
          },
        });
        if (replyMsgId) {
          setReplyTargetForEntity(targetEntityId, (prev) =>
            prev && prev.msg_id === replyMsgId ? null : prev
          );
        }
      } catch (err) {
        if (mountedRef.current) {
          setEntityErrorTip(
            targetEntityId,
            err instanceof Error ? err.message : "语音发送失败，请稍后重试"
          );
        }
      } finally {
        if (mountedRef.current) {
          setSendingVoiceByEntity((prev) => {
            if (!prev[targetEntityId]) return prev;
            const copy = { ...prev };
            delete copy[targetEntityId];
            return copy;
          });
        }
      }
    })();
  };

  const finishNativeVoiceRecording = () => {
    if (!nativeVoiceActiveRef.current) return;
    const ctx = nativeVoiceContextRef.current;
    nativeVoiceActiveRef.current = false;
    nativeVoiceContextRef.current = null;
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (mountedRef.current) {
      setRecording(false);
      setRecordElapsedMs(0);
    }
    const res = stopAndroidNativeVoiceRecording();
    if (!ctx || recordCanceledRef.current || ctx.sessionSeq !== recordSessionSeqRef.current) {
      return;
    }
    if (!res.ok || !res.blob) {
      if (mountedRef.current) {
        setEntityErrorTip(ctx.targetEntityId, res.error || "语音录制失败，请重试");
      }
      return;
    }
    uploadAndSendRecordedVoice({
      targetEntityId: ctx.targetEntityId,
      isTransferAtRecord: ctx.isTransferAtRecord,
      replyTargetSnapshot: ctx.replyTargetSnapshot,
      replyMsgId: ctx.replyMsgId,
      blob: res.blob,
      fileName: res.name || `voice-${Date.now()}.m4a`,
      mimeType: res.mimeType || "audio/mp4",
      durationMs: res.durationMs || 1000,
    });
  };

  const handleStartVoiceRecording = async () => {
    if (!entity || recording || sendingVoice || requestingMicRef.current) return;
    const targetEntityId = entity.entity_id;
    if (isFriendEntity(entity) && entity.blocked) {
      setEntityErrorTip(targetEntityId, "你已拉黑该好友，解除拉黑后可恢复聊天");
      return;
    }
    const isTransferAtRecord =
      targetEntityId === TRANSFER_ENTITY_ID || entity.kind === "transfer";
    const replyTargetSnapshot = replyTargetByEntityRef.current[targetEntityId] ?? null;
    const replyMsgId = replyTargetSnapshot?.msg_id ?? null;
    setEntityErrorTip(targetEntityId, null);
    onClearSendError?.(targetEntityId);
    setStickerPanelOpen(false);
    setComposerMoreOpen(false);
    setMentionTrigger(null);

    // Prefer native Android MediaRecorder bridge when running inside CatLink Android APK
    if (supportsNativeAndroidVoiceRecorder()) {
      const sessionSeq = ++recordSessionSeqRef.current;
      requestingMicRef.current = true;
      try {
        const res = await startAndroidNativeVoiceRecording();
        if (sessionSeq !== recordSessionSeqRef.current || !mountedRef.current) {
          if (res.ok) cancelAndroidNativeVoiceRecording();
          return;
        }
        if (!res.ok) {
          appendDiagLog("WARN", "VoiceRecorder", `native start failed: ${res.code || ""} ${res.error || ""}`);
          setEntityErrorTip(
            targetEntityId,
            res.error || "无法开启语音录制，请检查麦克风权限或设备状态"
          );
          return;
        }
        nativeVoiceActiveRef.current = true;
        nativeVoiceContextRef.current = {
          targetEntityId,
          isTransferAtRecord,
          replyTargetSnapshot,
          replyMsgId,
          sessionSeq,
        };
        recordCanceledRef.current = false;
        recordStartMsRef.current = Date.now();
        setRecordElapsedMs(0);
        setRecording(true);
        recordTimerRef.current = window.setInterval(() => {
          if (sessionSeq !== recordSessionSeqRef.current) return;
          const elapsed = Date.now() - recordStartMsRef.current;
          if (elapsed >= MAX_RECORD_DURATION_MS) {
            setRecordElapsedMs(MAX_RECORD_DURATION_MS);
            finishNativeVoiceRecording();
            return;
          }
          setRecordElapsedMs(elapsed);
        }, 200);
      } finally {
        if (sessionSeq === recordSessionSeqRef.current) {
          requestingMicRef.current = false;
        }
      }
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      setEntityErrorTip(targetEntityId, "当前环境不支持浏览器录音功能，请改用文字或文件发送语音");
      return;
    }

    const sessionSeq = ++recordSessionSeqRef.current;
    requestingMicRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Abort immediately & stop all tracks if conversation switched, canceled, or unmounted while awaiting permission
      if (sessionSeq !== recordSessionSeqRef.current || !mountedRef.current) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }

      // Bind stream ref BEFORE constructing MediaRecorder so any constructor error cleans up mic tracks
      mediaStreamRef.current = stream;

      const { mimeType, ext } = pickSupportedAudioMime();
      let recorder: MediaRecorder;
      if (mimeType) {
        try {
          recorder = new MediaRecorder(stream, { mimeType });
        } catch {
          recorder = new MediaRecorder(stream);
        }
      } else {
        recorder = new MediaRecorder(stream);
      }

      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      recordCanceledRef.current = false;
      recordStartMsRef.current = Date.now();
      setRecordElapsedMs(0);
      setRecording(true);

      recorder.ondataavailable = (ev) => {
        if (sessionSeq !== recordSessionSeqRef.current) return;
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onerror = () => {
        if (sessionSeq !== recordSessionSeqRef.current) return;
        recordCanceledRef.current = true;
        audioChunksRef.current = [];
        stopRecordingResources();
        if (mountedRef.current) {
          setRecording(false);
          setRecordElapsedMs(0);
          setEntityErrorTip(targetEntityId, "录音过程中发生异常，已自动停止，请重试");
        }
      };

      recorder.onstop = () => {
        if (sessionSeq !== recordSessionSeqRef.current) return;
        const wasCanceled = recordCanceledRef.current;
        const durationMs = Math.max(
          500,
          Math.min(MAX_RECORD_DURATION_MS, Date.now() - recordStartMsRef.current)
        );
        const chunks = [...audioChunksRef.current];
        const actualMime = recorder.mimeType || mimeType || "audio/webm";
        audioChunksRef.current = [];
        stopRecordingResources();
        if (mountedRef.current) {
          setRecording(false);
          setRecordElapsedMs(0);
        }

        if (wasCanceled || chunks.length === 0) return;

        const blob = new Blob(chunks, { type: actualMime });
        if (blob.size < 64) {
          if (mountedRef.current) {
            setEntityErrorTip(targetEntityId, "录音时间太短，请稍长一点再发送");
          }
          return;
        }

        const fileName = `voice-${Date.now()}.${ext}`;
        uploadAndSendRecordedVoice({
          targetEntityId,
          isTransferAtRecord,
          replyTargetSnapshot,
          replyMsgId,
          blob,
          fileName,
          mimeType: actualMime,
          durationMs,
        });
      };

      recorder.start(200);
      recordTimerRef.current = window.setInterval(() => {
        if (sessionSeq !== recordSessionSeqRef.current) return;
        const elapsed = Date.now() - recordStartMsRef.current;
        if (elapsed >= MAX_RECORD_DURATION_MS) {
          setRecordElapsedMs(MAX_RECORD_DURATION_MS);
          if (recordTimerRef.current !== null) {
            window.clearInterval(recordTimerRef.current);
            recordTimerRef.current = null;
          }
          if (recorder.state !== "inactive") {
            recordCanceledRef.current = false;
            try {
              recorder.stop();
            } catch {
              stopRecordingResources();
              if (mountedRef.current) {
                setRecording(false);
                setRecordElapsedMs(0);
              }
            }
          }
          return;
        }
        setRecordElapsedMs(elapsed);
      }, 200);
    } catch (err) {
      if (sessionSeq !== recordSessionSeqRef.current) return;
      stopRecordingResources();
      const errName = err instanceof DOMException || err instanceof Error ? err.name : "";
      const errMsg = err instanceof Error ? err.message : String(err || "");
      appendDiagLog("WARN", "VoiceRecorder", `web getUserMedia/recorder failed: ${errName} ${errMsg}`);
      if (mountedRef.current) {
        setRecording(false);
        setRecordElapsedMs(0);
        if (err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
          setEntityErrorTip(targetEntityId, "未获得麦克风权限，请在浏览器或系统设置中允许访问麦克风后重试");
        } else if (err instanceof DOMException && err.name === "NotFoundError") {
          setEntityErrorTip(targetEntityId, "未检测到可用麦克风设备");
        } else {
          setEntityErrorTip(
            targetEntityId,
            errName
              ? `无法开启语音录制（${errName}），请检查麦克风权限或设备状态`
              : "无法开启语音录制，请检查麦克风权限或设备状态"
          );
        }
      }
    } finally {
      if (sessionSeq === recordSessionSeqRef.current) {
        requestingMicRef.current = false;
      }
    }
  };

  const handleFinishVoiceRecording = () => {
    if (nativeVoiceActiveRef.current) {
      recordCanceledRef.current = false;
      finishNativeVoiceRecording();
      return;
    }
    const rec = mediaRecorderRef.current;
    if (!rec || rec.state === "inactive") return;
    recordCanceledRef.current = false;
    try {
      rec.stop();
    } catch {
      stopRecordingResources();
      setRecording(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleFilesSelected(files);
    }
  };

  const handleCopyCode = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleQuickMentionBoardMember = useCallback(
    (actor: ResolvedBoardActor) => {
      if (!activeEntityId || actor.isOwner) return;
      // Prefer canonical member_key / entityId so backend mention lookup never mismatches duplicate titles
      const routeAlias =
        actor.member?.member_key?.trim() ||
        actor.entityId ||
        actor.rawKey ||
        (actor.member?.alias && !actor.member.alias.trim().startsWith("[")
          ? actor.member.alias.trim()
          : "") ||
        actor.displayName;
      if (!routeAlias) return;
      handleAddMention(routeAlias, actor.displayName);
      showFileToast(`已 @ ${actor.displayName}`, "info");
    },
    [activeEntityId, handleAddMention, showFileToast]
  );

  const liveBoardMemberProfileActor = useMemo(() => {
    if (!boardMemberProfileActor) return null;
    if (!personalization) return boardMemberProfileActor;
    const memberSource = boardMemberProfileActor.member || {
      entity_id: boardMemberProfileActor.entityId,
      member_key: boardMemberProfileActor.rawKey,
      machine_id: boardMemberProfileActor.machineId,
      host: boardMemberProfileActor.host,
      workspace: boardMemberProfileActor.workspace,
      role: boardMemberProfileActor.role,
      delivery_mode: boardMemberProfileActor.deliveryMode,
      filter_mode: boardMemberProfileActor.filterMode,
      title: boardMemberProfileActor.displayName,
    };
    return resolveBoardMemberDisplay(memberSource, {
      entities: allEntities,
      personalization,
      ownerPeerId,
    });
  }, [allEntities, boardMemberProfileActor, ownerPeerId, personalization]);

  // Keep desktop vs mobile selection quote UI mode aligned with viewport & pointer changes
  useEffect(() => {
    if (typeof window === "undefined") return;
    const widthMq = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)") : null;
    const coarseMq = typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    const sync = () => {
      const plat = detectPlatform();
      if (plat === "android") {
        setIsMobileSelectionMode(true);
        return;
      }
      if (plat === "tauri") {
        setIsMobileSelectionMode(Boolean(coarseMq?.matches));
        return;
      }
      setIsMobileSelectionMode(
        Boolean(widthMq?.matches) ||
          window.innerWidth < 768 ||
          Boolean(coarseMq?.matches)
      );
    };
    sync();
    widthMq?.addEventListener?.("change", sync);
    coarseMq?.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      widthMq?.removeEventListener?.("change", sync);
      coarseMq?.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  const handleAddQuoteExcerpt = useCallback(
    (candidate: SelectionQuoteCandidate, options?: { annotate?: boolean }): boolean => {
      const targetId = activeEntityIdRef.current;
      if (!targetId) return false;
      const existingList = quoteExcerptsByEntityRef.current[targetId] || [];
      const normalizedIncoming = normalizeQuoteExcerptText(candidate.text);
      const duplicateItem = existingList.find(
        (item) =>
          item.msg_id === candidate.msg_id &&
          normalizeQuoteExcerptText(item.text) === normalizedIncoming
      );
      if (duplicateItem) {
        if (options?.annotate) {
          setEditingQuoteExcerptId(duplicateItem.id);
        }
        return true;
      }
      if (existingList.length >= DEFAULT_QUOTE_EXCERPT_MAX_ITEMS) {
        showFileToast(
          `单条消息最多同时引用 ${DEFAULT_QUOTE_EXCERPT_MAX_ITEMS} 个文字片段`,
          "info"
        );
        return false;
      }
      const assignedId = `qe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nextList = addQuoteExcerptItem(
        existingList,
        { ...candidate, id: assignedId },
        DEFAULT_QUOTE_EXCERPT_MAX_ITEMS
      );
      if (nextList === existingList) {
        return false;
      }
      updateQuoteExcerptsForEntity(targetId, (prev) =>
        addQuoteExcerptItem(prev, { ...candidate, id: assignedId }, DEFAULT_QUOTE_EXCERPT_MAX_ITEMS)
      );
      if (options?.annotate) {
        setEditingQuoteExcerptId(assignedId);
      } else {
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      }
      return true;
    },
    [showFileToast, updateQuoteExcerptsForEntity]
  );

  const handleUpdateQuoteComment = useCallback(
    (targetEntityId: string, excerptId: string, nextComment: string) => {
      updateQuoteExcerptsForEntity(targetEntityId, (list) =>
        updateQuoteExcerptComment(list, excerptId, nextComment)
      );
    },
    [updateQuoteExcerptsForEntity]
  );

  const removeQuoteExcerpt = useCallback(
    (targetEntityId: string, excerptId: string) => {
      updateQuoteExcerptsForEntity(targetEntityId, (list) =>
        list.filter((item) => item.id !== excerptId)
      );
      setEditingQuoteExcerptId((prev) => (prev === excerptId ? null : prev));
    },
    [updateQuoteExcerptsForEntity]
  );

  const clearQuoteExcerpts = useCallback(
    (targetEntityId: string) => {
      updateQuoteExcerptsForEntity(targetEntityId, () => []);
      setEditingQuoteExcerptId(null);
    },
    [updateQuoteExcerptsForEntity]
  );

  const hasBlockingOverlay = Boolean(
    lightboxState ||
      contextRefPreviewTarget ||
      multiSelectMode ||
      previewFile ||
      activeFileMenu ||
      stickerSaveModalState ||
      pendingAvatarCrop ||
      boardMemberProfileActor ||
      slashPickerOpen ||
      mentionPickerOpen
  );

  // Global Ctrl+L / Cmd+L shortcut: quote currently selected message excerpt and focus composer
  useEffect(() => {
    if (!isActiveChatVisible || !activeEntityId || hasBlockingOverlay) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l") {
        const resolved = resolveCurrentQuoteSelection(scrollContainerRef.current);
        if (!resolved) return;
        e.preventDefault();
        const accepted = handleAddQuoteExcerpt(resolved.candidate);
        if (accepted) {
          try {
            window.getSelection()?.removeAllRanges();
          } catch {
            // ignore
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeEntityId, handleAddQuoteExcerpt, hasBlockingOverlay, isActiveChatVisible]);

  const handleForwardMessageInApp = useCallback(
    (target: CleanMessageView) => {
      if (!onOpenInAppForward) return;
      const payload = buildInAppForwardPayloadFromMessage({
        message: target,
        sourceEntityId: activeEntityIdRef.current || undefined,
      });
      if (!payload) {
        showFileToast("该消息暂无可转发的文字或附件", "info");
        return;
      }
      onOpenInAppForward(payload);
    },
    [onOpenInAppForward, showFileToast]
  );

  const handleRetryFailedMessage = useCallback(
    async (target: CleanMessageView) => {
      const targetEntityId = activeEntityIdRef.current || target.target_entity;
      if (!targetEntityId) return;
      if (retryingMsgIdsRef.current.has(target.msg_id)) return;

      const targetIsFriend = isFriendEntity(entity) || isFriendEntityId(targetEntityId);
      if (targetIsFriend && entity?.blocked) {
        showFileToast("已屏蔽该好友，解除屏蔽后才可重新发送", "info");
        return;
      }

      if (isSocialPendingMessageId(target.msg_id) && onRetryPendingSocialMessage) {
        if (onRetryPendingSocialMessage(target.msg_id)) {
          showFileToast("正在重新发送该消息...", "info");
          return;
        }
      }

      const oldDedupeKey = extractMessageDedupeKeyForRetry(target);

      retryingMsgIdsRef.current.add(target.msg_id);
      setRetryingMsgIds(new Set(retryingMsgIdsRef.current));
      try {
        // 1. Prefer waking any matching Outbox item (including temporarily suppressed items that still
        // hold local durable blobs/vault files) with force-rotated dedupeKey so 1 tap really resends.
        if (!targetIsFriend && oldDedupeKey && onRetryOutboxByDedupeKey) {
          const retriedExisting = await onRetryOutboxByDedupeKey(
            targetEntityId,
            oldDedupeKey,
            target.msg_id
          );
          if (retriedExisting) {
            markRetriedMsgSuppressed(target.msg_id);
            setExpandedTrackMsgId((prev) => (prev === target.msg_id ? null : prev));
            scrollToBottom("smooth");
            showFileToast("正在重新发送该消息...", "info");
            return;
          }
        } else {
          const matchingOutbox = findRetriableOutboxMatch(target, outboxItems);
          if (matchingOutbox && onRetryOutboxItem) {
            onRetryOutboxItem(matchingOutbox.id, { retryOfMsgId: target.msg_id });
            markRetriedMsgSuppressed(target.msg_id);
            setExpandedTrackMsgId((prev) => (prev === target.msg_id ? null : prev));
            showFileToast("正在重新发送该消息...", "info");
            return;
          }
        }

        // 2. Build a clean, burst-isolated retry payload with fresh dedupeKey generated by onSendMessage.
        const built = buildRetryPayloadFromFailedMessage(target, targetEntityId, {
          isFriendChat: targetIsFriend,
        });
        if (!built.ok) {
          showFileToast(built.reason, "info");
          return;
        }

        if (oldDedupeKey && onDismissOutboxByDedupeKey) {
          onDismissOutboxByDedupeKey(targetEntityId, oldDedupeKey);
        }
        const outcome = await onSendMessage(built.payload, {
          immediate: true,
          skipBurstFlush: true,
          allowOutbox: true,
        });
        setExpandedTrackMsgId((prev) => (prev === target.msg_id ? null : prev));
        scrollToBottom("smooth");
        if (outcome === "failed_in_stream") {
          // App already displayed a failure toast; never overwrite with a false green success toast.
          return;
        }
        if (outcome === "queued_outbox") {
          markRetriedMsgSuppressed(target.msg_id);
          const liveAvailability = evaluateTargetAvailability({
            entityId: targetEntityId,
            entity,
            connected,
            socialConnected,
            isAndroidNativeSocial: detectPlatform() === "android",
            presence: machinePresence ?? INITIAL_MACHINE_PRESENCE_STATE,
            machineNames,
          });
          if (liveAvailability.canSendOnline) {
            showFileToast("正在后台重新发送...", "info");
          } else if (liveAvailability.kind === "network_offline") {
            showFileToast("已加入待发队列，网络恢复后自动发送", "info");
          } else {
            showFileToast("已加入待发队列，电脑上线后自动发送", "info");
          }
          return;
        }
        if (outcome === "queued_social") {
          markRetriedMsgSuppressed(target.msg_id);
          showFileToast("正在后台加密重发...", "info");
          return;
        }
        if (outcome === "sent" || outcome === undefined) {
          markRetriedMsgSuppressed(target.msg_id);
          showFileToast("已重新发送", "success");
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err || "");
        if (/UPLOADED_FILE_NOT_FOUND/i.test(rawMsg)) {
          showFileToast("原消息的附件缓存已过期，请重新选择附件发送", "error");
        } else {
          showFileToast(rawMsg ? `重试发送失败：${rawMsg}` : "重试发送失败，请稍后再试", "error");
        }
      } finally {
        retryingMsgIdsRef.current.delete(target.msg_id);
        setRetryingMsgIds(new Set(retryingMsgIdsRef.current));
      }
    },
    [
      connected,
      entity,
      machineNames,
      machinePresence,
      markRetriedMsgSuppressed,
      onDismissOutboxByDedupeKey,
      onRetryOutboxByDedupeKey,
      onRetryOutboxItem,
      onRetryPendingSocialMessage,
      onSendMessage,
      outboxItems,
      scrollToBottom,
      showFileToast,
      socialConnected,
    ]
  );

  const handleForwardFileInApp = useCallback(
    (file: FileAttachmentDescriptor) => {
      if (!onOpenInAppForward) return;
      const payload = buildInAppForwardPayloadFromFile({
        name: file.name,
        mime: file.mime,
        bytes: file.bytes,
        fileId: file.fileId,
        url: file.url,
        rawUrl: file.rawUrl,
        sourceEntityId: activeEntityIdRef.current || undefined,
      });
      if (!payload) {
        showFileToast("当前文件暂不支持直接转发，请先下载后分享", "info");
        return;
      }
      setActiveFileMenu(null);
      setPreviewFile(null);
      onOpenInAppForward(payload);
    },
    [onOpenInAppForward, showFileToast]
  );

  const handleForwardImageInApp = useCallback(
    (src: { url: string; rawUrl?: string; name?: string }) => {
      if (!onOpenInAppForward) return;
      const payload = buildInAppForwardPayloadFromFile({
        name: src.name || "image.png",
        url: src.url,
        rawUrl: src.rawUrl,
        isImage: true,
        sourceEntityId: activeEntityIdRef.current || undefined,
      });
      if (!payload) {
        showFileToast("当前图片暂不支持直接转发", "info");
        return;
      }
      setLightboxState(null);
      onOpenInAppForward(payload);
    },
    [onOpenInAppForward, showFileToast]
  );

  const resolveSafeEntityCacheScope = useCallback((): string | null => {
    if (!cacheScope) return null;
    if (entity && (isFriendEntity(entity) || isRoomEntity(entity))) return null;
    return cacheScope;
  }, [cacheScope, entity]);

  const blobToImageDataUrl = useCallback(async (rawBlob: Blob, fileName: string): Promise<{ dataUrl: string; mime: string } | null> => {
    if (rawBlob.size <= 0 || rawBlob.size > 16 * 1024 * 1024) return null;
    const lower = fileName.toLowerCase();
    const mime =
      rawBlob.type && rawBlob.type.startsWith("image/")
        ? rawBlob.type
        : lower.endsWith(".jpg") || lower.endsWith(".jpeg")
          ? "image/jpeg"
          : lower.endsWith(".webp")
            ? "image/webp"
            : lower.endsWith(".gif")
              ? "image/gif"
              : lower.endsWith(".bmp")
                ? "image/bmp"
                : lower.endsWith(".avif")
                  ? "image/avif"
                  : "image/png";
    const typed = rawBlob.type === mime ? rawBlob : new Blob([rawBlob], { type: mime });
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(typed);
    });
    return dataUrl && dataUrl.startsWith("data:image/") ? { dataUrl, mime } : null;
  }, []);

  const bubbleSourceOfflineHintRef = useRef<string | null>(null);
  const unavailableOriginHintsRef = useRef<Map<string, string>>(new Map());
  const recordUnavailableOriginHint = useCallback((rawUrl: string, reason: string) => {
    const key = canonicalImageUrlKey(rawUrl);
    const cleanReason = reason.trim();
    if (!key || !cleanReason) return;
    const map = unavailableOriginHintsRef.current;
    if (map.size >= 128 && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    map.set(key, cleanReason);
  }, []);

  const resolveAndroidOriginalImageDataUrl = useCallback(
    async (
      src: ImageShareActionSource,
      plan: ImageOriginalActionPlan,
      fileName: string
    ): Promise<{ dataUrl: string; mime: string } | null> => {
      const safeScope = resolveSafeEntityCacheScope();
      const displayUrl = (src.url || "").trim();
      // 1. Only use displayUrl blob: when explicitly confirmed to be a full-res original (or sole local blob)
      if (plan.canUseDisplayBlobAsOriginal && displayUrl.startsWith("blob:")) {
        try {
          const resp = await fetch(displayUrl);
          if (resp.ok) {
            const b = await resp.blob();
            const converted = await blobToImageDataUrl(b, fileName);
            if (converted) return converted;
          }
        } catch {
          // ignore revoked blob URL
        }
      }
      // 2. Check scoped persistent IndexedDB ORIGINAL image cache only (NEVER touch thumbDiskCache here)
      if (plan.canCheckOfflineOriginalCache && safeScope && plan.originalUrl) {
        try {
          const origBlob = await readOfflineOriginalImage(plan.originalUrl, safeScope);
          if (origBlob) {
            const converted = await blobToImageDataUrl(origBlob, fileName);
            if (converted) return converted;
          }
        } catch {
          // ignore
        }
      }
      return null;
    },
    [blobToImageDataUrl, resolveSafeEntityCacheScope]
  );

  const resolveAndroidThumbFallbackDataUrl = useCallback(
    async (
      src: ImageShareActionSource,
      plan: ImageOriginalActionPlan,
      fileName: string
    ): Promise<{ dataUrl: string; mime: string } | null> => {
      if (!plan.allowThumbFallback) return null;
      const displayUrl = (src.url || "").trim();
      if (displayUrl.startsWith("blob:")) {
        try {
          const resp = await fetch(displayUrl);
          if (resp.ok) {
            const b = await resp.blob();
            const converted = await blobToImageDataUrl(b, fileName);
            if (converted) return converted;
          }
        } catch {
          // ignore revoked blob URL
        }
      }
      const safeScope = resolveSafeEntityCacheScope();
      if (safeScope && plan.originalUrl) {
        const thumbLookupUrl = plan.originalUrl.includes("variant=thumb")
          ? plan.originalUrl
          : `${plan.originalUrl}${plan.originalUrl.includes("?") ? "&" : "?"}variant=thumb`;
        try {
          const thumbBlob =
            (await readThumbFromDiskCache(thumbLookupUrl, safeScope)) ||
            (await readThumbFromDiskCache(plan.originalUrl, safeScope));
          if (thumbBlob) {
            const converted = await blobToImageDataUrl(thumbBlob, fileName);
            if (converted) return converted;
          }
        } catch {
          // ignore
        }
      }
      return null;
    },
    [blobToImageDataUrl, resolveSafeEntityCacheScope]
  );

  const handleShareImageExternal = useCallback(
    async (src: ImageShareActionSource) => {
      const platform = detectPlatform();
      const isAndroid = platform === "android";
      const baseName = (src.name || "image").trim() || "image";
      const probeUrl = (src.rawUrl || src.url || "").trim();
      if (!probeUrl) {
        showFileToast("未找到可分享的图片地址", "error");
        return;
      }
      let inferredExt = "png";
      let inferredMime: string | undefined;
      const mimeMatch = /^data:(image\/([a-z0-9+.-]+));/i.exec(probeUrl);
      if (mimeMatch) {
        inferredMime = mimeMatch[1].toLowerCase();
        const sub = mimeMatch[2].toLowerCase();
        inferredExt = sub === "jpeg" ? "jpg" : sub;
      }
      const fileName = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(baseName)
        ? baseName
        : `${baseName}.${inferredExt}`;

      const knownUnavailableHint =
        src.originalUnavailableHint ||
        unavailableOriginHintsRef.current.get(canonicalImageUrlKey(probeUrl)) ||
        undefined;
      const effectiveSrc: ImageShareActionSource = knownUnavailableHint
        ? { ...src, originalUnavailableHint: knownUnavailableHint }
        : src;
      const effectiveSourceOfflineHint = resolveImageSourceOfflineHint({
        targetUrl: probeUrl,
        fallbackEntityOfflineHint: bubbleSourceOfflineHintRef.current,
        machinePresence,
        machineNames,
      });

      const prePlan = resolveImageOriginalActionPlan({
        src: effectiveSrc,
        isAndroid,
        isConnected: connected,
        sourceOfflineHint: effectiveSourceOfflineHint,
        hasNativeCachedOriginal: false,
      });
      const targetUrl = prePlan.originalUrl;
      if (!targetUrl) {
        showFileToast("未找到可分享的图片地址", "error");
        return;
      }

      let hasNativeCachedOriginal = false;
      if (isAndroid && !prePlan.useDirectUrlOnly && !targetUrl.startsWith("blob:")) {
        const probeKey = "img_share_probe";
        const status = queryAndroidCachedAttachments([
          { key: probeKey, url: targetUrl, name: fileName },
        ]);
        hasNativeCachedOriginal = Boolean(status[probeKey]);
      }

      const plan = hasNativeCachedOriginal
        ? resolveImageOriginalActionPlan({
            src: effectiveSrc,
            isAndroid,
            isConnected: connected,
            sourceOfflineHint: effectiveSourceOfflineHint,
            hasNativeCachedOriginal: true,
          })
        : prePlan;

      if (isAndroid && !plan.useDirectUrlOnly) {
        const origImg = await resolveAndroidOriginalImageDataUrl(effectiveSrc, plan, fileName);
        if (origImg) {
          const res = await shareAttachmentToApps({
            url: origImg.dataUrl,
            fileName,
            mimeHint: origImg.mime,
          });
          if (res.ok) {
            if (res.message) showFileToast(res.message, "info");
            return;
          }
        }
        if (plan.allowThumbFallback) {
          const thumbImg = await resolveAndroidThumbFallbackDataUrl(effectiveSrc, plan, fileName);
          if (thumbImg) {
            const res = await shareAttachmentToApps({
              url: thumbImg.dataUrl,
              fileName,
              mimeHint: thumbImg.mime,
            });
            if (res.ok) {
              showFileToast(plan.thumbFallbackNotice || res.message || "已改为分享高清缩略图", "info");
              return;
            }
          }
          showFileToast(
            effectiveSrc.originalUnavailableHint
              ? `${effectiveSrc.originalUnavailableHint}，且本机未缓存缩略图`
              : "当前离线且本机未缓存原图或缩略图，请联网后重试",
            "error"
          );
          return;
        }
      }

      const res = await shareAttachmentToApps({
        url: targetUrl,
        fileName,
        mimeHint: inferredMime,
      });
      if (res.ok) {
        if (res.message) {
          showFileToast(res.message, isAndroid ? "info" : "success");
        }
      } else {
        showFileToast(res.error || "分享图片失败", "error");
      }
    },
    [
      connected,
      machineNames,
      machinePresence,
      resolveAndroidOriginalImageDataUrl,
      resolveAndroidThumbFallbackDataUrl,
      showFileToast,
    ]
  );

  const handleSaveImageToDevice = useCallback(
    async (source: ImageShareActionSource) => {
      const platform = detectPlatform();
      const isAndroid = platform === "android";
      const probeUrl = (source.rawUrl || source.url || "").trim();
      if (!probeUrl) return;
      const baseName = (source.name || "image").trim() || "image";
      let inferredExt = "png";
      const mimeMatch = /^data:image\/([a-z0-9+.-]+);/i.exec(probeUrl);
      if (mimeMatch) {
        const sub = mimeMatch[1].toLowerCase();
        inferredExt = sub === "jpeg" ? "jpg" : sub;
      }
      const fileName = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(baseName)
        ? baseName
        : `${baseName}.${inferredExt}`;

      const knownUnavailableHint =
        source.originalUnavailableHint ||
        unavailableOriginHintsRef.current.get(canonicalImageUrlKey(probeUrl)) ||
        undefined;
      const effectiveSource: ImageShareActionSource = knownUnavailableHint
        ? { ...source, originalUnavailableHint: knownUnavailableHint }
        : source;
      const effectiveSourceOfflineHint = resolveImageSourceOfflineHint({
        targetUrl: probeUrl,
        fallbackEntityOfflineHint: bubbleSourceOfflineHintRef.current,
        machinePresence,
        machineNames,
      });

      const prePlan = resolveImageOriginalActionPlan({
        src: effectiveSource,
        isAndroid,
        isConnected: connected,
        sourceOfflineHint: effectiveSourceOfflineHint,
        hasNativeCachedOriginal: false,
      });
      const targetUrl = prePlan.originalUrl;
      if (!targetUrl) return;

      if (targetUrl.startsWith("data:") || targetUrl.startsWith("blob:")) {
        if (isAndroid) {
          if (targetUrl.startsWith("data:image/")) {
            const res = await saveAttachmentToDevice({ url: targetUrl, fileName, revealInFolder: false });
            if (res.ok) {
              showFileToast(res.message || `已保存图片：${fileName}`, "info");
              return;
            }
            showFileToast("内联表情图可直接「加入我的表情包」随账号同步", "info");
            return;
          }
          const localImg = await resolveAndroidOriginalImageDataUrl(effectiveSource, prePlan, fileName);
          if (localImg) {
            const res = await saveAttachmentToDevice({
              url: localImg.dataUrl,
              fileName,
              mimeHint: localImg.mime,
              revealInFolder: false,
            });
            if (res.ok) {
              showFileToast(res.message || `已保存图片：${fileName}`, "info");
              return;
            }
          }
          showFileToast("本地临时图片尚未同步完成或超过 16 MB，请发送完成后再保存", "info");
          return;
        }
        try {
          const a = document.createElement("a");
          a.href = targetUrl;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          showFileToast(`已开始保存图片：${fileName}`, "success");
        } catch {
          showFileToast("保存图片失败", "error");
        }
        return;
      }

      let hasNativeCachedOriginal = false;
      if (isAndroid && !prePlan.useDirectUrlOnly) {
        const probeKey = "img_save_probe";
        const status = queryAndroidCachedAttachments([
          { key: probeKey, url: targetUrl, name: fileName },
        ]);
        hasNativeCachedOriginal = Boolean(status[probeKey]);
      }

      const plan = hasNativeCachedOriginal
        ? resolveImageOriginalActionPlan({
            src: effectiveSource,
            isAndroid,
            isConnected: connected,
            sourceOfflineHint: effectiveSourceOfflineHint,
            hasNativeCachedOriginal: true,
          })
        : prePlan;

      if (isAndroid && !plan.useDirectUrlOnly) {
        const origImg = await resolveAndroidOriginalImageDataUrl(effectiveSource, plan, fileName);
        if (origImg) {
          const res = await saveAttachmentToDevice({
            url: origImg.dataUrl,
            fileName,
            mimeHint: origImg.mime,
            revealInFolder: false,
          });
          if (res.ok) {
            showFileToast(res.message || `已保存图片：${fileName}`, "info");
            return;
          }
        }
        if (plan.allowThumbFallback) {
          const thumbImg = await resolveAndroidThumbFallbackDataUrl(effectiveSource, plan, fileName);
          if (thumbImg) {
            const res = await saveAttachmentToDevice({
              url: thumbImg.dataUrl,
              fileName,
              mimeHint: thumbImg.mime,
              revealInFolder: false,
            });
            if (res.ok) {
              showFileToast(plan.thumbFallbackNotice || res.message || `已保存高清缩略图：${fileName}`, "info");
              return;
            }
          }
          showFileToast(
            effectiveSource.originalUnavailableHint
              ? `${effectiveSource.originalUnavailableHint}，且本机未缓存缩略图`
              : "当前离线且本机未缓存原图或缩略图，请联网后重试",
            "error"
          );
          return;
        }
      }

      const res = await saveAttachmentToDevice({
        url: targetUrl,
        fileName,
        revealInFolder: false,
      });
      if (res.ok) {
        showFileToast(
          res.message || `已保存图片：${fileName}`,
          isAndroid ? "info" : "success"
        );
      } else {
        showFileToast(res.error || "保存图片失败", "error");
      }
    },
    [
      connected,
      machineNames,
      machinePresence,
      resolveAndroidOriginalImageDataUrl,
      resolveAndroidThumbFallbackDataUrl,
      showFileToast,
    ]
  );

  const messageFileItems = useMemo(
    () => collectMessageFileItems(messages, buildFileUrl, buildEntryUrl),
    [messages, buildFileUrl, buildEntryUrl]
  );
  messageFileItemsRef.current = messageFileItems;

  const messageFilesSig = useMemo(
    () => messageFileItems.map((it) => `${it.key}:${it.cleanUrl}`).join("|"),
    [messageFileItems]
  );

  const refreshAndroidFileCacheStatus = useCallback(() => {
    if (detectPlatform() !== "android") return;
    const items = messageFileItemsRef.current;
    if (items.length === 0) return;
    const queried = queryAndroidCachedAttachments(
      items.map((it) => ({ key: it.key, url: it.url, name: it.name, bytes: it.bytes }))
    );
    const entries = Object.entries(queried);
    if (entries.length === 0) return;
    setCachedFileKeys((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of entries) {
        if (next[k] !== v) {
          next[k] = v;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Reset stale cached badges when global media cache epoch bumps (cache cleared / account switched)
  useEffect(() => {
    setCachedFileKeys({});
    refreshAndroidFileCacheStatus();
  }, [cacheEpoch, refreshAndroidFileCacheStatus]);

  // Batch-query Android local cache status when message list changes or Activity resumes from native viewer
  useEffect(() => {
    refreshAndroidFileCacheStatus();
  }, [messageFilesSig, appResumeNonce, refreshAndroidFileCacheStatus]);

  useEffect(() => {
    if (detectPlatform() !== "android") return;
    const onVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        refreshAndroidFileCacheStatus();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refreshAndroidFileCacheStatus]);

  // Subscribe to Android native attachment_progress realtime events
  useEffect(() => {
    const unsubscribe = subscribeAndroidAttachmentProgress((ev) => {
      if (!mountedRef.current) return;
      const items = messageFileItemsRef.current;
      const evCleanUrl = ev.url ? stripAuthTokenFromUrl(ev.url) : "";
      let matchedKeys: string[] = [];
      if (evCleanUrl) {
        matchedKeys = items
          .filter((it) => it.cleanUrl === evCleanUrl)
          .map((it) => it.key);
      }
      if (matchedKeys.length === 0 && ev.name) {
        matchedKeys = items
          .filter((it) => it.name === ev.name)
          .map((it) => it.key);
      }

      if (matchedKeys.length > 0) {
        setFileProgressByKey((prev) => {
          const next = { ...prev };
          for (const k of matchedKeys) {
            const existing = prev[k];
            const monotonicPercent =
              ev.phase === "downloading" && existing?.phase === "downloading"
                ? Math.max(existing.percent, ev.percent)
                : ev.percent;
            next[k] = {
              phase: ev.phase,
              percent: monotonicPercent,
              message:
                ev.phase === "downloading" &&
                existing?.phase === "downloading" &&
                ev.percent < existing.percent &&
                existing.message
                  ? existing.message
                  : ev.message,
            };
          }
          return next;
        });

        if (ev.phase === "ready" || ev.phase === "saved") {
          setCachedFileKeys((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const k of matchedKeys) {
              if (!next[k]) {
                next[k] = true;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }

        if (ev.phase === "ready" || ev.phase === "saved" || ev.phase === "error") {
          const clearDelay = ev.phase === "error" ? 15000 : 1200;
          for (const k of matchedKeys) {
            const oldTimer = fileProgressTimersRef.current.get(k);
            if (oldTimer !== undefined) {
              window.clearTimeout(oldTimer);
            }
            const t = window.setTimeout(() => {
              fileProgressTimersRef.current.delete(k);
              if (!mountedRef.current) return;
              setFileProgressByKey((prev) => {
                if (!(k in prev)) return prev;
                const copy = { ...prev };
                delete copy[k];
                return copy;
              });
            }, clearDelay);
            fileProgressTimersRef.current.set(k, t);
          }
        } else if (ev.phase === "downloading") {
          // Watchdog: clear stale downloading spinners (e.g. stuck at 2%) if native stops emitting
          // progress or terminal events for 70 seconds (native read timeout is bounded at 60s).
          for (const k of matchedKeys) {
            const oldTimer = fileProgressTimersRef.current.get(k);
            if (oldTimer !== undefined) {
              window.clearTimeout(oldTimer);
            }
            const t = window.setTimeout(() => {
              fileProgressTimersRef.current.delete(k);
              if (!mountedRef.current) return;
              setFileProgressByKey((prev) => {
                if (prev[k]?.phase !== "downloading") return prev;
                const copy = { ...prev };
                delete copy[k];
                return copy;
              });
            }, 70_000);
            fileProgressTimersRef.current.set(k, t);
          }
        }
      }

      if (ev.phase === "saved") {
        showFileToast(ev.message || "已保存到手机下载目录", "success");
      } else if (ev.phase === "error") {
        showFileToast(ev.message || "文件处理失败，请稍后重试", "error");
      }
    });
    const unsubscribeCached = subscribeAndroidAttachmentCached((ev) => {
      if (!mountedRef.current || ev.status !== "ok") return;
      const items = messageFileItemsRef.current;
      const extractPathname = (u: string): string => {
        const s = u.trim();
        if (!s) return "";
        if (s.startsWith("/")) return s.split(/[?#]/, 1)[0];
        try {
          return new URL(s).pathname || "";
        } catch {
          return "";
        }
      };
      const evPath = ev.url ? extractPathname(ev.url) : "";
      const matched = new Set<string>();
      if (ev.key) {
        const kDirect = ev.key;
        const kFile = ev.key.startsWith("f_") ? ev.key : `f_${ev.key}`;
        const kVoice = ev.key.startsWith("v_") ? ev.key : `v_${ev.key}`;
        for (const it of items) {
          if (it.key === kDirect || it.key === kFile || it.key === kVoice) {
            matched.add(it.key);
          }
        }
      }
      if (matched.size === 0 && evPath) {
        for (const it of items) {
          if (extractPathname(it.cleanUrl) === evPath) {
            matched.add(it.key);
          }
        }
      }
      if (matched.size > 0) {
        setCachedFileKeys((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const k of matched) {
            if (!next[k]) {
              next[k] = true;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => {
      unsubscribe();
      unsubscribeCached();
    };
  }, [showFileToast]);

  const handleOpenFileInApp = useCallback(
    async (file: FileAttachmentDescriptor) => {
      setActiveFileMenu(null);
      if (supportsNativeAndroidAttachmentViewer()) {
        const res = await openAttachmentInApp({
          url: file.rawUrl || file.url,
          fileName: file.name,
          mimeHint: file.mime,
          expectedBytes: file.bytes,
        });
        if (res.fallbackToWebModal) {
          if (res.error) {
            showFileToast(res.error, "info");
          }
          setPreviewFile(file);
          return;
        }
        if (!res.ok) {
          showFileToast(res.error || "无法打开文件预览", "error");
          return;
        }
        window.setTimeout(() => {
          if (mountedRef.current) refreshAndroidFileCacheStatus();
        }, 1200);
        return;
      }
      setPreviewFile(file);
    },
    [refreshAndroidFileCacheStatus, showFileToast]
  );

  const markFileActionBusy = useCallback((fileKey: string, action: "external" | "save" | "share", active: boolean) => {
    const token = `${fileKey}:${action}`;
    setBusyFileActionKeys((prev) => {
      const has = prev.has(token);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(token);
      else next.delete(token);
      return next;
    });
  }, []);

  const handleOpenFileExternal = useCallback(
    async (file: FileAttachmentDescriptor) => {
      setActiveFileMenu(null);
      if (detectPlatform() !== "android") {
        showFileToast(`正在后台准备打开：${file.name}`, "info");
      }
      markFileActionBusy(file.key, "external", true);
      try {
        const res = await openAttachmentWithExternalApp({
          url: file.rawUrl || file.url,
          fileName: file.name,
          mimeHint: file.mime,
        });
        if (res.ok) {
          if (detectPlatform() === "tauri") {
            setCachedFileKeys((prev) => (prev[file.key] ? prev : { ...prev, [file.key]: true }));
          }
          if (res.message) showFileToast(res.message, "success");
        } else {
          showFileToast(res.error || "外部应用打开失败", "error");
        }
      } finally {
        if (mountedRef.current) markFileActionBusy(file.key, "external", false);
      }
    },
    [markFileActionBusy, showFileToast]
  );

  const triggerOfflineBlobSaveFallback = useCallback(
    async (file: FileAttachmentDescriptor): Promise<boolean> => {
      const safeScope = resolveSafeEntityCacheScope();
      const targetUrl = (file.rawUrl || file.url || "").trim();
      if (!safeScope || !targetUrl || detectPlatform() === "android") return false;
      try {
        const cached = await readOfflineFileBlob(targetUrl, safeScope);
        if (!cached || cached.size <= 0) return false;
        const blobUrl = URL.createObjectURL(cached);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = file.name || "catlink_file";
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 3000);
        return true;
      } catch {
        return false;
      }
    },
    [resolveSafeEntityCacheScope]
  );

  const handleSaveFileToDevice = useCallback(
    async (file: FileAttachmentDescriptor) => {
      setActiveFileMenu(null);
      if (detectPlatform() !== "android") {
        showFileToast(`正在后台保存：${file.name}`, "info");
      }
      markFileActionBusy(file.key, "save", true);
      try {
        const res = await saveAttachmentToDevice({
          url: file.rawUrl || file.url,
          fileName: file.name,
          mimeHint: file.mime,
          revealInFolder: false,
        });
        if (res.ok) {
          if (detectPlatform() !== "android") {
            setCachedFileKeys((prev) => (prev[file.key] ? prev : { ...prev, [file.key]: true }));
          }
          if (res.message) {
            showFileToast(res.message, detectPlatform() === "android" ? "info" : "success");
          }
        } else if (await triggerOfflineBlobSaveFallback(file)) {
          showFileToast(`已从本机离线缓存导出：${file.name}`, "success");
        } else {
          showFileToast(res.error || "保存文件失败", "error");
        }
      } finally {
        if (mountedRef.current) markFileActionBusy(file.key, "save", false);
      }
    },
    [markFileActionBusy, showFileToast, triggerOfflineBlobSaveFallback]
  );

  const handleShareOrRevealFile = useCallback(
    async (file: FileAttachmentDescriptor) => {
      setActiveFileMenu(null);
      if (detectPlatform() !== "android") {
        showFileToast(`正在后台准备文件：${file.name}`, "info");
      }
      markFileActionBusy(file.key, "share", true);
      try {
        const res = await shareAttachmentToApps({
          url: file.rawUrl || file.url,
          fileName: file.name,
          mimeHint: file.mime,
        });
        if (res.ok) {
          if (detectPlatform() === "tauri") {
            setCachedFileKeys((prev) => (prev[file.key] ? prev : { ...prev, [file.key]: true }));
          }
          if (res.message) {
            showFileToast(res.message, detectPlatform() === "android" ? "info" : "success");
          }
        } else if (await triggerOfflineBlobSaveFallback(file)) {
          showFileToast(`来源电脑离线，已从本机离线缓存导出：${file.name}`, "success");
        } else {
          showFileToast(res.error || "分享操作失败", "error");
        }
      } finally {
        if (mountedRef.current) markFileActionBusy(file.key, "share", false);
      }
    },
    [markFileActionBusy, showFileToast, triggerOfflineBlobSaveFallback]
  );

  const handleFileCachedOnDisk = useCallback((fileKey: string) => {
    setCachedFileKeys((prev) => (prev[fileKey] ? prev : { ...prev, [fileKey]: true }));
  }, []);

  const handleClosePreviewFile = useCallback(() => {
    setPreviewFile(null);
  }, []);

  const handleCloseFileMenu = useCallback(() => {
    setActiveFileMenu(null);
  }, []);

  const handleOpenFileMenuFromPreview = useCallback((file: FileAttachmentDescriptor) => {
    setActiveFileMenu(file);
  }, []);

  const handleCopyFileName = useCallback(
    async (file: FileAttachmentDescriptor) => {
      const ok = await copyTextToClipboard(file.name);
      setActiveFileMenu(null);
      if (ok) {
        showFileToast(`已复制文件名：${file.name}`, "success");
      } else {
        showFileToast("复制文件名失败", "error");
      }
    },
    [showFileToast]
  );

  const safeEntityWallpaperUrl = useMemo(
    () => sanitizeRasterImageDataUrl(entityWallpaperDataUrl),
    [entityWallpaperDataUrl]
  );

  const trailingProcessingNote = useMemo(
    () => (isTransferEntity || isFriendChat ? null : deriveTrailingProcessingNote(messages, ownerPeerId)),
    [isFriendChat, isTransferEntity, messages, ownerPeerId]
  );

  const visibleOutboxItems = useMemo(
    () =>
      (outboxItems || []).filter(
        (it) => !suppressedOutboxDedupeKeys?.has(it.dedupeKey)
      ),
    [outboxItems, suppressedOutboxDedupeKeys]
  );

  const visibleMessages = useMemo(
    () =>
      filterSupersededFailedMessages(messages, {
        ownerPeerId,
        selfUid,
        isFriendChat,
        outboxItems,
        localSuppressedIds: suppressedRetriedMsgIds,
      }),
    [isFriendChat, messages, outboxItems, ownerPeerId, selfUid, suppressedRetriedMsgIds]
  );

  // MUST stay above `if (!entity) return` so React hook count stays strictly constant across renders!
  const selectedMsgIdSet = useMemo(() => new Set(selectedMsgIds), [selectedMsgIds]);
  const selectedMessagesChronological = useMemo(
    () =>
      multiSelectMode
        ? sortSelectedMessagesChronologically(visibleMessages, selectedMsgIdSet)
        : [],
    [multiSelectMode, selectedMsgIdSet, visibleMessages]
  );

  if (!entity) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center p-6 sm:p-8 text-center min-w-0">
        <div className="glass-panel rounded-[26px] px-6 sm:px-8 py-6 sm:py-7 max-w-md w-full space-y-3">
          <Sparkles className="w-8 h-8 mx-auto" style={{ color: "var(--accent)" }} />
          <h2 className="text-[16px] font-semibold">欢迎来到猫猫连线 CatLink</h2>
          {pureSocialMode ? (
            <>
              <p className="text-[12.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                在左侧点击好友即可开启端到端加密私聊，或者直接扫一扫朋友的名片码、出示自己的好友名片随时开聊。
              </p>
              <div className="flex items-center justify-center gap-2.5 pt-1 flex-wrap">
                {onOpenAddFriend && (
                  <button
                    type="button"
                    onClick={onOpenAddFriend}
                    className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    扫码 / 粘贴加好友
                  </button>
                )}
                {onOpenFriendCard && (
                  <button
                    type="button"
                    onClick={onOpenFriendCard}
                    className="glass-chrome spring-btn px-4 py-2 rounded-full text-[12.5px] font-medium cursor-pointer"
                    style={{ color: "var(--text-primary)" }}
                  >
                    出示我的好友名片
                  </button>
                )}
              </div>
            </>
          ) : (
            <p className="text-[12.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              在左侧挑选任意好友私聊、机器对话、交流板或提醒收件箱开始纯净沟通。通过右侧设置调整本会话备注、头像与提醒，或在左侧「外观」调全局透明度。
            </p>
          )}
          <div className="md:hidden pt-1">
            <button
              type="button"
              onClick={onBackMobile}
              className="spring-btn inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-[12.5px] font-semibold cursor-pointer"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>返回列表</span>
            </button>
          </div>
        </div>
      </main>
    );
  }

  const resolvedTitle = displayTitle.trim() || entity.title;
  const effectiveBoardMemberCount =
    isBoardEntity
      ? Math.max(entity.member_count || 0, activeBoardMembers.length, entity.members?.length || 0)
      : 0;
  const boardOwnerSubscribed = isBoardEntity
    ? isOwnerSubscribedToBoard(entity, activeBoardMembers.length > 0 ? activeBoardMembers : entity.members)
    : true;

  // Build default metadata subtitle (friend E2EE status OR machine · host · workspace)
  const defaultSubtitleParts: string[] = [];
  if (isTransferEntity) {
    defaultSubtitleParts.push("手机↔电脑双向互传 · 512 MiB 独立空间（不随清缓存误删）");
  } else if (isFriendChat) {
    if (entity.blocked) {
      defaultSubtitleParts.push("已拉黑，暂不接收对方消息");
    } else {
      defaultSubtitleParts.push(`${entity.online ? "在线" : "离线"} · 端到端加密`);
    }
  } else if (isRoomChat) {
    defaultSubtitleParts.push("混合群聊 · 端到端加密");
  } else if (entity.kind === "inbox") {
    defaultSubtitleParts.push("全机重要提醒直达");
  } else {
    if (entity.machine_id) defaultSubtitleParts.push(formatMachineName(entity.machine_id));
    const hostLabel = formatHostName(entity.host);
    if (hostLabel) defaultSubtitleParts.push(hostLabel);
    const cleanWsLabel = normalizeWorkspaceLabel(entity);
    if (cleanWsLabel) defaultSubtitleParts.push(cleanWsLabel);
    if (isBoardEntity && effectiveBoardMemberCount > 0) {
      defaultSubtitleParts.push(`${effectiveBoardMemberCount} 位成员`);
    }
    if (isBoardEntity && entity.latest_floor) {
      defaultSubtitleParts.push(`#${entity.latest_floor} 楼`);
    }
    if (entity.online && !presence) defaultSubtitleParts.push("在线");
  }
  const defaultSubtitle = defaultSubtitleParts.join(" · ") || resolvedTitle;

  const effectiveMachinePresence = machinePresence ?? INITIAL_MACHINE_PRESENCE_STATE;
  const entityMachineOffline = isEntityMachineOffline(
    entity.entity_id,
    entity,
    effectiveMachinePresence
  );
  const targetAvailability = evaluateTargetAvailability({
    entityId: entity.entity_id,
    entity,
    connected,
    socialConnected,
    isAndroidNativeSocial: detectPlatform() === "android",
    presence: effectiveMachinePresence,
    machineNames,
  });

  // Explicit offline hint for image placeholders so offline desktop images show warm amber offline cards instead of misleading red errors
  const bubbleSourceOfflineHint = (() => {
    if (isFriendChat) return null;
    if (isTransferEntity) {
      if (targetAvailability.kind === "all_machines_offline") {
        return "电脑均离线，上线后可查看";
      }
      if (targetAvailability.kind === "network_offline") {
        return "当前未连接网络，恢复后可查看";
      }
      return null;
    }
    if (entityMachineOffline) {
      const mName =
        (entity.machine_id && (machineNames?.[entity.machine_id] || formatMachineName(entity.machine_id))) ||
        "来源电脑";
      return `${mName}离线，上线后可查看`;
    }
    if (targetAvailability.kind === "all_machines_offline") {
      return "电脑均离线，上线后可查看";
    }
    if (targetAvailability.kind === "network_offline") {
      return "当前未连接网络，恢复后可查看";
    }
    return null;
  })();
  bubbleSourceOfflineHintRef.current = bubbleSourceOfflineHint;

  const resolveMultiSelectSenderName = (msg: CleanMessageView): string => {
    if (isOwnerMessage(msg, ownerPeerId, selfUid)) {
      return ownerDisplayName || "主人";
    }
    return resolveSafeMessageSenderTitle(msg, resolvedTitle, entity.conversation_id);
  };

  const handleMultiForwardCombined = () => {
    if (!onOpenInAppForward || selectedMessagesChronological.length === 0) return;
    const payload = buildCombinedForwardPayload({
      messages: selectedMessagesChronological,
      sourceEntityId: entity.entity_id,
      sourceTitle: resolvedTitle,
      ownerPeerId,
      selfUid,
      ownerDisplayName,
      resolveSenderName: resolveMultiSelectSenderName,
    });
    if (!payload) {
      showFileToast("所选消息暂无可转发的文字或附件", "info");
      return;
    }
    onOpenInAppForward({
      ...payload,
      forward_batch_mode: "combined",
    });
    handleExitMultiSelect();
  };

  const handleMultiForwardIndividual = () => {
    if (!onOpenInAppForward || selectedMessagesChronological.length === 0) return;
    const { payloads, skippedCount } = buildIndividualForwardPayloads({
      messages: selectedMessagesChronological,
      sourceEntityId: entity.entity_id,
    });
    if (payloads.length === 0) {
      showFileToast("所选消息暂无可转发的文字或附件", "info");
      return;
    }
    if (payloads.length === 1) {
      onOpenInAppForward(payloads[0]);
      handleExitMultiSelect();
      return;
    }
    const now = Date.now();
    const skippedReasons =
      skippedCount > 0 ? [`已跳过 ${skippedCount} 条无文字且无附件的空消息`] : [];
    onOpenInAppForward({
      batch_id: `fw_batch_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      created_at_ms: now,
      mode: "forward",
      forward_batch_mode: "individual",
      individual_payloads: payloads,
      source_entity_id: entity.entity_id,
      text: "",
      subject: "",
      files: [],
      skipped_reasons: skippedReasons,
    });
    handleExitMultiSelect();
  };

  const handleMultiCopySelected = async () => {
    if (selectedMessagesChronological.length === 0) return;
    const text = buildBatchCopyText({
      messages: selectedMessagesChronological,
      sourceTitle: resolvedTitle,
      resolveSenderName: resolveMultiSelectSenderName,
    });
    if (!text) {
      showFileToast("所选消息暂无可复制的文字内容", "info");
      return;
    }
    const ok = await copyTextToClipboard(text);
    showFileToast(
      ok ? `已复制 ${selectedMessagesChronological.length} 条消息` : "复制失败，请重试",
      ok ? "success" : "error"
    );
    if (ok) handleExitMultiSelect();
  };

  // Header subtitle prioritizes live presence state (strictly clean E2EE status for human friend DMs)
  const headerPresenceInfo = (() => {
    if (isTransferEntity) {
      if (targetAvailability.kind === "all_machines_offline" || targetAvailability.kind === "network_offline") {
        return {
          text: targetAvailability.subtitle || "电脑均离线 · 发送将自动暂存",
          color: "var(--warn)",
          dotColor: "var(--warn)",
          pulse: false,
        };
      }
      return {
        text: targetAvailability.subtitle || defaultSubtitle,
        color: "#0ea5e9",
        dotColor: "#06b6d4",
        pulse: false,
      };
    }
    if (isFriendChat) {
      if (entity.blocked) {
        return {
          text: "已拉黑，暂不接收对方消息",
          color: "var(--danger)",
          dotColor: "var(--danger)",
          pulse: false,
        };
      }
      return {
        text: entity.online ? "在线 · 端到端加密" : "离线 · 端到端加密",
        color: entity.online ? "var(--ok)" : "var(--text-secondary)",
        dotColor: entity.online ? "var(--ok)" : null,
        pulse: false,
      };
    }
    if (entityMachineOffline || !connected) {
      return {
        text: targetAvailability.subtitle || "目标电脑离线 · 发送将自动暂存",
        color: "var(--warn)",
        dotColor: "var(--warn)",
        pulse: false,
      };
    }
    if (!presence) {
      if (trailingProcessingNote) {
        return {
          text: trailingProcessingNote.text,
          color: "var(--accent-strong)",
          dotColor: "var(--accent)",
          pulse: true,
        };
      }
      return { text: defaultSubtitle, color: "var(--text-secondary)", dotColor: null as string | null, pulse: false };
    }
    const rawPresenceText = presence.text?.trim() || "";
    const customText =
      rawPresenceText && !isGenericPresenceText(rawPresenceText)
        ? rawPresenceText
        : trailingProcessingNote?.text || rawPresenceText;
    switch (presence.phase) {
      case "thinking":
        return {
          text: customText || "对方正在看你的消息...",
          color: "var(--accent-strong)",
          dotColor: "var(--accent)",
          pulse: true,
        };
      case "typing":
        return {
          text: customText || "对方正在输入回复...",
          color: "var(--accent-strong)",
          dotColor: "var(--accent)",
          pulse: true,
        };
      case "queued":
        return {
          text: customText || "消息已排队等待处理...",
          color: "var(--warn)",
          dotColor: "var(--warn)",
          pulse: true,
        };
      case "done_no_reply":
        if (isLatestMessageFromAgent(messages, ownerPeerId)) {
          return {
            text: defaultSubtitleParts.length > 0 ? `目标当前空闲 · ${defaultSubtitle}` : "目标当前空闲",
            color: "var(--text-secondary)",
            dotColor: entity.online && !entityMachineOffline ? "var(--ok)" : null,
            pulse: false,
          };
        }
        return {
          text: rawPresenceText ? `✓ ${rawPresenceText}` : "✓ 已阅处理完成",
          color: "var(--ok)",
          dotColor: "var(--ok)",
          pulse: false,
        };
      case "offline":
        return {
          text: rawPresenceText || "目标当前离线",
          color: "var(--text-muted)",
          dotColor: null,
          pulse: false,
        };
      case "idle":
      default:
        return {
          text: rawPresenceText || (defaultSubtitleParts.length > 0 ? `目标当前空闲 · ${defaultSubtitle}` : "目标当前空闲"),
          color: "var(--text-secondary)",
          dotColor: entity.online && !entityMachineOffline ? "var(--ok)" : null,
          pulse: false,
        };
    }
  })();

  const effectiveNotifyMode: NotifyMode =
    isTransferEntity && notifyMode === "assistant" ? "notify" : notifyMode;
  const activeNotifyStyle = getNotifyStyle(effectiveNotifyMode);
  const activeNotifyMeta = NOTIFY_MODE_META[effectiveNotifyMode];

  const isPresenceWorking =
    connected &&
    !entityMachineOffline &&
    !isTransferEntity &&
    !isFriendChat &&
    (isRunStateActive(runState) ||
      (presence !== null &&
        (presence.phase === "thinking" || presence.phase === "typing" || presence.phase === "queued")) ||
      (presence === null && trailingProcessingNote !== null));
  const canStopCurrentRun = Boolean(
    onStopGeneration &&
      activeEntityId &&
      !isTransferEntity &&
      !isFriendChat &&
      (runState?.can_stop || (isPresenceWorking && capabilities?.stop_generation))
  );
  const showExplicitDeliveryToggle = Boolean(
    !isTransferEntity &&
      !isBoardEntity &&
      !isFriendChat &&
      capabilities?.explicit_interrupt &&
      isPresenceWorking
  );
  const activeDoneBanner = (() => {
    if (isTransferEntity || isFriendChat || isPresenceWorking) return null;
    if (isLatestMessageFromAgent(messages, ownerPeerId)) return null;
    if (presence !== null && presence.phase === "done_no_reply") {
      const txt = presence.text?.trim() || "";
      if (txt === "对方已回复") return null;
      return {
        key: `${presence.last_msg_id || "live"}:${txt || "done"}`,
        text: txt,
      };
    }
    if (trailingDoneBanner) {
      return {
        key: trailingDoneBanner.key,
        text: trailingDoneBanner.text,
      };
    }
    return null;
  })();
  const isDoneBannerCollapsed =
    activeDoneBanner && activeEntityId && collapsedDoneBanners
      ? collapsedDoneBanners[activeEntityId] === activeDoneBanner.key
      : localDoneBannerCollapsed;
  const setDoneBannerCollapsedState = (collapsed: boolean) => {
    if (activeDoneBanner && activeEntityId && onToggleDoneBannerCollapse) {
      onToggleDoneBannerCollapse(activeEntityId, activeDoneBanner.key, collapsed);
    } else {
      setLocalDoneBannerCollapsed(collapsed);
    }
  };

  const presenceBubbleLabel = (() => {
    const raw = presence?.text?.trim() || "";
    if (raw && !isGenericPresenceText(raw)) return raw;
    if (trailingProcessingNote?.text) return trailingProcessingNote.text;
    if (raw) return raw;
    if (presence?.phase === "typing") return "对方正在输入回复...";
    if (presence?.phase === "queued") return "消息已排队，对方即将查看...";
    return "对方正在准备回复...";
  })();

  const composerPlaceholder = isFriendChat
    ? isFriendBlocked
      ? "已拉黑该好友，解除拉黑后可恢复聊天"
      : isCompactComposer
        ? "输入消息（端到端加密）…"
        : sendOnEnter
          ? "输入消息（端到端加密）…（Enter 发送，Shift+Enter 换行）"
          : "输入消息（端到端加密）…（Ctrl+Enter 发送，Enter 换行）"
    : isCompactComposer
      ? isTransferEntity
        ? "发文字或文件..."
        : "发消息或 @引用..."
      : isTransferEntity
        ? "输入备忘文字，或粘贴图片/拖拽文件实现手机↔电脑双向互传"
        : sendOnEnter
          ? "输入消息（@ 引用文件/对话，Enter 发送，Shift+Enter 换行）"
          : "输入消息（@ 引用文件/对话，Ctrl+Enter 发送，Enter 换行）";

  const currentErrorTip = activeEntityId ? errorTipByEntity[activeEntityId] || null : null;
  const activeErrorMessage = currentErrorTip || sendError || null;

  return (
    <main
      ref={chatMainRef}
      className="anim-slide-in relative flex-1 w-full min-w-0 max-w-full flex flex-col h-full md:h-auto md:mb-3 md:ml-2.5 md:rounded-[22px] overflow-hidden"
      style={
        safeEntityWallpaperUrl
          ? {
              backgroundImage: `url("${safeEntityWallpaperUrl}")`,
              backgroundSize: "cover",
              backgroundPosition: "center",
            }
          : undefined
      }
    >
      {/* Anti-glare veil specifically for per-conversation custom wallpaper */}
      {safeEntityWallpaperUrl && (
        <div
          className="absolute inset-0 pointer-events-none z-0"
          style={{ background: `rgba(var(--dim-color), var(--wallpaper-dim))` }}
        />
      )}

      {/* Hidden pickers */}
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleAvatarPicked}
      />
      <input
        ref={stickerInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleStickerFilePicked(e)}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = "";
        }}
      />

      {/* Telegram-style Floating Frosted Glass Header Pill OR Multi-Select Header Bar */}
      <div
        className="absolute top-0 left-0 right-0 w-full min-w-0 max-w-full z-20 flex items-center justify-between gap-1.5 sm:gap-2 px-2.5 sm:px-3 pb-2 pointer-events-none box-border"
        style={{ paddingTop: "calc(10px + var(--safe-top))" }}
      >
        {multiSelectMode ? (
          <div className="anim-pop glass-header-pill pointer-events-auto w-full min-w-0 max-w-full px-3 py-2 rounded-full flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={handleExitMultiSelect}
              className="spring-btn px-2.5 py-1 rounded-full text-[12.5px] font-medium cursor-pointer shrink-0"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.78)",
                color: "var(--text-primary)",
              }}
            >
              取消
            </button>
            <div className="flex items-center gap-1.5 min-w-0">
              <ListChecks className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
              <span className="text-[13px] font-semibold truncate tabular-nums">
                已选择 {selectedMessagesChronological.length} 条消息
              </span>
            </div>
            <button
              type="button"
              disabled={selectedMessagesChronological.length === 0}
              onClick={() => setSelectedMsgIds([])}
              className="spring-btn px-2.5 py-1 rounded-full text-[12px] font-medium cursor-pointer shrink-0 disabled:opacity-40"
              style={{ color: "var(--text-secondary)" }}
            >
              清空
            </button>
          </div>
        ) : (
        <>
        {/* Mobile circular floating back button */}
        <button
          type="button"
          onClick={onBackMobile}
          aria-label="返回会话列表"
          className="md:hidden glass-header-pill spring-btn pointer-events-auto w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
        >
          <ArrowLeft className="w-[18px] h-[18px]" />
        </button>

        {/* Center/Main floating title capsule with crop-enabled avatar */}
        <div className="glass-header-pill pointer-events-auto flex-1 md:flex-initial min-w-0 max-w-full md:max-w-[66%] pl-1.5 pr-3 py-1.5 rounded-full flex items-center gap-2 overflow-hidden">
          <button
            type="button"
            onClick={() => avatarInputRef.current?.click()}
            title="点击为当前对话裁剪并设置头像"
            className="group/av relative w-8 h-8 rounded-full shrink-0 flex items-center justify-center font-semibold text-[12.5px] overflow-hidden cursor-pointer ring-1 ring-white/25"
            style={{
              background: effectiveEntityAvatarUrl
                ? "transparent"
                : isTransferEntity
                  ? "linear-gradient(135deg, rgba(6, 182, 212, 0.24), rgba(59, 130, 246, 0.22))"
                  : isFriendChat || entity.kind === "board"
                    ? "rgba(16, 185, 129, 0.20)"
                    : "var(--accent-soft)",
              color: isTransferEntity
                ? "#06b6d4"
                : isFriendChat || entity.kind === "board"
                  ? "var(--ok)"
                  : "var(--accent-strong)",
            }}
          >
            {effectiveEntityAvatarUrl ? (
              <img src={effectiveEntityAvatarUrl} alt={resolvedTitle} className="w-8 h-8 object-cover" />
            ) : isTransferEntity ? (
              <FolderSync className="w-4 h-4" />
            ) : entity.kind === "board" ? (
              <Hash className="w-3.5 h-3.5" />
            ) : (
              resolvedTitle.slice(0, 1).toUpperCase()
            )}
            <span className="absolute inset-0 bg-black/40 opacity-0 group-hover/av:opacity-100 flex items-center justify-center transition-opacity">
              <Camera className="w-3.5 h-3.5 text-white" />
            </span>
          </button>

          <div
            role={isBoardEntity || isFriendChat ? "button" : undefined}
            tabIndex={isBoardEntity || isFriendChat ? 0 : undefined}
            onClick={
              isFriendChat
                ? () => (onOpenFriendSafetyInfo ? onOpenFriendSafetyInfo() : onToggleRightDrawer())
                : isBoardEntity
                  ? onToggleRightDrawer
                  : undefined
            }
            onKeyDown={
              isBoardEntity || isFriendChat
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (isFriendChat && onOpenFriendSafetyInfo) {
                        onOpenFriendSafetyInfo();
                      } else {
                        onToggleRightDrawer();
                      }
                    }
                  }
                : undefined
            }
            title={
              isFriendChat
                ? entity.safety_code?.trim()
                  ? `点击在右侧抽屉核验安全短码：${entity.safety_code.trim()}`
                  : "点击查看好友端到端加密与资料"
                : isBoardEntity
                  ? "点击查看交流板成员与详情"
                  : undefined
            }
            className={`min-w-0 flex-1 overflow-hidden ${isBoardEntity || isFriendChat ? "cursor-pointer" : ""}`}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="font-semibold text-[13px] sm:text-[13.5px] truncate">{resolvedTitle}</h1>
              {entity.online && !isFriendBlocked && !entityMachineOffline && (isFriendChat || connected) && (
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: "var(--ok)" }} />
              )}
            </div>
            <div
              className="flex items-center gap-1 text-[10.5px] sm:text-[11px] min-w-0"
              style={{ color: headerPresenceInfo.color }}
            >
              {isFriendChat && !isFriendBlocked ? (
                <Lock className="w-2.5 h-2.5 shrink-0" />
              ) : headerPresenceInfo.dotColor ? (
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    headerPresenceInfo.pulse ? "animate-pulse" : ""
                  }`}
                  style={{ background: headerPresenceInfo.dotColor }}
                />
              ) : null}
              <span className="truncate">
                {headerPresenceInfo.text}
                {isFriendChat && !isFriendBlocked && entity.safety_code?.trim()
                  ? " · 点此核验安全码"
                  : ""}
              </span>
            </div>
          </div>
        </div>

        {/* Right circular floating actions: Prominent 4-tier notify dropdown + drawer toggle */}
        <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
          <div ref={notifyMenuRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setNotifyMenuOpen((v) => !v)}
              title={`消息提醒模式：${activeNotifyMeta.label}（点击切换 4 档提醒）`}
              aria-label={`提醒设置：${activeNotifyMeta.label}`}
              aria-expanded={notifyMenuOpen}
              className="glass-header-pill spring-btn h-9 px-2.5 sm:px-3 rounded-full flex items-center justify-center gap-1 cursor-pointer shrink-0 font-medium text-[11.5px]"
              style={{
                color: activeNotifyStyle.color,
                borderColor: activeNotifyStyle.bg,
              }}
            >
              <span
                className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
                style={{ background: activeNotifyStyle.bg }}
              >
                {activeNotifyStyle.icon("w-3.5 h-3.5")}
              </span>
              <span className="hidden sm:inline max-w-[68px] truncate">{activeNotifyMeta.shortLabel}</span>
              <ChevronDown
                className={`w-3 h-3 opacity-70 shrink-0 transition-transform duration-150 ${
                  notifyMenuOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {notifyMenuOpen && (
              <div
                className="anim-pop glass-panel absolute right-0 top-full mt-2 w-[244px] max-w-[calc(100vw-24px)] rounded-[20px] p-1.5 z-30 shadow-2xl space-y-0.5"
                style={{ background: "rgba(var(--surface-elevated-rgb), 0.94)" }}
              >
                <div className="px-2.5 py-1 text-[10.5px] font-semibold opacity-60">
                  会话提醒等级
                </div>
                {NOTIFY_MODES_ORDER.map((mode) => {
                  const meta = NOTIFY_MODE_META[mode];
                  const st = getNotifyStyle(mode);
                  const disabledForTransfer = isTransferEntity && mode === "assistant";
                  const selected = effectiveNotifyMode === mode && !disabledForTransfer;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabledForTransfer}
                      onClick={() => {
                        if (disabledForTransfer) return;
                        onChangeNotifyMode(entity.entity_id, mode);
                        setNotifyMenuOpen(false);
                      }}
                      title={
                        disabledForTransfer
                          ? "文件传输助手为内置常驻入口，不可折叠进消息助手"
                          : meta.description
                      }
                      className={`spring-btn w-full text-left px-2.5 py-2 rounded-[14px] flex items-start gap-2.5 transition-colors ${
                        disabledForTransfer ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
                      }`}
                      style={{
                        background: selected ? st.bg : "transparent",
                      }}
                    >
                      <span
                        className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 mt-0.5"
                        style={{ background: st.bg, color: st.color }}
                      >
                        {st.icon("w-3.5 h-3.5")}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className="text-[12.5px] font-semibold truncate"
                            style={{ color: selected ? st.color : "var(--text-primary)" }}
                          >
                            {meta.label}
                          </span>
                          {disabledForTransfer ? (
                            <span className="text-[9.5px] px-1.5 py-[1px] rounded-full opacity-80 shrink-0 bg-black/10">
                              内置保护
                            </span>
                          ) : selected ? (
                            <Check className="w-3.5 h-3.5 shrink-0" style={{ color: st.color }} />
                          ) : null}
                        </div>
                        <div className="text-[10.5px] leading-snug opacity-70 mt-0.5">
                          {disabledForTransfer
                            ? "文件传输助手常驻主列表，不支持折叠收纳"
                            : meta.description}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleRightDrawer}
            title="通过右侧设置调整本会话备注、头像与提醒，或在左侧「外观」调全局透明度"
            aria-label="打开本会话设置"
            className="flex glass-header-pill spring-btn w-9 h-9 rounded-full items-center justify-center cursor-pointer shrink-0"
          >
            <SlidersHorizontal className="w-4 h-4" />
          </button>
        </div>
        </>
        )}
      </div>

      {/* Sticky floating sync-error banner directly below header so bottom-scrolled users always see it */}
      {(messages.length > 0 || visibleOutboxItems.length > 0) && historyLoadState === "error" && (
        <div
          data-testid="history-stale-sync-banner"
          className="absolute left-0 right-0 z-20 flex justify-center px-3 pointer-events-none"
          style={{ top: "calc(68px + var(--safe-top))" }}
        >
          <div
            className="glass-chrome pointer-events-auto inline-flex flex-wrap items-center justify-center gap-1.5 px-3 py-1.5 rounded-2xl text-[11.5px] max-w-full shadow-md"
            style={{
              background: "rgba(var(--surface-rgb), 0.92)",
              borderColor: "rgba(245, 158, 11, 0.45)",
              backdropFilter: "blur(16px)",
              WebkitBackdropFilter: "blur(16px)",
            }}
          >
            <span className="min-w-0 break-words" style={{ color: "var(--text-primary)" }}>
              暂未拉取到最新消息（{isFriendChat ? "本地记录完整无损" : "电脑本地记录完整无损"}）
            </span>
            {onRetryLoadHistory && (
              <button
                type="button"
                data-testid="history-stale-retry-btn"
                onClick={onRetryLoadHistory}
                className="spring-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium cursor-pointer shrink-0"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                <RefreshCw className="w-3 h-3" />
                <span>重新加载</span>
              </button>
            )}
            {!isFriendChat && onSwitchCloudReconnect && (
              <button
                type="button"
                data-testid="history-stale-switch-cloud-btn"
                onClick={onSwitchCloudReconnect}
                className="spring-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium cursor-pointer shrink-0 border"
                style={{
                  background: "rgba(var(--surface-rgb), 0.78)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              >
                <span>切云重连</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Scrollable full-bleed chat message flow with top/bottom feather mask */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScrollCheck}
        className="catlink-chat-scroll-fade relative z-10 flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-3 md:px-5"
        style={{
          paddingTop:
            (messages.length > 0 || visibleOutboxItems.length > 0) && historyLoadState === "error"
              ? "calc(122px + var(--safe-top))"
              : "calc(76px + var(--safe-top))",
          paddingBottom: "calc(var(--composer-h, 108px) + 12px)",
        }}
      >
        <div ref={messageFlowRef} className="space-y-2.5">
        {hasMoreHistory && (
          <div className="flex justify-center pt-1 pb-2">
            <button
              type="button"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="glass-chrome spring-btn px-3.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
            >
              {loadingMore ? "加载历史中..." : "加载更早消息"}
            </button>
          </div>
        )}

        {visibleMessages.length === 0 && visibleOutboxItems.length === 0 ? (
          isFriendBlocked ? (
            <div className="flex justify-center py-12">
              <div className="glass-chrome px-4 py-2 rounded-full text-[12px] opacity-80">
                你已拉黑该好友，解除拉黑后可恢复聊天
              </div>
            </div>
          ) : historyLoadState === "error" ||
            (!isFriendChat &&
              !pureSocialMode &&
              historyLoadState !== "loaded" &&
              historyLoadState !== "loading" &&
              (!connected || entityMachineOffline || targetAvailability.kind === "all_machines_offline")) ? (
            <div
              data-testid="history-load-error-card"
              className="flex justify-center py-10 px-3"
            >
              <div className="glass-panel rounded-[22px] px-5 py-4 max-w-md w-full text-center space-y-2.5">
                <div
                  className="w-10 h-10 mx-auto rounded-2xl flex items-center justify-center"
                  style={{
                    background: "rgba(245, 158, 11, 0.16)",
                    color: "var(--warn)",
                  }}
                >
                  <WifiOff className="w-5 h-5" />
                </div>
                <div className="text-[13.5px] font-semibold">暂时未能拉取聊天记录</div>
                <p
                  className="text-[12px] leading-relaxed m-0 break-words"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {historyLoadError ||
                    (!connected
                      ? "当前网络或云节点正在重连中，稍后将自动同步。"
                      : entityMachineOffline || targetAvailability.kind === "all_machines_offline"
                        ? "对应电脑当前离线，上线后将自动同步。"
                        : "网络或云节点响应波动，暂时未能加载历史消息。")}
                </p>
                <div
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-[11.5px] font-medium max-w-full"
                  style={{
                    background: "rgba(16, 185, 129, 0.12)",
                    color: "var(--ok)",
                  }}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span className="text-left break-words">
                    {isFriendChat
                      ? "历史记录完整保存在本机加密数据库中，不会丢失"
                      : "历史记录完整保存在电脑本地，不会丢失"}
                  </span>
                </div>
                {(onRetryLoadHistory || (!isFriendChat && onSwitchCloudReconnect)) && (
                  <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
                    {onRetryLoadHistory && (
                      <button
                        type="button"
                        data-testid="history-retry-btn"
                        onClick={onRetryLoadHistory}
                        className="spring-btn inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                        style={{
                          background: "var(--accent)",
                          color: "var(--accent-text)",
                        }}
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>重新加载</span>
                      </button>
                    )}
                    {!isFriendChat && onSwitchCloudReconnect && (
                      <button
                        type="button"
                        data-testid="history-switch-cloud-btn"
                        onClick={onSwitchCloudReconnect}
                        className="spring-btn inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer border"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.76)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                      >
                        <span>切换云节点重连</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : historyLoadState === "loading" ? (
            <div
              data-testid="history-loading-pill"
              className="flex justify-center py-12"
            >
              <div className="glass-chrome inline-flex items-center gap-2 px-4 py-2 rounded-full text-[12px] opacity-85">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>正在同步聊天记录...</span>
              </div>
            </div>
          ) : historyLoadState === "idle" &&
            !(pureSocialMode && !isFriendChat) &&
            (isFriendChat ? socialConnected : connected) ? (
            <div
              data-testid="history-loading-pill"
              className="flex justify-center py-12 px-3"
            >
              <div className="glass-chrome inline-flex flex-wrap items-center justify-center gap-2 px-4 py-2 rounded-full text-[12px] opacity-85">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>正在同步聊天记录...</span>
                {onRetryLoadHistory && (
                  <button
                    type="button"
                    onClick={onRetryLoadHistory}
                    className="underline text-[11.5px] font-medium cursor-pointer"
                    style={{ color: "var(--accent-strong)" }}
                  >
                    手动刷新
                  </button>
                )}
              </div>
            </div>
          ) : isTransferEntity ? (
            <div className="flex justify-center py-10 px-3">
              <div className="glass-panel rounded-[22px] px-5 py-4 max-w-md text-center space-y-2">
                <div
                  className="w-10 h-10 mx-auto rounded-2xl flex items-center justify-center"
                  style={{
                    background:
                      "linear-gradient(135deg, rgba(6, 182, 212, 0.22), rgba(59, 130, 246, 0.20))",
                    color: "#06b6d4",
                  }}
                >
                  <FolderSync className="w-5 h-5" />
                </div>
                <div className="text-[13px] font-semibold">文件传输助手 · 双向极速互传</div>
                <p
                  className="text-[12px] leading-relaxed m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  把手机照片、文档或剪贴板文字发到这里，电脑立刻收到；在任意 Agent 窗口输入 @
                  还能随时把这里的文件引用给它阅读。
                </p>
              </div>
            </div>
          ) : (
            <div className="flex justify-center py-12">
              <div className="glass-chrome px-4 py-2 rounded-full text-[12px] opacity-80">
                {isFriendChat
                  ? "暂无消息记录，发一句话开启端到端加密聊天吧"
                  : "暂无消息记录，发一句话开启纯净直连吧"}
              </div>
            </div>
          )
        ) : (
          visibleMessages.map((msg, idx) => {
            const isOut = isOwnerMessage(msg, ownerPeerId, selfUid);
            const effectiveReplyTargetId =
              (typeof msg.in_reply_to === "string" && msg.in_reply_to.trim()) ||
              (!isFriendChat ? extractReplyPreviewMeta(msg.meta)?.msg_id : "") ||
              "";
            const replied = effectiveReplyTargetId ? msgMap.get(effectiveReplyTargetId) : undefined;
            const expanded = expandedTrackMsgId === msg.msg_id;
            const effectiveMsgTs = resolveValidClientCreatedAtMs(
              msg.meta,
              msg.created_at_ms,
              (msg as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
            );
            const prevMsg = idx > 0 ? visibleMessages[idx - 1] : null;
            const prevEffectiveTs = prevMsg
              ? resolveValidClientCreatedAtMs(
                  prevMsg.meta,
                  prevMsg.created_at_ms,
                  (prevMsg as unknown as { client_created_at_ms?: unknown }).client_created_at_ms
                )
              : 0;
            const dayKey = getLocalDayKey(effectiveMsgTs);
            const prevDayKey = idx > 0 ? getLocalDayKey(prevEffectiveTs) : "";
            const showDateDivider = Boolean(dayKey) && dayKey !== prevDayKey;
            const dateDividerLabel = showDateDivider ? formatChatDateDivider(effectiveMsgTs) : "";

            return (
              <Fragment key={msg.msg_id}>
                {showDateDivider && dateDividerLabel && (
                  <div
                    className="flex justify-center my-2.5 select-none"
                    role="separator"
                    aria-label={dateDividerLabel}
                  >
                    <span
                      className="glass-chrome px-3 py-0.5 rounded-full text-[11px] font-medium tracking-wide"
                      style={{ color: "var(--text-secondary)" }}
                      title={formatFullTimestamp(effectiveMsgTs)}
                    >
                      {dateDividerLabel}
                    </span>
                  </div>
                )}
                <MessageBubble
                message={msg}
                isOut={isOut}
                hasSubsequentReply={isOut && hasSubsequentReplyByMsgId.has(msg.msg_id)}
                hasDirectReply={isOut && hasDirectReplyByMsgId.has(msg.msg_id)}
                isBoard={isBoardEntity}
                isFriendChat={isFriendChat}
                boardMembers={activeBoardMembers}
                allEntities={allEntities}
                personalization={personalization}
                isSearchHighlighted={highlightedMsgId === msg.msg_id}
                activeQuoteHighlight={
                  highlightedExcerpt && highlightedExcerpt.msgId === msg.msg_id
                    ? highlightedExcerpt
                    : null
                }
                repliedMessage={replied}
                entityTitle={resolvedTitle}
                entityConversationId={entity.conversation_id}
                ownerPeerId={ownerPeerId}
                selfUid={selfUid}
                ownerDisplayName={ownerDisplayName}
                compactBubbles={compactBubbles}
                autoDownloadMedia={autoDownloadMedia}
                voiceToTextEnabled={voiceToTextEnabled}
                entityAvatarDataUrl={effectiveEntityAvatarUrl}
                ownerAvatarDataUrl={ownerAvatarDataUrl}
                expandedTrack={expanded}
                copiedKey={copiedKey}
                buildFileUrl={buildFileUrl}
                buildEntryUrl={buildEntryUrl}
                loadCachedImageUrl={loadCachedImageUrl}
                onClickEntityAvatar={() => avatarInputRef.current?.click()}
                onReply={(target) => {
                  if (activeEntityId) setReplyTargetForEntity(activeEntityId, target);
                }}
                onForwardMessage={onOpenInAppForward ? handleForwardMessageInApp : undefined}
                onRetryMessage={(target) => void handleRetryFailedMessage(target)}
                onCancelPendingMessage={
                  onCancelPendingSocialMessage
                    ? (target) => onCancelPendingSocialMessage(target.msg_id)
                    : undefined
                }
                retryingMessage={retryingMsgIds.has(msg.msg_id)}
                multiSelectMode={multiSelectMode}
                multiSelected={multiSelectMode && selectedMsgIdSet.has(msg.msg_id)}
                onToggleMultiSelect={handleToggleMultiSelect}
                onStartMultiSelect={onOpenInAppForward ? handleStartMultiSelect : undefined}
                sourceOfflineHint={bubbleSourceOfflineHint}
                recoveryEpoch={recoveryEpoch}
                cacheEpoch={cacheEpoch}
                onToggleExpandTrack={(id) =>
                  setExpandedTrackMsgId((prev) => (prev === id ? null : id))
                }
                onCopyCode={(k, txt) => void handleCopyCode(k, txt)}
                onOpenLightbox={(imgs, idx) =>
                  setLightboxState({ images: imgs, initialIndex: idx })
                }
                onForwardImage={onOpenInAppForward ? handleForwardImageInApp : undefined}
                onShareImageExternal={(src) => void handleShareImageExternal(src)}
                onSaveImageAsSticker={(src) =>
                  setStickerSaveModalState({
                    mode: "add",
                    sourceUrl: src.url,
                    rawUrl: src.rawUrl,
                    defaultLabel: src.name,
                  })
                }
                onSaveImageToDevice={(src) => void handleSaveImageToDevice(src)}
                onImageActionToast={showFileToast}
                onJumpToQuote={handleJumpToQuoteTarget}
                onJumpToEntity={onJumpToEntity}
                onOpenBoardMemberProfile={(actor) => setBoardMemberProfileActor(actor)}
                onQuickMentionBoardMember={handleQuickMentionBoardMember}
                onOpenFile={(file) => void handleOpenFileInApp(file)}
                onOpenFileMenu={(file) => setActiveFileMenu(file)}
                cachedFileKeys={cachedFileKeys}
                fileProgressByKey={fileProgressByKey}
                onSubmitInteractivePrompt={onSubmitInteractivePrompt}
                submittingPromptId={submittingPromptId}
                onSubmitApproval={onSubmitApproval}
                submittingApprovalId={submittingApprovalId}
              />
              </Fragment>
            );
          })
        )}

        {visibleOutboxItems.length > 0 && onRetryOutboxItem && onCancelOutboxItem && (
          <OutboxBubbleList
            items={visibleOutboxItems}
            deliveredDedupeKeys={suppressedOutboxDedupeKeys}
            machineNames={machineNames}
            connected={connected}
            targetMachineOffline={
              entityMachineOffline || targetAvailability.kind === "all_machines_offline"
            }
            compactBubbles={compactBubbles}
            ownerAvatarDataUrl={ownerAvatarDataUrl}
            ownerDisplayName={ownerDisplayName}
            uploadProgressByItemId={uploadProgressByItemId}
            activeUploadProgress={activeUploadProgress}
            onRetryItem={onRetryOutboxItem}
            onCancelItem={onCancelOutboxItem}
            getBlobForPreview={getOutboxBlobForPreview}
          />
        )}

        {/* Live presence capsule at bottom of chat flow */}
        {isPresenceWorking && (
          <div className="anim-bubble flex items-start gap-2 max-w-full pt-1">
            <div
              className="w-8 h-8 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold mt-0.5 shadow-sm ring-1 ring-white/25"
              style={{
                background: entityAvatarDataUrl ? "transparent" : "var(--accent-soft)",
                color: "var(--accent-strong)",
              }}
            >
              {entityAvatarDataUrl ? (
                <img src={entityAvatarDataUrl} alt={resolvedTitle} className="w-8 h-8 object-cover" />
              ) : (
                resolvedTitle.slice(0, 1).toUpperCase()
              )}
            </div>
            <div className="glass-bubble-in rounded-[20px] rounded-tl-[6px] px-3.5 py-2 inline-flex items-start gap-2.5 max-w-[86%] min-w-0">
              <span
                className="inline-flex items-center gap-1 shrink-0 pt-1.5"
                style={{ contain: "layout style paint" }}
                aria-hidden="true"
              >
                {[0, 1, 2].map((dotIdx) => (
                  <span
                    key={dotIdx}
                    className="w-1.5 h-1.5 rounded-full animate-bounce"
                    style={{
                      background:
                        presence?.phase === "queued" ? "var(--warn)" : "var(--accent-strong)",
                      animationDelay: `${dotIdx * 140}ms`,
                      animationDuration: "900ms",
                    }}
                  />
                ))}
              </span>
              <span
                className="text-[12.5px] leading-relaxed break-words whitespace-pre-wrap min-w-0"
                style={{ color: "var(--text-secondary)" }}
              >
                {presenceBubbleLabel}
              </span>
            </div>
          </div>
        )}

        {activeDoneBanner && (
          <div className="anim-pop flex justify-center pt-1 px-1 max-w-full">
            {isDoneBannerCollapsed ? (
              <button
                type="button"
                onClick={() => setDoneBannerCollapsedState(false)}
                className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                style={{ color: "var(--ok)" }}
              >
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span>对方已处理完成 · 展开备注 ▾</span>
              </button>
            ) : (
              <div
                className="glass-chrome px-3.5 py-2 rounded-2xl text-[11.5px] font-medium flex items-start gap-2 max-w-[94%] min-w-0"
                style={{ color: "var(--ok)" }}
              >
                <Check className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-relaxed break-words whitespace-pre-wrap min-w-0 flex-1">
                  {activeDoneBanner.text
                    ? `对方已阅并处理完成：${activeDoneBanner.text}`
                    : "对方已阅并处理完成（无需回复）"}
                </span>
                <button
                  type="button"
                  onClick={() => setDoneBannerCollapsedState(true)}
                  className="shrink-0 text-[10.5px] px-2 py-0.5 rounded-full hover:bg-black/10 transition cursor-pointer opacity-80 hover:opacity-100"
                  style={{ color: "var(--text-secondary)" }}
                >
                  收起 ▴
                </button>
              </div>
            )}
          </div>
        )}

        <div ref={listEndRef} />
        </div>
      </div>

      {/* Floating Scroll-to-Bottom Pill when reading earlier history */}
      {showScrollBottomBtn && (
        <button
          type="button"
          onClick={() => scrollToBottom("smooth")}
          aria-label="回到底部最新消息"
          className="anim-pop glass-header-pill spring-btn absolute right-4 z-20 px-3 py-1.5 rounded-full text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer shadow-lg"
          style={{
            bottom: "calc(var(--composer-h, 104px) + 10px)",
            color: "var(--accent-strong)",
          }}
        >
          <ArrowDown className="w-3.5 h-3.5" />
          <span>回到底部</span>
        </button>
      )}

      {/* Telegram-Style Floating Translucent Bottom Composer Capsule */}
      <div
        ref={composerBarRef}
        className="absolute bottom-0 left-0 right-0 w-full min-w-0 max-w-full z-20 px-2.5 sm:px-3 pt-1 pointer-events-none box-border"
        style={{ paddingBottom: "calc(12px + var(--safe-bottom))" }}
      >
        <div className="max-w-4xl mx-auto space-y-1.5 pointer-events-auto relative min-w-0">
          {/* / Slash Command & Skill Picker (strictly disabled in friend chats & when hidden) */}
          <SlashCommandPicker
            open={slashPickerOpen && !isFriendChat && isActiveChatVisible}
            query={slashTrigger?.query || ""}
            commands={filteredSlashCommands}
            loading={loadingSlashCommands}
            onSelect={handleSelectSlashCommand}
            onClose={closeSlashPicker}
          />

          {/* @ / # Cross-window Context & Board Member Mention Picker (strictly disabled in friend chats & when hidden) */}
          <MentionContextPicker
            open={mentionPickerOpen && !isFriendChat && isActiveChatVisible && !multiSelectMode}
            triggerChar={mentionTrigger?.triggerChar || "@"}
            query={mentionTrigger?.query || ""}
            isBoard={isBoardEntity}
            activeEntityId={activeEntityId}
            ownerPeerId={ownerPeerId}
            selfUid={selfUid}
            boardMembers={activeBoardMembers}
            loadingBoardMembers={loadingBoardMembers}
            allEntities={allEntities}
            personalization={personalization}
            transferItems={transferItems}
            loadingTransfer={loadingTransfer}
            buildFileUrl={buildFileUrl}
            buildEntryUrl={buildEntryUrl}
            resolveSocialMediaUrl={resolveSocialMediaUrl}
            loadCachedImageUrl={loadCachedImageUrl}
            onOpenLightbox={(imgs, idx) =>
              setLightboxState({ images: imgs, initialIndex: idx })
            }
            onPreviewContextTarget={(target) => setContextRefPreviewTarget(target)}
            onRefreshTransferItems={() => void refreshTransferItems()}
            onFetchConversationMessages={onFetchConversationMessages}
            onAddMention={handleAddMention}
            onAddContextRef={handleAddContextRef}
            onClose={closeMentionPicker}
          />

          {/* Emoji & Custom Stickers Popover Panel */}
          {stickerPanelOpen && (
            <div
              ref={stickerPanelRef}
              className="anim-pop glass-panel w-full max-w-[380px] rounded-[22px] p-3 shadow-2xl space-y-2.5"
              style={{ background: "rgba(var(--surface-elevated-rgb), 0.94)" }}
            >
              {/* Tabs header */}
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div
                  className="flex items-center p-0.5 rounded-full text-[11.5px] min-w-0 flex-1 max-w-full"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
                >
                  <button
                    type="button"
                    onClick={() => setStickerTab("emoji")}
                    className="px-2.5 sm:px-3 py-1 rounded-full font-medium transition-colors cursor-pointer min-w-0 truncate flex-1"
                    style={
                      stickerTab === "emoji"
                        ? { background: "var(--accent)", color: "var(--accent-text)" }
                        : { color: "var(--text-secondary)" }
                    }
                  >
                    表情 · 颜文字
                  </button>
                  <button
                    type="button"
                    onClick={() => setStickerTab("stickers")}
                    className="px-2.5 sm:px-3 py-1 rounded-full font-medium transition-colors cursor-pointer min-w-0 truncate flex-1"
                    style={
                      stickerTab === "stickers"
                        ? { background: "var(--accent)", color: "var(--accent-text)" }
                        : { color: "var(--text-secondary)" }
                    }
                  >
                    我的表情包 ({customStickers.length})
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setStickerPanelOpen(false)}
                  aria-label="关闭表情面板"
                  className="p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {stickerTab === "emoji" ? (
                <div className="space-y-2.5 max-h-[240px] overflow-y-auto pr-0.5">
                  <div>
                    <div className="text-[10.5px] opacity-60 mb-1 px-0.5">常用表情</div>
                    <div className="grid grid-cols-8 gap-1">
                      {QUICK_EMOJIS.map((em) => (
                        <button
                          key={em}
                          type="button"
                          onClick={() => handleInsertTextAtCursor(em)}
                          className="spring-btn h-8 rounded-xl text-[17px] flex items-center justify-center hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
                        >
                          {em}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10.5px] opacity-60 mb-1 px-0.5">猫娘 & 可爱颜文字</div>
                    <div className="flex flex-wrap gap-1.5">
                      {KAOMOJI_LIST.map((km) => (
                        <button
                          key={km}
                          type="button"
                          onClick={() => handleInsertTextAtCursor(km)}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11.5px] cursor-pointer"
                          style={{
                            background: "rgba(var(--surface-muted-rgb), 0.72)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          {km}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5 max-h-[270px] overflow-y-auto pr-0.5">
                  {/* Add new custom sticker flow */}
                  {draftSticker ? (
                    <div
                      className="rounded-2xl p-2.5 flex items-center gap-2.5"
                      style={{
                        background: "rgba(var(--surface-muted-rgb), 0.72)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <img
                        src={draftSticker.dataUrl}
                        alt={draftSticker.label}
                        className="w-12 h-12 rounded-xl object-contain shrink-0 bg-black/5"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <input
                          type="text"
                          value={draftSticker.label}
                          maxLength={20}
                          onChange={(e) =>
                            setDraftSticker((prev) => (prev ? { ...prev, label: e.target.value } : null))
                          }
                          placeholder={
                            isFriendChat ? "输入表情名称（发送表情）" : "输入表情短标签（发给 AI 识别）"
                          }
                          className="w-full px-2 py-1 rounded-lg text-[12px] outline-none"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.75)",
                            border: "1px solid var(--border-subtle)",
                            color: "var(--text-primary)",
                          }}
                        />
                        <div className="flex items-center justify-between text-[10.5px] opacity-70">
                          <span>已压缩 {formatBytes(draftSticker.approxBytes)}</span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDraftSticker(null)}
                              className="px-2 py-0.5 rounded-full hover:bg-black/10 cursor-pointer"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={handleSaveCustomSticker}
                              className="px-2.5 py-0.5 rounded-full font-semibold cursor-pointer"
                              style={{
                                background: "var(--accent)",
                                color: "var(--accent-text)",
                              }}
                            >
                              保存收藏
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={compressingSticker}
                      onClick={() => stickerInputRef.current?.click()}
                      className="spring-btn w-full py-2 px-3 rounded-2xl text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer border border-dashed"
                      style={{
                        borderColor: "var(--accent)",
                        color: "var(--accent-strong)",
                        background: "var(--accent-soft)",
                      }}
                    >
                      {compressingSticker ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {compressingSticker ? "正在压缩表情包..." : "上传本地图片添加到我的表情包"}
                      </span>
                    </button>
                  )}

                  {/* Custom sticker grid */}
                  {customStickers.length === 0 ? (
                    <div className="py-5 text-center text-[11.5px] opacity-65">
                      还没有收藏表情包，点上方按钮上传一张吧～
                      <br />
                      {isFriendChat
                        ? "点选即可发送表情，支持多设备同步收藏"
                        : "发送时会自动给 AI 附带轻量语义标签"}
                    </div>
                  ) : (
                    <div className="grid grid-cols-4 gap-2">
                      {customStickers.map((stk) => (
                        <div
                          key={stk.id}
                          className="group/stk relative rounded-2xl p-1.5 flex flex-col items-center gap-1 transition-colors hover:bg-black/8"
                          style={{
                            background: "rgba(var(--surface-muted-rgb), 0.45)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => void handleSendSticker(stk)}
                            title={isFriendChat ? `发送表情：${stk.label}` : `发送表情包：${stk.label}`}
                            className="spring-btn w-full flex flex-col items-center gap-1 cursor-pointer"
                          >
                            <img
                              src={stk.data_url}
                              alt={stk.label}
                              loading="lazy"
                              className="w-14 h-14 object-contain rounded-lg"
                            />
                            <span className="text-[10px] opacity-75 truncate max-w-full">
                              {stk.label}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setStickerSaveModalState({ mode: "rename", sticker: stk });
                            }}
                            title="修改表情包标记名"
                            aria-label={`修改表情包 ${stk.label} 标记名`}
                            className="spring-btn absolute -top-1 -left-1 w-5 h-5 rounded-full bg-black/65 text-white flex items-center justify-center opacity-80 sm:opacity-0 sm:group-hover/stk:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                          >
                            <Pencil className="w-2.5 h-2.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRemoveCustomSticker(stk.id);
                            }}
                            title="删除该表情包"
                            aria-label={`删除表情包 ${stk.label}`}
                            className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-black/65 text-white flex items-center justify-center opacity-80 sm:opacity-0 sm:group-hover/stk:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                          >
                            <Trash2 className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Persistent spectator board banner anchored above composer so it never scrolls out of sight */}
          {isBoardEntity && !boardOwnerSubscribed && onSubscribeBoard && (
            <div
              className="anim-pop glass-panel rounded-2xl px-3.5 py-2 flex items-center justify-between gap-2.5 shadow-md"
              style={{
                border: "1px solid rgba(245, 158, 11, 0.45)",
                background: "rgba(var(--surface-elevated-rgb), 0.92)",
                color: "var(--text-primary)",
              }}
            >
              <div className="min-w-0 flex-1 flex items-center gap-2">
                <span
                  className="inline-block w-2 h-2 rounded-full shrink-0"
                  style={{ background: "var(--warn)" }}
                />
                <div className="min-w-0">
                  <span className="text-[12px] font-semibold">旁观模式</span>
                  <span className="text-[11px] ml-1.5" style={{ color: "var(--text-secondary)" }}>
                    可浏览全部楼层，一键加入接收新帖提醒（直接发言也会自动加入）
                  </span>
                </div>
              </div>
              <button
                type="button"
                disabled={subscribingBoard}
                onClick={async () => {
                  setSubscribingBoard(true);
                  try {
                    await onSubscribeBoard();
                    showFileToast("已加入交流板", "success");
                  } catch (err) {
                    showFileToast(err instanceof Error ? err.message : "加入失败", "error");
                  } finally {
                    setSubscribingBoard(false);
                  }
                }}
                className="spring-btn px-3 py-1 rounded-full text-[11.5px] font-semibold shrink-0 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {subscribingBoard ? "加入中..." : "一键加入"}
              </button>
            </div>
          )}

          {/* Active Agent Run Control Bar (Stop Generation & Explicit Interrupt/Queue Switch) */}
          {(canStopCurrentRun || showExplicitDeliveryToggle) && (
            <div className="anim-pop glass-header-pill px-2.5 py-1.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap text-[11px]">
              <div className="flex items-center gap-1.5 min-w-0">
                {showExplicitDeliveryToggle ? (
                  <div
                    className="inline-flex items-center p-0.5 rounded-full"
                    style={{
                      background: "rgba(var(--surface-muted-rgb), 0.72)",
                      border: "1px solid var(--border-subtle)",
                    }}
                    role="group"
                    aria-label="运行中发信投递策略"
                  >
                    <button
                      type="button"
                      onClick={() => setDeliveryMode("interrupt")}
                      title="中途直插（steer）：在当前步骤边界立刻把消息递给正在运行的模型"
                      className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
                      style={
                        deliveryMode !== "queue"
                          ? { background: "var(--accent)", color: "var(--accent-text)" }
                          : { color: "var(--text-secondary)" }
                      }
                    >
                      <Zap className="w-3 h-3 shrink-0" />
                      <span>插队直插</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeliveryMode("queue")}
                      title="空闲排队（when_idle）：等当前回合执行结束后再按序发送"
                      className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
                      style={
                        deliveryMode === "queue"
                          ? { background: "var(--warn)", color: "#ffffff" }
                          : { color: "var(--text-secondary)" }
                      }
                    >
                      <Clock className="w-3 h-3 shrink-0" />
                      <span>空闲排队</span>
                    </button>
                  </div>
                ) : (
                  <span
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium truncate"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span
                      className="w-2 h-2 rounded-full animate-pulse shrink-0"
                      style={{ background: "var(--accent)" }}
                    />
                    <span className="truncate">{runState?.detail || "Agent 正在运行当前回合..."}</span>
                  </span>
                )}
              </div>

              {canStopCurrentRun && activeEntityId && onStopGeneration && (
                <button
                  type="button"
                  disabled={stoppingGeneration}
                  onClick={async () => {
                    if (!activeEntityId || stoppingGeneration) return;
                    setStoppingGeneration(true);
                    try {
                      await onStopGeneration(activeEntityId);
                      showFileToast("已发送停止生成指令", "info");
                    } catch (err) {
                      showFileToast(
                        err instanceof Error ? err.message : "停止生成失败",
                        "error"
                      );
                    } finally {
                      if (mountedRef.current) setStoppingGeneration(false);
                    }
                  }}
                  className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-55"
                  style={{
                    background: "rgba(229, 72, 77, 0.16)",
                    color: "var(--danger)",
                    border: "1px solid rgba(229, 72, 77, 0.36)",
                  }}
                >
                  {stoppingGeneration ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Square className="w-2.5 h-2.5 fill-current" />
                  )}
                  <span>{stoppingGeneration ? "正在停止..." : "停止生成"}</span>
                </button>
              )}
            </div>
          )}

          {/* Blocked friend notice banner anchored above composer */}
          {isFriendBlocked && (
            <div
              className="anim-pop glass-panel rounded-2xl px-3.5 py-2 flex items-center justify-between gap-2.5 shadow-md"
              style={{
                border: "1px solid rgba(229, 72, 77, 0.42)",
                background: "rgba(var(--surface-elevated-rgb), 0.94)",
                color: "var(--text-primary)",
              }}
            >
              <div className="min-w-0 flex-1 flex items-center gap-2">
                <Ban className="w-4 h-4 shrink-0" style={{ color: "var(--danger)" }} />
                <span className="text-[12px] font-medium leading-snug">
                  你已拉黑该好友，解除拉黑后可恢复聊天
                </span>
              </div>
              <button
                type="button"
                onClick={onToggleRightDrawer}
                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0 cursor-pointer"
                style={{
                  background: "rgba(229, 72, 77, 0.14)",
                  color: "var(--danger)",
                  border: "1px solid rgba(229, 72, 77, 0.30)",
                }}
              >
                去设置解除
              </button>
            </div>
          )}

          {/* Error banner (local or async sendError) */}
          {activeErrorMessage && (
            <div
              className="anim-pop glass-panel px-3 py-1.5 rounded-2xl text-[11.5px] flex items-center justify-between gap-2"
              style={{ color: "var(--danger)" }}
            >
              <span className="min-w-0 break-words">{activeErrorMessage}</span>
              <button
                type="button"
                onClick={() => {
                  setEntityErrorTip(activeEntityId, null);
                  onClearSendError?.(activeEntityId || undefined);
                }}
                aria-label="关闭错误提示"
                className="cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Burst merge queue banner with live countdown + immediate send / undo to draft / one-click disable */}
          {queuedBurstCount > 0 && (
            <div
              className="anim-pop glass-header-pill px-3 py-1.5 rounded-2xl flex items-center justify-between gap-1.5 flex-wrap sm:flex-nowrap text-[11.5px]"
              style={{ color: "var(--accent-strong)" }}
              title={`当前开启了 ${Math.round(burstMergeMs / 100) / 10} 秒连发合并等待，点击「关排队」可立即发出并切回逐条即发`}
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Layers className="w-3.5 h-3.5 shrink-0 animate-pulse" />
                <span className="truncate font-medium">
                  合发等待({queuedBurstCount}条
                  {burstCountdownMs > 0 ? ` · ${(burstCountdownMs / 1000).toFixed(1)}s` : ""})
                  {queuedBurstPreview ? `：${queuedBurstPreview}` : " · 即将发出"}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0 ml-auto">
                {onDisableBurstAndFlush && (
                  <button
                    type="button"
                    onClick={onDisableBurstAndFlush}
                    title="立刻发出当前消息，并关闭连发等待（之后每条立即发送）"
                    className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer hover:bg-black/10 whitespace-nowrap"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    关排队
                  </button>
                )}
                {onCancelBurstQueue && (
                  <button
                    type="button"
                    onClick={onCancelBurstQueue}
                    className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer hover:bg-black/10 whitespace-nowrap"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    回草稿
                  </button>
                )}
                {onFlushBurstQueue && (
                  <button
                    type="button"
                    onClick={onFlushBurstQueue}
                    className="spring-btn px-2.5 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    立即发送
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Selection quote pill (desktop renders floating portal near selection; mobile renders docked here above composer) */}
          <SelectionQuoteBar
            containerRef={scrollContainerRef}
            isMobile={isMobileSelectionMode}
            active={isActiveChatVisible && Boolean(entity) && !hasBlockingOverlay}
            onQuote={handleAddQuoteExcerpt}
            onCopied={() => showFileToast("已复制选中片段", "success")}
          />

          {/* Active reply quote banner */}
          {!multiSelectMode && replyTarget && (
            <div className="anim-pop glass-nav-pill px-3.5 py-1.5 rounded-2xl flex items-center justify-between gap-2 text-[11.5px]">
              <button
                type="button"
                onClick={() =>
                  handleJumpToQuoteTarget({
                    msgId: replyTarget.msg_id,
                    sourceMsgId: replyTarget.msg_id,
                  })
                }
                title="点击定位到该条原消息"
                className="min-w-0 flex-1 truncate text-left cursor-pointer hover:opacity-90"
              >
                <span className="font-semibold mr-1.5" style={{ color: "var(--accent-strong)" }}>
                  回复{" "}
                  {isOwnerMessage(replyTarget, ownerPeerId, selfUid)
                    ? ownerDisplayName
                    : isBoardEntity
                      ? resolveBoardPostAuthor(replyTarget, activeBoardMembers, {
                          entities: allEntities,
                          personalization: personalization || {
                            entity_aliases: {},
                            resolved_titles: {},
                            entity_avatars: {},
                            owner_display_name: ownerDisplayName,
                            owner_avatar_data_url: ownerAvatarDataUrl,
                          },
                          ownerPeerId,
                        }).displayName ||
                        resolveSafeMessageSenderTitle(replyTarget, resolvedTitle, entity.conversation_id)
                      : resolveSafeMessageSenderTitle(replyTarget, resolvedTitle, entity.conversation_id)}
                  :
                </span>
                <span className="opacity-85">
                  {(typeof replyTarget.body === "string" ? replyTarget.body.trim() : "") ||
                    deriveLastMessagePreview(replyTarget) ||
                    "[附件]"}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (activeEntityId) setReplyTargetForEntity(activeEntityId, null);
                }}
                className="p-0.5 rounded-full hover:bg-black/10 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Selected partial text quote excerpt chips (up to 12 items, with inline per-item annotation) */}
          {!multiSelectMode && activeQuoteExcerpts.length > 0 && (
            <div className="anim-pop glass-nav-pill px-2.5 py-1.5 rounded-2xl space-y-1.5 max-w-full min-w-0">
              <div className="flex items-center justify-between gap-2 px-0.5 text-[10.5px] opacity-80">
                <span className="inline-flex items-center gap-1 font-medium min-w-0">
                  <Quote className="w-3 h-3 shrink-0" style={{ color: "var(--accent-strong)" }} />
                  <span className="truncate">
                    已引用 {activeQuoteExcerpts.length}/{DEFAULT_QUOTE_EXCERPT_MAX_ITEMS} 条 · 点右侧批注可逐条回应
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => clearQuoteExcerpts(entity.entity_id)}
                  className="px-1.5 py-0.5 rounded-full hover:bg-black/10 cursor-pointer shrink-0"
                >
                  全部清空
                </button>
              </div>
              <div className="space-y-1.5 max-h-[216px] overflow-y-auto pr-0.5">
                {activeQuoteExcerpts.map((item, qIdx) => {
                  const previewLine = formatQuoteExcerptPreview(item.text, 64);
                  const isEditing = editingQuoteExcerptId === item.id;
                  const hasComment = Boolean(item.comment && item.comment.trim());
                  return (
                    <div
                      key={item.id}
                      title={`${item.sender_title}：\n${item.text}`}
                      className="px-2.5 py-1.5 rounded-xl border-l-2 min-w-0 text-[11.5px] space-y-1"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.56)",
                        borderColor: "var(--accent)",
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <button
                          type="button"
                          onClick={() =>
                            handleJumpToQuoteTarget({
                              msgId: item.msg_id,
                              quoteText: item.text,
                              sourceMsgId: item.msg_id,
                            })
                          }
                          title="点击跳转到原文对应段落"
                          className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer hover:opacity-90"
                        >
                          <span
                            className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
                            style={{
                              background: "var(--accent-soft)",
                              color: "var(--accent-strong)",
                            }}
                          >
                            {activeQuoteExcerpts.length > 1 ? `#${qIdx + 1}` : "片段"}
                          </span>
                          <span
                            className="font-semibold shrink-0 max-w-[84px] truncate"
                            style={{ color: "var(--accent-strong)" }}
                          >
                            {item.sender_title}
                          </span>
                          <span className="opacity-85 truncate min-w-0">{previewLine}</span>
                        </button>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setEditingQuoteExcerptId((prev) => (prev === item.id ? null : item.id))
                            }
                            aria-label={hasComment ? "编辑该片段批注" : "给该片段写批注"}
                            className="spring-btn inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-medium cursor-pointer"
                            style={{
                              background:
                                isEditing || hasComment
                                  ? "var(--accent-soft)"
                                  : "rgba(var(--surface-rgb), 0.72)",
                              color:
                                isEditing || hasComment
                                  ? "var(--accent-strong)"
                                  : "var(--text-secondary)",
                              border: "1px solid var(--border-subtle)",
                            }}
                          >
                            <Pencil className="w-2.5 h-2.5 shrink-0" />
                            <span>{isEditing ? "完成" : hasComment ? "改批注" : "批注"}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeQuoteExcerpt(entity.entity_id, item.id)}
                            aria-label={`移除片段引用：${previewLine}`}
                            className="p-0.5 rounded-full hover:bg-black/10 opacity-70 hover:opacity-100 cursor-pointer shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {isEditing ? (
                        <div className="flex items-center gap-1.5 min-w-0 pt-0.5">
                          <input
                            type="text"
                            autoFocus
                            value={item.comment || ""}
                            onChange={(e) =>
                              handleUpdateQuoteComment(entity.entity_id, item.id, e.target.value)
                            }
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                setEditingQuoteExcerptId(null);
                              } else if (e.key === "Escape") {
                                if (e.defaultPrevented || hasCatLinkBackHandlerAbove(18)) return;
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingQuoteExcerptId(null);
                              }
                            }}
                            placeholder="针对此片段写专属批注（Enter 完成）..."
                            className="flex-1 min-w-0 px-2.5 py-1 rounded-lg text-[11.5px] outline-none"
                            style={{
                              background: "rgba(var(--surface-elevated-rgb), 0.88)",
                              border: "1px solid rgba(47, 155, 244, 0.42)",
                              color: "var(--text-primary)",
                            }}
                          />
                        </div>
                      ) : hasComment ? (
                        <button
                          type="button"
                          onClick={() => setEditingQuoteExcerptId(item.id)}
                          className="w-full text-left flex items-start gap-1.5 px-2 py-1 rounded-lg cursor-pointer hover:opacity-90 min-w-0"
                          style={{ background: "rgba(var(--surface-elevated-rgb), 0.52)" }}
                        >
                          <span
                            className="px-1.5 py-[0.5px] rounded-full text-[9px] font-semibold shrink-0 mt-[1px]"
                            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                          >
                            批注
                          </span>
                          <span className="text-[11px] font-medium leading-snug break-words min-w-0 flex-1">
                            {item.comment}
                          </span>
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Selected @mentions & cross-window / transfer / friend context chips (per-entity isolated; hidden in friend chats & multi-select) */}
          {!multiSelectMode && !isFriendChat && (activeMentions.length > 0 || activeContextRefs.length > 0) && (
            <div className="anim-pop glass-nav-pill px-2.5 py-1.5 rounded-2xl flex items-center gap-1.5 flex-wrap max-w-full min-w-0">
              {activeMentions.map((m) => (
                <span
                  key={`m_${m.alias}`}
                  title={m.label !== m.alias ? `精准唤醒 @${m.alias}` : `精准唤醒 @${m.label}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium max-w-full"
                  style={{
                    background: "rgba(14, 165, 233, 0.16)",
                    border: "1px solid rgba(14, 165, 233, 0.36)",
                    color: "var(--accent-strong)",
                  }}
                >
                  <span className="truncate max-w-[160px]">@{m.label}</span>
                  <button
                    type="button"
                    onClick={() => removeSelectedMention(entity.entity_id, m.alias)}
                    aria-label={`移除 @${m.label}`}
                    className="cursor-pointer opacity-70 hover:opacity-100 shrink-0"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}

              {activeContextRefs.map((ref, idx) => {
                const refKey = ref.id || String(idx);
                const isTransferRef = ref.kind === "transfer";
                const isFriendRef = ref.kind === "friend";
                const isRoomRef = ref.kind === "room";
                const caption = formatContextChipCaption(ref);
                const previewItems = Array.isArray(ref.preview_items) ? ref.preview_items : [];
                const previewImgItems: Array<{ file_id?: string; thumb_url?: string; name?: string }> = [];
                for (const it of previewItems) {
                  if (it.kind === "image" && (it.file_id || it.thumb_url)) {
                    previewImgItems.push(it);
                  } else if (Array.isArray(it.attached_items)) {
                    for (const att of it.attached_items) {
                      if (att.kind === "image" && (att.file_id || att.thumb_url)) {
                        previewImgItems.push(att);
                      }
                    }
                  }
                }
                const firstImgItem = previewImgItems[0] || null;
                const extraImgCount = Math.max(0, previewImgItems.length - 1);
                const fallbackFirstTransferFileId =
                  !firstImgItem && isTransferRef && ref.file_ids && ref.file_ids.length > 0
                    ? transferItems.find((it) => it.file_id === ref.file_ids![0] && it.kind === "image")?.file_id
                    : undefined;
                const previewSubline =
                  ref.preview?.trim() ||
                  (previewItems.length > 0 && (previewItems[0].kind === "text" || previewItems[0].kind === "message")
                    ? previewItems[0].text?.replace(/\s+/g, " ").trim().slice(0, 36)
                    : "");
                return (
                  <div
                    key={`ref_${refKey}`}
                    className="inline-flex items-center gap-1.5 pl-1.5 pr-2 py-1 rounded-2xl text-[11px] font-medium max-w-full min-w-0"
                    style={
                      isTransferRef
                        ? {
                            background: "rgba(245, 158, 11, 0.16)",
                            border: "1px solid rgba(245, 158, 11, 0.38)",
                            color: "var(--text-primary)",
                          }
                        : isFriendRef || isRoomRef
                          ? {
                              background: "rgba(16, 185, 129, 0.16)",
                              border: "1px solid rgba(16, 185, 129, 0.40)",
                              color: "var(--text-primary)",
                            }
                          : {
                              background: "rgba(139, 92, 246, 0.16)",
                              border: "1px solid rgba(139, 92, 246, 0.38)",
                              color: "var(--text-primary)",
                            }
                    }
                  >
                    <button
                      type="button"
                      onClick={() => openContextRefPreview(ref, refKey)}
                      title={`点击预览引用内容：${caption}${previewSubline ? `\n${previewSubline}` : ""}`}
                      aria-label={`预览引用 ${caption}`}
                      className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer hover:opacity-90"
                    >
                      {firstImgItem || fallbackFirstTransferFileId ? (
                        <ComposerRefMiniThumb
                          fileId={isFriendRef ? undefined : firstImgItem?.file_id || fallbackFirstTransferFileId}
                          rawThumbUrl={firstImgItem?.thumb_url}
                          alt={firstImgItem?.name || caption}
                          extraCount={extraImgCount}
                          buildFileUrl={buildFileUrl}
                          resolveSocialMediaUrl={resolveSocialMediaUrl}
                          loadCachedImageUrl={loadCachedImageUrl}
                        />
                      ) : isFriendRef ? (
                        <User className="w-3.5 h-3.5 shrink-0 ml-0.5" style={{ color: "var(--ok)" }} />
                      ) : (
                        <span className="shrink-0 ml-0.5" aria-hidden="true">
                          {isTransferRef ? "📎" : "💬"}
                        </span>
                      )}
                      <span className="min-w-0 flex flex-col leading-tight max-w-[172px] sm:max-w-[230px]">
                        <span className="truncate font-semibold">
                          {isTransferRef ? `传输助手 · ${caption}` : caption}
                        </span>
                        <span className="text-[9.5px] opacity-70 truncate flex items-center gap-1">
                          <Eye className="w-2.5 h-2.5 shrink-0" />
                          <span className="truncate">
                            {previewSubline || (firstImgItem ? "点此看图预览" : "点此预览内容")}
                          </span>
                        </span>
                      </span>
                      {isFriendRef && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
                          style={{
                            background: "rgba(16, 185, 129, 0.18)",
                            color: "var(--ok)",
                          }}
                        >
                          <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                          <span>仅 AI 查阅</span>
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeSelectedContextRef(entity.entity_id, refKey)}
                      aria-label={`移除引用 ${caption}`}
                      className="p-0.5 rounded-full cursor-pointer opacity-70 hover:opacity-100 hover:bg-black/10 shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Active file upload progress bar (chunked streaming + LAN/5G badge; suppressed when already shown in an Outbox bubble) */}
          {!multiSelectMode &&
            (uploading ||
              (activeUploadProgress &&
                activeUploadProgress.phase !== "done" &&
                activeUploadProgress.phase !== "error" &&
                !(
                  activeUploadProgress.outboxItemId &&
                  visibleOutboxItems.some(
                    (it) => it.id === activeUploadProgress.outboxItemId && it.status === "sending"
                  )
                ))) && (
              <div className="anim-pop glass-header-pill px-3 py-2 rounded-2xl space-y-1.5 min-w-0 max-w-full overflow-hidden">
                {activeUploadProgress ? (
                  (() => {
                    const pct =
                      activeUploadProgress.totalBytes > 0
                        ? Math.min(
                            100,
                            Math.max(
                              0,
                              Math.round(
                                (activeUploadProgress.uploadedBytes /
                                  activeUploadProgress.totalBytes) *
                                  100
                              )
                            )
                          )
                        : activeUploadProgress.phase === "completing"
                          ? 100
                          : 0;
                    const isLan =
                      activeUploadProgress.transport === "lan" ||
                      activeUploadProgress.transport === "direct";
                    const transportLabel = formatUploadTransportBadge(
                      activeUploadProgress.transport,
                      activeUploadProgress.totalParts
                    );
                    const speedLabel =
                      activeUploadProgress.phase === "completing"
                        ? "校验合并中..."
                        : activeUploadProgress.phase === "init"
                          ? activeUploadProgress.totalParts > 1
                            ? "准备分片..."
                            : "准备上传..."
                          : formatUploadSpeed(activeUploadProgress.speedBps);
                    const batchSuffix =
                      activeUploadProgress.fileCount && activeUploadProgress.fileCount > 1
                        ? `(${activeUploadProgress.fileIndex ?? 1}/${activeUploadProgress.fileCount})`
                        : "";
                    return (
                      <>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Loader2
                            className="w-3.5 h-3.5 animate-spin shrink-0"
                            style={{ color: isLan ? "var(--ok)" : "var(--accent-strong)" }}
                          />
                          <span className="text-[11.5px] font-medium truncate min-w-0 flex-1">
                            {activeUploadProgress.fileName}
                          </span>
                          {batchSuffix && (
                            <span
                              className="text-[10.5px] font-medium tabular-nums shrink-0 whitespace-nowrap"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {batchSuffix}
                            </span>
                          )}
                          <span
                            className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0 whitespace-nowrap"
                            style={
                              isLan
                                ? {
                                    background: "rgba(18, 184, 134, 0.16)",
                                    color: "var(--ok)",
                                  }
                                : {
                                    background: "var(--accent-soft)",
                                    color: "var(--accent-strong)",
                                  }
                            }
                          >
                            {transportLabel}
                          </span>
                          <span
                            className="text-[11px] font-semibold tabular-nums shrink-0"
                            style={{ color: isLan ? "var(--ok)" : "var(--accent-strong)" }}
                          >
                            {pct}%
                          </span>
                        </div>
                        <div
                          className="w-full h-1.5 rounded-full overflow-hidden"
                          style={{ background: "rgba(var(--surface-muted-rgb), 0.9)" }}
                        >
                          <div
                            className="h-full rounded-full transition-all duration-150"
                            style={{
                              width: `${Math.max(pct, activeUploadProgress.phase === "init" ? 4 : 0)}%`,
                              background: isLan ? "var(--ok)" : "var(--accent)",
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[10.5px] opacity-75 min-w-0">
                          <span className="truncate min-w-0 tabular-nums">
                            {formatBytes(activeUploadProgress.uploadedBytes)} /{" "}
                            {formatBytes(activeUploadProgress.totalBytes)}
                            {activeUploadProgress.totalParts > 1
                              ? ` · ${activeUploadProgress.confirmedParts}/${activeUploadProgress.totalParts} 片`
                              : ""}
                          </span>
                          {speedLabel && (
                            <span className="shrink-0 tabular-nums font-medium">
                              {speedLabel}
                            </span>
                          )}
                        </div>
                      </>
                    );
                  })()
                ) : (
                  <div className="flex items-center gap-2 text-[11.5px] min-w-0">
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin shrink-0"
                      style={{ color: "var(--accent-strong)" }}
                    />
                    <span className="truncate">正在上传附件...</span>
                  </div>
                )}
              </div>
            )}

          {/* Pending file uploads strip (pending images support tap-to-zoom lightbox preview) */}
          {!multiSelectMode && uploads.length > 0 && (
            <div className="anim-pop glass-header-pill px-3 py-2 rounded-2xl flex items-center gap-2 flex-wrap">
              {uploads.map((u) => {
                const previewImages = uploads
                  .filter((item) => Boolean(item.previewUrl))
                  .map((item) => ({
                    url: item.previewUrl!,
                    rawUrl: item.previewUrl!,
                    name: item.name,
                  }));
                const previewIdx = u.previewUrl
                  ? previewImages.findIndex((img) => img.url === u.previewUrl)
                  : -1;
                return (
                  <div
                    key={u.id}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-xl text-[11px] max-w-full"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.62)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    {u.previewUrl ? (
                      <button
                        type="button"
                        onClick={() => {
                          if (previewImages.length > 0) {
                            setLightboxState({
                              images: previewImages,
                              initialIndex: Math.max(0, previewIdx),
                            });
                          }
                        }}
                        title={`点击放大预览：${u.name}`}
                        aria-label={`放大预览待发送图片 ${u.name}`}
                        className="relative group/pre w-9 h-9 rounded-lg overflow-hidden shrink-0 cursor-pointer ring-1 ring-black/10"
                      >
                        <img
                          src={u.previewUrl}
                          alt={u.name}
                          className="w-full h-full object-cover transition-transform duration-150 group-hover/pre:scale-105"
                        />
                      </button>
                    ) : (u.mime_type || "").toLowerCase().startsWith("video/") ||
                      /\.(mp4|mov|m4v|mkv|webm|avi|flv|wmv|3gp|ts)$/i.test(u.name || "") ? (
                      <Film className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />
                    ) : (
                      <FileText className="w-4 h-4 shrink-0 opacity-75" />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (u.previewUrl && previewImages.length > 0) {
                          setLightboxState({
                            images: previewImages,
                            initialIndex: Math.max(0, previewIdx),
                          });
                        }
                      }}
                      className={`min-w-0 text-left ${u.previewUrl ? "cursor-pointer hover:underline" : "cursor-default"}`}
                      title={u.previewUrl ? `点击放大预览：${u.name}` : u.name}
                    >
                      <span className="block max-w-[116px] truncate font-medium">{u.name}</span>
                      <span className="block text-[10px] opacity-65">
                        {formatBytes(u.bytes)}
                        {u.deferredLocalFile
                          ? " · 发送后后台上传"
                          : u.remoteForwardSource && !u.file_id
                            ? " · 发送后后台转发"
                            : u.previewUrl
                              ? " · 点图预览"
                              : ""}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => removePendingUpload(entity.entity_id, u.id)}
                      aria-label={`移除附件 ${u.name}`}
                      className="p-0.5 rounded-full cursor-pointer opacity-70 hover:opacity-100 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Compact Mobile "+" Action Tray (< sm) so 360px textarea keeps >= 210px clear typing width */}
          {composerMoreOpen && (
            <div
              ref={composerMoreRef}
              className="sm:hidden anim-pop glass-panel w-full max-w-[336px] rounded-[20px] p-2 shadow-2xl grid grid-cols-5 gap-1"
              style={{ background: "rgba(var(--surface-elevated-rgb), 0.95)" }}
            >
              <button
                type="button"
                disabled={uploading}
                onClick={() => {
                  setComposerMoreOpen(false);
                  imageInputRef.current?.click();
                }}
                className="spring-btn flex flex-col items-center justify-center gap-1 py-2 px-0.5 rounded-2xl hover:bg-black/8 cursor-pointer disabled:opacity-50"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center"
                  style={{ background: "rgba(6, 182, 212, 0.16)", color: "#06b6d4" }}
                >
                  <ImageIcon className="w-4 h-4" />
                </span>
                <span className="text-[10px] font-medium whitespace-nowrap">发图片</span>
              </button>

              <button
                type="button"
                disabled={uploading}
                onClick={() => {
                  setComposerMoreOpen(false);
                  cameraInputRef.current?.click();
                }}
                className="spring-btn flex flex-col items-center justify-center gap-1 py-2 px-0.5 rounded-2xl hover:bg-black/8 cursor-pointer disabled:opacity-50"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center"
                  style={{ background: "rgba(16, 185, 129, 0.16)", color: "#10b981" }}
                >
                  <Camera className="w-4 h-4" />
                </span>
                <span className="text-[10px] font-medium whitespace-nowrap">拍照片</span>
              </button>

              <button
                type="button"
                disabled={uploading}
                onClick={() => {
                  setComposerMoreOpen(false);
                  fileInputRef.current?.click();
                }}
                className="spring-btn flex flex-col items-center justify-center gap-1 py-2 px-0.5 rounded-2xl hover:bg-black/8 cursor-pointer disabled:opacity-50"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center"
                  style={{ background: "rgba(14, 165, 233, 0.16)", color: "var(--accent-strong)" }}
                >
                  {uploading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Paperclip className="w-4 h-4" />
                  )}
                </span>
                <span className="text-[10px] font-medium whitespace-nowrap">发文件</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setComposerMoreOpen(false);
                  setMentionTrigger(null);
                  setStickerPanelOpen((v) => !v);
                }}
                className="spring-btn flex flex-col items-center justify-center gap-1 py-2 px-0.5 rounded-2xl hover:bg-black/8 cursor-pointer"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center"
                  style={{ background: "rgba(245, 158, 11, 0.16)", color: "var(--warn)" }}
                >
                  <Smile className="w-4 h-4" />
                </span>
                <span className="text-[10px] font-medium whitespace-nowrap">表情包</span>
              </button>

              <button
                type="button"
                disabled={sendingVoice || uploading}
                onClick={() => {
                  setComposerMoreOpen(false);
                  void handleStartVoiceRecording();
                }}
                className="spring-btn flex flex-col items-center justify-center gap-1 py-2 px-0.5 rounded-2xl hover:bg-black/8 cursor-pointer disabled:opacity-50"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center"
                  style={{ background: "rgba(139, 92, 246, 0.16)", color: "#8b5cf6" }}
                >
                  {sendingVoice ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Mic className="w-4 h-4" />
                  )}
                </span>
                <span className="text-[10px] font-medium whitespace-nowrap">录语音</span>
              </button>
            </div>
          )}

          {/* Multi-select floating action bar OR live voice recording bar OR main composer */}
          {multiSelectMode ? (
            <div className="anim-pop glass-nav-pill relative z-40 w-full min-w-0 max-w-full rounded-[26px] px-2.5 py-2 flex items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                disabled={selectedMessagesChronological.length === 0 || !onOpenInAppForward}
                onClick={handleMultiForwardCombined}
                className="spring-btn flex-1 min-w-0 py-2 px-2.5 rounded-full text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                title="将选中的消息和附件打包合并成一条转发"
              >
                <Forward className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">合并转发</span>
              </button>
              <button
                type="button"
                disabled={selectedMessagesChronological.length === 0 || !onOpenInAppForward}
                onClick={handleMultiForwardIndividual}
                className="spring-btn flex-1 min-w-0 py-2 px-2.5 rounded-full text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 border"
                style={{
                  background: "rgba(var(--surface-rgb), 0.72)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
                title="按原顺序逐条转发选中的消息"
              >
                <Layers className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                <span className="truncate">逐条转发</span>
              </button>
              <button
                type="button"
                disabled={selectedMessagesChronological.length === 0}
                onClick={() => void handleMultiCopySelected()}
                className="spring-btn py-2 px-3 rounded-full text-[12px] font-medium flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 border shrink-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.66)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
                title="复制所选消息文字到剪贴板"
                aria-label="批量复制所选消息"
              >
                <Copy className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">复制</span>
              </button>
            </div>
          ) : recording ? (
            <div className="anim-pop glass-nav-pill w-full min-w-0 max-w-full rounded-[26px] px-3 py-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0 animate-pulse"
                  style={{ background: "var(--danger)" }}
                />
                <span className="text-[12.5px] font-mono font-semibold shrink-0">
                  {formatRecordTimer(recordElapsedMs)}
                </span>
                <div
                  className="flex items-center gap-[3px] h-5 flex-1 min-w-[24px] max-w-24"
                  aria-hidden="true"
                >
                  {RECORDER_WAVE_BARS.map((h, i) => (
                    <span
                      key={i}
                      className="flex-1 rounded-full animate-pulse"
                      style={{
                        height: `${h}%`,
                        background: "var(--danger)",
                        opacity: 0.78,
                        animationDelay: `${i * 80}ms`,
                      }}
                    />
                  ))}
                </div>
                <span className="text-[11.5px] opacity-75 truncate hidden sm:inline">
                  正在录音...
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={cancelVoiceRecording}
                  className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.75)" }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleFinishVoiceRecording}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>发送语音</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="glass-nav-pill relative z-40 w-full min-w-0 max-w-full rounded-[26px] px-1.5 sm:px-2 py-1.5 flex items-center gap-1 sm:gap-1.5">
              {/* Compact Mobile Toolbar (< sm): "+" Drawer + "@" Quick Mention */}
              <div className="flex sm:hidden items-center gap-0.5 shrink-0">
                <button
                  ref={composerMoreButtonRef}
                  type="button"
                  onClick={() => {
                    setMentionTrigger(null);
                    setSlashTrigger(null);
                    setStickerPanelOpen(false);
                    setComposerMoreOpen((v) => !v);
                  }}
                  title="更多输入功能（图片、拍照、文件、表情、语音）"
                  aria-label="展开更多输入功能"
                  aria-expanded={composerMoreOpen}
                  className="spring-btn p-1.5 rounded-full opacity-80 hover:opacity-100 cursor-pointer shrink-0"
                  style={
                    composerMoreOpen || stickerPanelOpen
                      ? { color: "var(--accent-strong)", background: "var(--accent-soft)", opacity: 1 }
                      : undefined
                  }
                >
                  {uploading || sendingVoice ? (
                    <Loader2 className="w-[18px] h-[18px] animate-spin" />
                  ) : (
                    <Plus
                      className={`w-[18px] h-[18px] transition-transform duration-150 ${
                        composerMoreOpen ? "rotate-45" : ""
                      }`}
                    />
                  )}
                </button>

                {!isFriendChat && (
                  <button
                    type="button"
                    onClick={() => {
                      setStickerPanelOpen(false);
                      setComposerMoreOpen(false);
                      setSlashTrigger(null);
                      dismissedTriggerKeyRef.current = null;
                      setMentionTrigger((prev) =>
                        prev
                          ? null
                          : {
                              mode: "button",
                              triggerChar: "@",
                              query: "",
                              startIndex: -1,
                              endIndex: -1,
                            }
                      );
                    }}
                    title={
                      isBoardEntity
                        ? "唤醒本板成员 / 引用文件传输助手或其它对话 (@)"
                        : "引用文件传输助手或其它对话窗口 (@)"
                    }
                    aria-label="打开 @ 引用与唤醒面板"
                    aria-expanded={mentionPickerOpen}
                    className="spring-btn p-1.5 rounded-full opacity-80 hover:opacity-100 cursor-pointer shrink-0"
                    style={
                      mentionPickerOpen
                        ? { color: "var(--accent-strong)", background: "var(--accent-soft)", opacity: 1 }
                        : undefined
                    }
                  >
                    <AtSign className="w-[17px] h-[17px]" />
                  </button>
                )}
              </div>

              {/* Desktop / Tablet Full Toolbar (sm+) */}
              <div className="hidden sm:flex items-center gap-1 shrink-0">
                <button
                  ref={stickerButtonRef}
                  type="button"
                  onClick={() => {
                    setMentionTrigger(null);
                    setSlashTrigger(null);
                    setComposerMoreOpen(false);
                    setStickerPanelOpen((v) => !v);
                  }}
                  title="表情、颜文字与我的表情包"
                  aria-label="打开表情与表情包面板"
                  className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                  style={
                    stickerPanelOpen
                      ? { color: "var(--accent-strong)", background: "var(--accent-soft)", opacity: 1 }
                      : undefined
                  }
                >
                  <Smile className="w-[18px] h-[18px]" />
                </button>

                {!isFriendChat && (
                  <button
                    type="button"
                    onClick={() => {
                      setStickerPanelOpen(false);
                      setComposerMoreOpen(false);
                      setSlashTrigger(null);
                      dismissedTriggerKeyRef.current = null;
                      setMentionTrigger((prev) =>
                        prev
                          ? null
                          : {
                              mode: "button",
                              triggerChar: "@",
                              query: "",
                              startIndex: -1,
                              endIndex: -1,
                            }
                      );
                    }}
                    title={
                      isBoardEntity
                        ? "唤醒本板成员 / 引用文件传输助手或其它对话 (@)"
                        : "引用文件传输助手或其它对话窗口 (@)"
                    }
                    aria-label="打开 @ 引用与唤醒面板"
                    aria-expanded={mentionPickerOpen}
                    className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                    style={
                      mentionPickerOpen
                        ? { color: "var(--accent-strong)", background: "var(--accent-soft)", opacity: 1 }
                        : undefined
                    }
                  >
                    <AtSign className="w-[18px] h-[18px]" />
                  </button>
                )}

                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => imageInputRef.current?.click()}
                  title="发送图片"
                  aria-label="发送图片"
                  className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                >
                  <ImageIcon className="w-[18px] h-[18px]" />
                </button>

                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  title="发送文件"
                  aria-label="发送文件"
                  className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                >
                  {uploading ? (
                    <Loader2 className="w-[18px] h-[18px] animate-spin" />
                  ) : (
                    <Paperclip className="w-[18px] h-[18px]" />
                  )}
                </button>

                <button
                  type="button"
                  disabled={sendingVoice || uploading}
                  onClick={() => void handleStartVoiceRecording()}
                  title="录制语音消息"
                  aria-label="录制语音消息"
                  className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                >
                  {sendingVoice ? (
                    <Loader2 className="w-[18px] h-[18px] animate-spin" />
                  ) : (
                    <Mic className="w-[18px] h-[18px]" />
                  )}
                </button>
              </div>

              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onFocus={() => {
                  syncTextareaHeight();
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  const target = e.currentTarget;
                  syncInlineMentionFromTextarea(target.value, target.selectionStart ?? target.value.length);
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  const cursor = e.target.selectionStart ?? val.length;
                  if (activeEntityId) updateDraftForEntity(activeEntityId, val);
                  if (!isComposingRef.current && !(e.nativeEvent as InputEvent | undefined)?.isComposing) {
                    syncInlineMentionFromTextarea(val, cursor);
                  }
                }}
                onClick={(e) => {
                  if (isComposingRef.current) return;
                  const target = e.currentTarget;
                  syncInlineMentionFromTextarea(target.value, target.selectionStart ?? target.value.length);
                }}
                onKeyUp={(e) => {
                  if (isComposingRef.current || e.key === "Escape" || e.key === "Enter") return;
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                    const target = e.currentTarget;
                    syncInlineMentionFromTextarea(target.value, target.selectionStart ?? target.value.length);
                  }
                }}
                onPaste={handlePaste}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || isComposingRef.current) return;
                  if (slashPickerOpen) {
                    if (e.key === "Escape") {
                      if (e.defaultPrevented || hasCatLinkBackHandlerAbove(22)) return;
                      e.preventDefault();
                      e.stopPropagation();
                      closeSlashPicker();
                      return;
                    }
                    if (
                      filteredSlashCommands.length > 0 &&
                      (e.key === "Enter" || e.key === "ArrowUp" || e.key === "ArrowDown")
                    ) {
                      e.preventDefault();
                      return;
                    }
                  }
                  if (e.key === "Escape" && mentionPickerOpen) {
                    if (e.defaultPrevented || hasCatLinkBackHandlerAbove(20)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    closeMentionPicker();
                    return;
                  }
                  if (e.key === "Enter" && mentionPickerOpen) {
                    e.preventDefault();
                    return;
                  }
                  if (e.key !== "Enter") return;
                  if (sendOnEnter) {
                    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  } else if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder={composerPlaceholder}
                className={`catlink-scaled-msg flex-1 min-w-0 bg-transparent outline-none resize-none py-[7px] px-1 max-h-[120px] placeholder:opacity-55 ${
                  draft ? "overflow-y-auto whitespace-pre-wrap" : "overflow-hidden whitespace-nowrap"
                }`}
                style={{ color: "var(--text-primary)", minHeight: "36px" }}
              />

              <button
                type="button"
                disabled={
                  isFriendBlocked ||
                  uploading ||
                  sendingVoice ||
                  isSubmitting ||
                  (!draft.trim() &&
                    uploads.length === 0 &&
                    (isFriendChat || (activeContextRefs.length === 0 && activeMentions.length === 0)) &&
                    activeQuoteExcerpts.length === 0)
                }
                onClick={() => void handleSubmit()}
                aria-label="发送"
                className="spring-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {sending && burstMergeMs <= 0 ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Subtle auto-dismissing file action toast */}
      {fileToast && (
        <div
          key={fileToast.id}
          role="status"
          aria-live="polite"
          className="anim-pop pointer-events-none fixed left-1/2 -translate-x-1/2 z-[85] max-w-[min(90vw,380px)] px-3.5 py-2 rounded-full glass-header-pill shadow-lg text-[12px] font-medium flex items-center gap-2"
          style={{
            bottom: lightboxState
              ? "calc(68px + var(--safe-bottom))"
              : previewFile
                ? "calc(24px + var(--safe-bottom))"
                : "calc(var(--composer-h, 104px) + 16px)",
            color:
              fileToast.tone === "error"
                ? "var(--danger)"
                : fileToast.tone === "success"
                  ? "var(--ok)"
                  : "var(--text-primary)",
          }}
        >
          {fileToast.tone === "success" && <Check className="w-3.5 h-3.5 shrink-0" />}
          <span className="truncate">{fileToast.text}</span>
        </div>
      )}

      {/* Full-Screen In-App File Preview Modal (Desktop / Web / legacy Android fallback) */}
      {previewFile && (
        <FileAttachmentModal
          file={previewFile}
          cacheScope={entity && (isFriendEntity(entity) || isRoomEntity(entity)) ? null : cacheScope}
          hasOverlayAbove={Boolean(activeFileMenu)}
          busyAction={
            busyFileActionKeys.has(`${previewFile.key}:external`)
              ? "external"
              : busyFileActionKeys.has(`${previewFile.key}:save`)
                ? "save"
                : busyFileActionKeys.has(`${previewFile.key}:share`)
                  ? "share"
                  : null
          }
          onClose={handleClosePreviewFile}
          onCachedOnDisk={handleFileCachedOnDisk}
          onForwardInApp={onOpenInAppForward ? handleForwardFileInApp : undefined}
          onShareOrReveal={(file) => void handleShareOrRevealFile(file)}
          onOpenExternal={(file) => void handleOpenFileExternal(file)}
          onSaveToDevice={(file) => void handleSaveFileToDevice(file)}
          onOpenMenu={handleOpenFileMenuFromPreview}
          onNotify={showFileToast}
        />
      )}

      {/* QQ-Style File Attachment Action Sheet */}
      {activeFileMenu && (
        <FileActionSheet
          file={activeFileMenu}
          isCached={Boolean(cachedFileKeys[activeFileMenu.key])}
          inPreviewModal={Boolean(previewFile)}
          busyActions={
            new Set(
              (["external", "save", "share"] as const).filter((act) =>
                busyFileActionKeys.has(`${activeFileMenu.key}:${act}`)
              )
            )
          }
          onClose={handleCloseFileMenu}
          onOpenInApp={(file) => void handleOpenFileInApp(file)}
          onForwardInApp={onOpenInAppForward ? handleForwardFileInApp : undefined}
          onOpenExternal={(file) => void handleOpenFileExternal(file)}
          onSaveToDevice={(file) => void handleSaveFileToDevice(file)}
          onShareOrReveal={(file) => void handleShareOrRevealFile(file)}
          onCopyFileName={(file) => void handleCopyFileName(file)}
        />
      )}

      {/* Interactive Circular Avatar Cropper Modal (locked to targetEntityId at open time) */}
      {pendingAvatarCrop && (
        <AvatarCropModal
          file={pendingAvatarCrop.file}
          title={`设置「${pendingAvatarCrop.targetTitle}」头像`}
          onConfirm={(res) => {
            onUpdateEntityAvatar(pendingAvatarCrop.targetEntityId, res.dataUrl);
            setPendingAvatarCrop(null);
          }}
          onCancel={() => setPendingAvatarCrop(null)}
        />
      )}

      {/* @ Context Reference Rich Preview Modal (images, full text, specific messages, per-item removal) */}
      <ContextRefPreviewModal
        target={contextRefPreviewTarget}
        buildFileUrl={(rawPath) => {
          const sm = /^\/api\/v1\/social\/media\/([^/?#]+)/.exec(rawPath);
          if (sm && sm[1] && resolveSocialMediaUrl) {
            return resolveSocialMediaUrl(decodeURIComponent(sm[1]));
          }
          const m = /^\/api\/v1\/files\/([^/?#]+)(\?.*)?$/.exec(rawPath);
          if (m && m[1]) {
            const fid = decodeURIComponent(m[1]);
            const isThumb = Boolean(m[2] && /variant=thumb/i.test(m[2]));
            return buildFileUrl(fid, isThumb ? "thumb" : "original");
          }
          const bm = /^\/api\/v1\/bundles\/([^/?#]+)\/entries\/([^?#]+)/.exec(rawPath);
          if (bm && bm[1] && bm[2]) {
            return buildEntryUrl(decodeURIComponent(bm[1]), decodeURIComponent(bm[2]));
          }
          return rawPath;
        }}
        loadCachedImageUrl={loadCachedImageUrl}
        onOpenLightbox={(imgs, idx) =>
          setLightboxState({ images: imgs, initialIndex: idx })
        }
        onRemoveItem={
          contextRefPreviewTarget?.refId &&
          activeEntityId &&
          contextRefPreviewTarget.items.some((it) => !it.id.startsWith("summary_"))
            ? (itemId) => {
                const hint = contextRefPreviewTarget.items.find((it) => it.id === itemId);
                removeItemFromSelectedContextRef(
                  activeEntityId,
                  contextRefPreviewTarget.refId!,
                  itemId,
                  hint
                );
              }
            : undefined
        }
        onRemoveWholeRef={
          contextRefPreviewTarget?.refId && activeEntityId
            ? () => {
                removeSelectedContextRef(activeEntityId, contextRefPreviewTarget.refId!);
                setContextRefPreviewTarget(null);
              }
            : undefined
        }
        onClose={() => setContextRefPreviewTarget(null)}
      />

      {/* Multi-Image Lightbox Modal */}
      {lightboxState && (
        <ImageLightboxModal
          images={lightboxState.images}
          initialIndex={lightboxState.initialIndex}
          hasOverlayAbove={Boolean(stickerSaveModalState)}
          loadOriginalImageUrl={loadOriginalImageUrl}
          onForwardImage={onOpenInAppForward ? handleForwardImageInApp : undefined}
          onShareImageExternal={(item) => void handleShareImageExternal(item)}
          onSaveImageToDevice={(item) => handleSaveImageToDevice(item)}
          onOriginalUnavailable={recordUnavailableOriginHint}
          onSaveAsSticker={(item) =>
            setStickerSaveModalState({
              mode: "add",
              sourceUrl: item.url,
              rawUrl: item.rawUrl,
              defaultLabel: item.name,
            })
          }
          onClose={() => setLightboxState(null)}
        />
      )}

      {/* QQ-Style Board Member Profile Card (click avatar -> profile / add contact / rename / @ / DM) */}
      <BoardMemberProfileModal
        open={Boolean(liveBoardMemberProfileActor)}
        actor={liveBoardMemberProfileActor}
        matchedEntity={
          liveBoardMemberProfileActor?.entityId
            ? allEntities.find((e) => e.entity_id === liveBoardMemberProfileActor.entityId) || null
            : null
        }
        currentAlias={
          liveBoardMemberProfileActor?.entityId
            ? personalization?.entity_aliases?.[liveBoardMemberProfileActor.entityId] || ""
            : ""
        }
        isInMyContacts={Boolean(
          liveBoardMemberProfileActor?.entityId &&
            myContactEntityIds?.has(liveBoardMemberProfileActor.entityId)
        )}
        onClose={() => setBoardMemberProfileActor(null)}
        onSendMessage={(targetEid) => onJumpToEntity?.(targetEid)}
        onMentionMember={handleQuickMentionBoardMember}
        onToggleMyContact={onToggleMyContact}
        onRenameAlias={onRenameAlias}
      />

      {/* Quick Save-as-Sticker & Sticker Label Rename Modal */}
      {stickerSaveModalState &&
        (stickerSaveModalState.mode === "add" ? (
          <StickerSaveModal
            mode="add"
            sourceUrl={stickerSaveModalState.sourceUrl}
            rawUrl={stickerSaveModalState.rawUrl}
            defaultLabel={stickerSaveModalState.defaultLabel}
            existingStickers={customStickers}
            loadOriginalImageUrl={loadOriginalImageUrl}
            onSaveNew={(sticker) => {
              onAddCustomSticker(sticker);
              setStickerSaveModalState(null);
              showFileToast("已加入我的表情包（正在同步云端）", "success");
            }}
            onSaveBackgroundStarted={() => {
              setStickerSaveModalState(null);
              showFileToast("正在后台压缩并加入我的表情包...", "info");
            }}
            onSaveBackgroundError={(msg) => {
              showFileToast(msg || "加入表情包失败，请稍后重试", "error");
            }}
            onClose={() => setStickerSaveModalState(null)}
          />
        ) : (
          <StickerSaveModal
            mode="rename"
            sticker={stickerSaveModalState.sticker}
            onRename={(stickerId, newLabel) => {
              onRenameCustomSticker?.(stickerId, newLabel);
              setStickerSaveModalState(null);
              showFileToast("已更新表情包标记", "success");
            }}
            onClose={() => setStickerSaveModalState(null)}
          />
        ))}
    </main>
  );
}
